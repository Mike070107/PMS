using System;
using System.Drawing.Printing;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

namespace Pms.DataSyncAssistant
{
    internal static class SiteReceiptPrinter
    {
        internal static string Endpoint(HostConfiguration host) {
            var url=new Uri(String.IsNullOrWhiteSpace(host.BaseUrl) ? "https://prsznh.cn/api/v1" : host.BaseUrl.TrimEnd('/'));
            if ((url.Scheme!="https" && !url.IsLoopback) || !String.IsNullOrEmpty(url.UserInfo) || !String.IsNullOrEmpty(url.Query) || !String.IsNullOrEmpty(url.Fragment))
                throw new InvalidOperationException("请核对 PMS 助手连接地址");
            return url.AbsoluteUri.TrimEnd('/');
        }
        static string HostSecret(HostConfiguration host) { return "receipt-print-host:"+Endpoint(host); }
        internal static bool IsBound(ConfigurationStore store,HostConfiguration host) { return store.HasSecret(HostSecret(host)); }
        static string Encode(byte[] bytes) { return Convert.ToBase64String(bytes).TrimEnd('=').Replace('+','-').Replace('/','_'); }
        internal static string[] Queues()
        {
            return PrinterSettings.InstalledPrinters.Cast<string>().Where(q => !q.StartsWith(@"\\") &&
                q.IndexOf("Print to PDF",StringComparison.OrdinalIgnoreCase)<0 && q.IndexOf("XPS",StringComparison.OrdinalIgnoreCase)<0 &&
                q.IndexOf("OneNote",StringComparison.OrdinalIgnoreCase)<0 && !String.Equals(q,"Fax",StringComparison.OrdinalIgnoreCase)).OrderBy(q=>q).ToArray();
        }
        internal static void Bind(ConfigurationStore store,HostConfiguration host,string code)
        {
            if (String.IsNullOrWhiteSpace(code)) {
                if (!IsBound(store,host)) throw new InvalidOperationException("请先输入 PMS 生成的一次性配对码");
                return;
            }
            if (IsBound(store,host)) throw new InvalidOperationException("本机打印助手已绑定，添加队列时请将配对码留空");
            string key;
            using (var hash=SHA256.Create()) key=HostSecret(host)+":pair:"+Encode(hash.ComputeHash(Encoding.UTF8.GetBytes(code)));
            var device=store.GetSecret(key);
            if (String.IsNullOrEmpty(device)) {
                var bytes=new byte[32]; using(var rng=RandomNumberGenerator.Create()) rng.GetBytes(bytes);
                device=Encode(bytes); store.SetSecret(key,device);
            }
            ReceiptService.Post("bind-host",code,new {deviceToken=device},Endpoint(host));
            store.SetSecret(HostSecret(host),device);
            store.SetSecret(key,null);
        }
        static string QueueToken(string device,string queue) {
            using(var mac=new HMACSHA256(Encoding.UTF8.GetBytes(device))) return Encode(mac.ComputeHash(Encoding.UTF8.GetBytes(queue)));
        }
        internal static void Attach(ConfigurationStore store,HostConfiguration host,ConnectionConfiguration item) {
            var queue=item.Parameters["queue"];
            if(!Queues().Contains(queue)) throw new InvalidOperationException("请选择本机已安装的小票打印队列");
            if(item.Name.Length>60) throw new InvalidOperationException("PMS 打印机名称最多60字");
            var device=store.GetSecret(HostSecret(host));
            if(String.IsNullOrEmpty(device)) throw new InvalidOperationException("请先绑定现场助手");
            var token=QueueToken(device,queue);
            ReceiptService.Post("queues",device,new {queue=queue,name=item.Name,token=token},Endpoint(host));
            store.SetSecret(ConnectionAgentRuntime.TokenKey(item),token);
        }
        internal static void SubmitJob(string state,ReceiptService.Job job,Action<int,string[]> submit) {
            var pending=Path.Combine(state,"report");
            var halted=Path.Combine(state,"check-paper");
            if(File.Exists(pending)||File.Exists(halted)) throw new InvalidOperationException("上一笔小票回执待核对");
            ReceiptService.Store(pending,Encoding.ASCII.GetBytes(job.id+"\nunknown"));
            ReceiptService.Store(halted,Encoding.ASCII.GetBytes(job.id.ToString()));
            ReceiptService.Reserve(state,job.id,DateTime.UtcNow);
            submit(job.id,job.lines);
            ReceiptService.Store(pending,Encoding.ASCII.GetBytes(job.id+"\nspooled"));
            File.Delete(halted);
        }

        internal static void Run(ConnectionConfiguration item,HostConfiguration host,ConfigurationStore store,ManualResetEvent stop,Action<bool,string> status) {
            var queue=item.Parameters["queue"];
            var token=store.GetSecret(ConnectionAgentRuntime.TokenKey(item));
            var device=store.GetSecret(HostSecret(host));
            if (String.IsNullOrEmpty(device) || token!=QueueToken(device,queue)) throw new InvalidOperationException("现场助手的 PMS 绑定已变化，请重新核对打印机");
            var endpoint=Endpoint(host);
            string stateKey;
            using(var hash=SHA256.Create()) stateKey=Encode(hash.ComputeHash(Encoding.UTF8.GetBytes(token)));
            var state=Path.Combine(store.RootPath,"receipt-jobs",stateKey);
            Directory.CreateDirectory(state);
            var pending=Path.Combine(state,"report");
            var halted=Path.Combine(state,"check-paper");
            while(!stop.WaitOne(0)) {
                try {
                    if(File.Exists(pending)) {
                        var receipt=File.ReadAllLines(pending);
                        ReceiptService.Post("report",token,new {id=Int32.Parse(receipt[0]),state=receipt[1]},endpoint);
                        File.Delete(pending);
                    }
                    if(File.Exists(halted)) throw new InvalidOperationException("出纸结果待核对，队列已暂停");
                    if(!RollPrinter.Ready(queue)) throw new InvalidOperationException("等待打印机就绪");
                    var job=ReceiptService.Post("next",token,new {},endpoint).job;
                    status(true,"打印机已连接 PMS");
                    if(job!=null) SubmitJob(state,job,(id,lines)=>RollPrinter.Print(queue,id,lines));
                } catch(Exception error) {status(false,error.Message);}
                stop.WaitOne(3000);
            }
        }
    }
}
