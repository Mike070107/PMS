import BrowserInvoicePrint from './BrowserInvoicePrint';
import {useEffect, useRef, useState} from 'react';
import {request} from '@pms/api-client';
import {printAttempt} from './printReceipt';
import InvoiceSheet from './InvoiceSheet';
import InvoicePickup from './InvoicePickup';
import './record-invoice.css';

type Attempt = {id:string; receipt?:string};
type Props = {vendorDay?:string;id:number; txnNo:string; number:string; tenant:number|string; canPrint:boolean; onClose:()=>void};

function lastAttempt(key:string):Attempt|null {
  const raw=localStorage.getItem(key);
  if(!raw)return null;
  const value=JSON.parse(raw) as Attempt;
  if(!/^[a-f0-9]{32}$/.test(value.id))throw Error('本机补打记录异常，请核对打印队列');
  return value;
}

export default function RecordInvoice({id,txnNo,number,tenant,canPrint,onClose,vendorDay}:Props){
  const dialog=useRef<HTMLDialogElement>(null),running=useRef(false);
  const [pdf,setPdf]=useState<{blob:Blob;url:string}|null>(null);
  const [preview,setPreview]=useState<Blob|null>(null);
  const [loading,setLoading]=useState(true),[retry,setRetry]=useState(0);
  const [busy,setBusy]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState('');
  const [receipt,setReceipt]=useState('');
  const key='pms.record-reprint.'+tenant+'.'+id+'.'+number;
  useEffect(()=>{
    const el=dialog.current;el?.showModal();return ()=>el?.close();
  },[]);
  useEffect(()=>{
    let current=true,url='';
    setPreview(null);setPdf(null);setLoading(true);setError('');setMessage('');setReceipt('');
    async function load(){
      try{
        const blob=await request<Blob>({url:vendorDay?'/fees/baiwang/invoices/'+number+'/original.pdf?day='+vendorDay:'/fees/baiwang/cashier/'+id+'/original.pdf',responseType:'blob',timeout:45000});
        if(!blob.type.startsWith('application/pdf')||await blob.slice(0,5).text()!=='%PDF-')throw Error('未取得这笔办理单的原票 PDF');
        if(!current)return;
        url=URL.createObjectURL(blob);setPdf({blob,url});
        const last=lastAttempt(key);
        if(last?.receipt)setReceipt(last.receipt);
        else if(last)setMessage('上次送印结果待核对，重试将沿用原作业。');
      }catch(e){if(current)setError(e instanceof Error?e.message:'读取原票失败')}
      finally{if(current)setLoading(false)}
    }
    void load();
    return ()=>{current=false;if(url)URL.revokeObjectURL(url)};
  },[id,key,retry,vendorDay]);
  async function print(){
    if(!pdf||preview!==pdf.blob||!canPrint||running.current||receipt)return;
    running.current=true;setBusy(true);setError('');setMessage('');
    let report:ReturnType<typeof printAttempt>|undefined;
    try {
      await navigator.locks.request(key,async()=>{
        let job=lastAttempt(key);
        if(job?.receipt){setReceipt(job.receipt);return}
        job??={id:crypto.randomUUID().replace(/-/g,'')};
        localStorage.setItem(key,JSON.stringify(job));
        if(!vendorDay)report=printAttempt(id,number,'reprint',job.id);
        void report?.('sending');
        const res=await fetch('http://127.0.0.1:18759/reprint',{
          method:'POST',body:pdf.blob,signal:AbortSignal.timeout(45000),
          headers:{'Content-Type':'application/pdf','X-Invoice-Number':number,'X-Reprint-Id':job.id}
        });
        const reply=await res.json();
        if(!res.ok||reply.state!=='spooled'||!Number.isInteger(reply.job)||reply.job<1)throw Error(reply.message||'未收到打印作业回执');
        const saved=vendorDay||await report?.('sent',reply.job);
        const result=(saved?'发票打印已发送':'发票打印已发送，办理记录未确认收到回执，请勿重复打印')+' · '+(reply.driverTest?'驱动测试作业':'已送至默认打印机')+' · '+reply.device+' · Windows 作业号 '+reply.job;
        setReceipt(result);localStorage.setItem(key,JSON.stringify({...job,receipt:result}));
      });
    }catch(e){void report?.('unknown');setError(e instanceof TypeError||e instanceof DOMException?'本机打印服务未返回回执，请先检查 Windows 打印队列。确认未送印后可用浏览器打印，或启动本机打印服务后重试。':e instanceof Error?e.message:'请核对原打印作业')}
    finally{running.current=false;setBusy(false)}
  }
  return <dialog className="rec-invoice" ref={dialog} aria-labelledby="rec-invoice-title"
    onCancel={e=>{e.preventDefault();if(!running.current)onClose()}}>
    <header><h2 id="rec-invoice-title">发票打印预览</h2><button type="button" className="btn" disabled={busy} onClick={onClose}>关闭</button></header>
    <div className="rec-invoice-meta">{(vendorDay||txnNo)&&<span>{vendorDay?'开票日期 '+vendorDay:'办理单号 '+txnNo}</span>}<span>发票号码 {number}</span>{!vendorDay&&<InvoicePickup id={id} number={number}/>}</div>
    {loading&&<p role="status">正在读取本单原票…</p>}
    {pdf&&<InvoiceSheet key={pdf.url} blob={pdf.blob} onReady={setPreview} retry={()=>setRetry(v=>v+1)}/>}
    {error&&<p role="alert">{error} {!loading&&!pdf&&<button className="btn" onClick={()=>setRetry(v=>v+1)}>重新读取原票</button>}</p>}
    {message&&<p role="status">{message}</p>}{receipt&&<p role="status">{receipt}</p>}
    <footer><div>{pdf&&<a href={pdf.url} target="_blank" rel="noreferrer">在新窗口查看 PDF</a>} {pdf&&<a href={pdf.url} download={number+'.pdf'}>下载原票 PDF</a>}{pdf&&canPrint&&!receipt&&<BrowserInvoicePrint url={pdf.url} disabled={busy||preview!==pdf.blob}/>}<small>补打使用本机打印服务</small></div>
      {canPrint&&(receipt?<button className="btn" onClick={()=>{localStorage.removeItem(key);setReceipt('');setMessage('已准备另一份，确认后将再打印一份。')}}>准备再补打一份</button>:
        <button className="btn p" disabled={!pdf||preview!==pdf.blob||busy} onClick={()=>void print()}>{busy?'正在送印…':'确认补打一份'}</button>)}</footer>
  </dialog>;
}
