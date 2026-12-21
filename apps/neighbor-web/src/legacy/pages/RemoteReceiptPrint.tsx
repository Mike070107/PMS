import { useEffect, useRef, useState } from 'react';
import { Button } from 'antd';
import { apartmentCashier } from '@pms/api-client';

type Printer = apartmentCashier.ReceiptPrinter;
const resultText:Record<string,string> = {
  spooled:'已送入 Windows 打印队列，请核对现场出纸。',
  unknown:'打印结果待确认，请先检查现场出纸和 Windows 队列，避免重复打印。',
  cancelled:'任务已取消，请核对授权后从收费记录补打。',
  expired:'助手未及时领取任务。请检查打印机，确认未出纸后从收费记录补打。',
};
export default function RemoteReceiptPrint({receiptNo,reprint}:{receiptNo:string;reprint:boolean}) {
  const [printers,setPrinters]=useState<Printer[]>([]);
  const [choice,select]=useState('');
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState('');
  const [message,setMessage]=useState('');
  const [busy,setBusy]=useState(false);
  const [sent,setSent]=useState(false);
  const alive=useRef(false);
  const lock=useRef(false);
  const pending=useRef<{printer:number; requestId:string; jobId?:number} | undefined>(undefined);
  async function refresh(){
    setLoading(true); setError('');
    try {
      const list=await apartmentCashier.receiptPrinters();
      if(!alive.current)return;
      setPrinters(list);
      select(prev=>list.some(p=>p.online && String(p.id)===prev)?prev:'');
    } catch {setPrinters([]);setError('未能读取可用打印机，请刷新重试。');}
    finally{if(alive.current)setLoading(false);}
  }
  useEffect(()=>{alive.current=true;void refresh();return ()=>{alive.current=false;};},[]);
  async function send(){
    if(lock.current||sent||!choice)return;
    lock.current=true;setBusy(true);setError('');
    const task=pending.current??{printer:Number(choice),requestId:crypto.randomUUID()};
    pending.current=task;
    try {
      if(!task.jobId){
        setMessage('正在提交远程打印任务…');
        const job=await apartmentCashier.queueReceipt(task.printer,receiptNo,reprint,task.requestId);
        task.jobId=job.id;
      }
      for(let i=0;i<10 && alive.current;i++){
        setMessage('已提交，等待打印助手回执…');
        const {state}=await apartmentCashier.receiptPrintStatus(task.jobId);
        if(!alive.current)return;
        if(resultText[state]){
          setMessage(resultText[state]);setSent(true);return;
        }
        await new Promise(resolve=>window.setTimeout(resolve,1200));
      }
      if(alive.current)setMessage('尚未收到回执，请查询原任务并核对出纸。');
    } catch(e){
      if(!alive.current)return;
      setMessage('');
      const code=(e as {httpStatus?:number}).httpStatus;
      if(!task.jobId && code && [400,403,409].includes(code)){
        pending.current=undefined;
        setError(e instanceof Error?e.message:'打印申请被拒绝，请核对设备及授权。');
      }else setError('未能确认打印结果，请核对现场出纸。继续时只核对原任务。');
    } finally {lock.current=false;if(alive.current)setBusy(false);}
  }
  const online=printers.some(p=>p.online);
  return <section className="remote-ticket" aria-label="远程小票打印">
    <div className="remote-ticket-heading">
      <label htmlFor="receipt-destination">远程打印机</label>
      <Button type="link" size="small" disabled={loading||!!pending.current} onClick={()=>void refresh()}>刷新状态</Button>
    </div>
    {printers.length>0&&<div className="remote-ticket-controls">
      <select id="receipt-destination" value={choice} disabled={loading||!!pending.current} onChange={e=>select(e.target.value)}>
        <option value="">请选择打印机</option>
        {printers.map(p=><option key={p.id} value={p.id} disabled={!p.online}>{p.name} · {p.online?'在线':'离线'}</option>)}
      </select>
      <Button disabled={!choice||loading||sent} loading={busy} onClick={()=>void send()}>
        {sent?'已处理':pending.current?.jobId?'查询原任务':pending.current?'核对原请求':reprint?'远程补打':'远程打印'}
      </Button>
    </div>}
    <div role="status">{loading?'正在读取授权打印机…':error||message||(!printers.length?'暂无授权打印机，请联系管理员在「员工与权限 → 打印服务」中授权。':!online?'打印机均离线，请检查打印电脑和助手服务。':'请核对打印位置后再发送。')}</div>
  </section>;
}
