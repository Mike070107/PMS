using System;
using System.IO;
using System.Net;
using System.Linq;
using System.Text;
using System.Threading;
using System.Collections.Generic;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Text.RegularExpressions;

namespace Pms.DataSyncAssistant
{
    // Runs in the interactive user session only. Browser credentials never leave Chrome.
    internal static class Hmpay
    {
        internal class Binding { public int port; public string merchant; public string token; }
        class Tab { public int tabId {get;set;} public string url {get;set;} }
        class Reply { public bool active {get;set;} public bool ok {get;set;} public Result data {get;set;} public string new_session {get;set;} }
        class Result { public Tab[] tabs {get;set;} public Feed value {get;set;} }
        class Feed { public string state {get;set;} public object[] rows {get;set;} public long @checked {get;set;} }
        static string Key(HostConfiguration host) { return "hmpay:"+SiteReceiptPrinter.Endpoint(host); }
        static Binding Load(ConfigurationStore store,HostConfiguration host) {
            var raw=store.GetSecret(Key(host));
            return String.IsNullOrEmpty(raw)?null:new JavaScriptSerializer().Deserialize<Binding>(raw);
        }
        static string Query(string merchant) {
            if(!Regex.IsMatch(merchant,@"^[0-9]{15}$"))throw new InvalidDataException();
            using(var r=new StreamReader(typeof(Hmpay).Assembly.GetManifestResourceStream("HmpayQuery.js")))
                return r.ReadToEnd().Replace("MARKER","'"+merchant+"'");
        }
        internal static void Verify() {
            var script=Query("123456789012345");
            if(!script.Contains("ajaxPaymentList")||script.Contains("MARKER")||!script.Contains("PAY_SUCCESS")||script.Contains("document.cookie"))throw new InvalidDataException("河马付脚本不完整");
        }
        static Reply Send(string url,object data,string token) {
            var json=new JavaScriptSerializer();
            var req=(HttpWebRequest)WebRequest.Create(url);
            req.Timeout=req.ReadWriteTimeout=11000;
            req.AllowAutoRedirect=false;
            if(req.RequestUri.IsLoopback)req.Proxy=null;
            if(token!=null)req.Headers["Authorization"]="Bearer "+token;
            if(data!=null){
                req.Method="POST";req.ContentType="application/json";
                byte[] bytes=Encoding.UTF8.GetBytes(json.Serialize(data));
                req.ContentLength=bytes.Length;
                using(var stream=req.GetRequestStream())stream.Write(bytes,0,bytes.Length);
            }
            using(var response=(HttpWebResponse)req.GetResponse())
            using(var reader=new StreamReader(response.GetResponseStream())){
                if((int)response.StatusCode/100!=2)throw new InvalidDataException();
                return json.Deserialize<Reply>(reader.ReadToEnd());
            }
        }
        static Result Bridge(string address,string session,string action,object args) {
            var r=Send(address+"/command",new {session,action,args},null);
            if(!r.ok)throw new InvalidDataException();
            return r.data;
        }
        static Feed Read(Binding b) {
            string address="http://127.0.0.1:"+b.port;
            var session=Send(address+"/status",null,null).new_session;
            if(String.IsNullOrWhiteSpace(session))throw new InvalidDataException();
            try {
                var tabs=Bridge(address,session,"list_browser_tabs",new {}).tabs.Where(t=>{
                    Uri u;return Uri.TryCreate(t.url,UriKind.Absolute,out u)&&u.GetLeftPart(UriPartial.Path)=="https://hmpay.sandpay.com.cn/merchant/index";
                }).ToArray();
                if(tabs.Length==0)return new Feed{state="login"};
                if(tabs.Length!=1)return new Feed{state="error"};
                Bridge(address,session,"attach_tab",new {tabId=tabs[0].tabId});
                return Bridge(address,session,"evaluate",new {code=Query(b.merchant)}).value;
            } finally {try{Bridge(address,session,"close_session",new {});}catch{}}
        }
        internal static void Start() {
            var t=new Thread(new ThreadStart(Loop)){IsBackground=true};t.Start();
        }
        static void Loop() {
            DateTime nextIdle=DateTime.MinValue;
            using(var gate=new Mutex(false,@"Local\Pms.Hmpay.Interactive")){
                while(true){
                    bool acquired=false;
                    try {
                        try{acquired=gate.WaitOne(0);}catch(AbandonedMutexException){acquired=true;}
                        if(acquired){
                            var store=new ConfigurationStore();
                            var host=store.Load().Host;
                            var b=Load(store,host);
                            if(b!=null){
                                var endpoint=SiteReceiptPrinter.Endpoint(host)+"/fees/hmpay/";
                                var demand=Send(endpoint+"demand",new {merchant=b.merchant},b.token);
                                if(!demand.active&&DateTime.UtcNow<nextIdle){Thread.Sleep(3000);continue;}
                                Feed f;
                                var at=(DateTime.UtcNow.Ticks-621355968000000000L)/10000;
                                try{f=Read(b)??new Feed{state="error"};}catch{f=new Feed{state="error"};}
                                f.@checked=at;
                                var current=Load(store,host);
                                if(current!=null&&current.token==b.token&&current.merchant==b.merchant)
                                    Send(endpoint+"feed",f,b.token);
                                nextIdle=DateTime.UtcNow.AddMinutes(3);
                                Thread.Sleep(f.state=="ok"?3000:8000);
                                continue;
                            }
                        }
                    }catch(Exception){/* No request bodies or credentials in logs. PMS expires stale samples. */}
                    finally{if(acquired)gate.ReleaseMutex();}
                    Thread.Sleep(5000);
                }
            }
        }
        internal static void Settings(Window parent,ConfigurationStore store,HostConfiguration host){
            var b=Load(store,host);
            var p=new StackPanel{Margin=new Thickness(20)};
            var w=new Window{Owner=parent,Title="杉德河马付 · 到账核对",Width=430,SizeToContent=SizeToContent.Height,WindowStartupLocation=WindowStartupLocation.CenterOwner,Content=p};
            Action<string> label=s=>p.Children.Add(new TextBlock{Text=s,TextWrapping=TextWrapping.Wrap,Margin=new Thickness(0,10,0,4)});
            label("保持助手或托盘运行，在 Kimi 扩展连接的浏览器中只打开一个河马付商户后台。登录过期请在浏览器重新登录。");
            label("PMS 服务地址  "+SiteReceiptPrinter.Endpoint(host));
            label("商户号（15 位）");var merchant=new TextBox{Text=b==null?"":b.merchant};p.Children.Add(merchant);
            label("本机 Kimi WebBridge 端口");var port=new TextBox{Text=b==null?"10086":b.port.ToString()};p.Children.Add(port);
            label("PMS 河马付同步密钥（留空保留，勿填商户密码）");var token=new PasswordBox();p.Children.Add(token);
            var error=new TextBlock{Foreground=System.Windows.Media.Brushes.Firebrick,TextWrapping=TextWrapping.Wrap};p.Children.Add(error);
            var save=new Button{Content="保存并启用",Margin=new Thickness(0,16,0,8)};p.Children.Add(save);
            var off=new Button{Content="停用并清除本机绑定",IsEnabled=b!=null};p.Children.Add(off);
            save.Click+=delegate{
                int n;string key=token.Password.Length==0&&b!=null?b.token:token.Password;
                if(!Regex.IsMatch(merchant.Text,@"^[0-9]{15}$")||!Int32.TryParse(port.Text,out n)||n<1||n>65535||!Regex.IsMatch(key,@"^[a-zA-Z0-9_-]{43}$")){
                    error.Text="请核对商户号、端口和 43 位同步密钥。";return;
                }
                try{store.SetSecret(Key(host),new JavaScriptSerializer().Serialize(new Binding{merchant=merchant.Text,port=n,token=key}));w.Close();}
                catch{error.Text="绑定保存失败，请检查本机配置权限。";}
            };
            off.Click+=delegate{try{store.SetSecret(Key(host),"");w.Close();}catch{error.Text="无法停用，请核对配置权限。";}};
            w.ShowDialog();
        }
    }
    public partial class MainWindow {
        void Hmpay_Click(object sender,RoutedEventArgs e){
            try{Hmpay.Settings(this,_store,_configuration.Host);}
            catch{MessageBox.Show("无法读取河马付设置，请核对助手服务地址和本机配置。");}
        }
    }
}
