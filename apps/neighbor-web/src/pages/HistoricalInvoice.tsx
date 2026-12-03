import {useEffect, useRef, useState} from 'react';
import {can} from '@/lib/perm';
import './historical-invoice.css';

type Preview = {file:File; number:string; image:string; pages:number; digest:string};
type Attempt = {id:string; receipt?:string};
const spoolUrl = 'http://127.0.0.1:18759/reprint';

async function inspect(file:File, signal:AbortSignal):Promise<Preview> {
  if (!file.size || file.size > 12*1024*1024 || await file.slice(0,5).text() !== '%PDF-')
    throw Error('请选择 12 MB 以内的原票 PDF');
  const pdf = await import('pdfjs-dist');
  pdf.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs',import.meta.url).href;
  const bytes = await file.arrayBuffer();
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
  signal.throwIfAborted();
  const task = pdf.getDocument({data:bytes,isEvalSupported:false,stopAtErrors:true});
  const cancel = ()=>{void task.destroy()};
  signal.addEventListener('abort',cancel,{once:true});
  try {
    const doc = await task.promise;
    if(doc.numPages>50) throw Error('每次最多支持 50 页');
    const numbers = new Set<string>();
    let image='';
    for(let i=1;i<=doc.numPages;i++) {
      signal.throwIfAborted();
      const page=await doc.getPage(i);
      const content=await page.getTextContent();
      const text=content.items.map(item=>'str' in item?item.str:'').join(' ');
      for(const m of text.matchAll(/(?<!\d)\d{20}(?!\d)/g)) numbers.add(m[0]);
      if(i===1) {
        const original=page.getViewport({scale:1});
        const viewport=page.getViewport({scale:1200/Math.max(original.width,original.height)});
        const canvas=document.createElement('canvas');
        canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);
        await page.render({canvas,viewport}).promise;
        image=canvas.toDataURL('image/png');
        canvas.width=0;canvas.height=0;
      }
      page.cleanup();
    }
    if(numbers.size!==1) throw Error('无法识别唯一的 20 位数电票号，请选择一张发票的原始 PDF');
    return {file,number:[...numbers][0],pages:doc.numPages,image,digest};
  } finally {
    signal.removeEventListener('abort',cancel);
    await task.destroy();
  }
}

function key(digest:string){return 'pms.history-reprint.'+digest}
function previous(digest:string):Attempt|null{
  const raw=localStorage.getItem(key(digest));
  if(!raw)return null;
  const value=JSON.parse(raw) as Attempt;
  if(!/^[a-f0-9]{32}$/.test(value.id))throw Error('本机补打记录异常，请核对打印队列');
  return value;
}

export default function HistoricalInvoice(){
  const [preview,setPreview]=useState<Preview|null>(null);
  const [busy,setBusy]=useState(false),[status,setStatus]=useState(''),[error,setError]=useState('');
  const [receipt,setReceipt]=useState('');
  const [hover,setHover]=useState(false);
  const reading=useRef<AbortController|null>(null),sending=useRef(false);
  const enabled=can('business','edit');
  useEffect(()=>()=>{reading.current?.abort()},[]);
  async function select(file?:File) {
    if(sending.current)return;
    reading.current?.abort();
    const abort=new AbortController();reading.current=abort;
    setPreview(null);setReceipt('');setError('');setStatus('');
    if(!file)return;
    setStatus('正在核对原票…');
    try {
      const next=await inspect(file,abort.signal);
      if(abort.signal.aborted)return;
      const last=previous(next.digest);
      setReceipt(last?.receipt||'');setPreview(next);
      setStatus(last&&!last.receipt?'上次送印结果待核对。重试会沿用原作业。':'');
    } catch(e) {
      if(!abort.signal.aborted){setStatus('');setError(e instanceof Error?e.message:'原票读取失败')}
    }
  }
  async function print(){
    if(!preview||!enabled||sending.current||receipt)return;
    sending.current=true;setBusy(true);setError('');setStatus('正在提交本机默认打印机…');
    try {
      await navigator.locks.request(key(preview.digest),async()=>{
        let attempt=previous(preview.digest);
        if(attempt?.receipt){setReceipt(attempt.receipt);return}
        attempt??={id:crypto.randomUUID().replace(/-/g,'')};
        localStorage.setItem(key(preview.digest),JSON.stringify(attempt));
        const res=await fetch(spoolUrl,{method:'POST',headers:{'Content-Type':'application/pdf','X-Invoice-Number':preview.number,'X-Reprint-Id':attempt.id},body:preview.file,signal:AbortSignal.timeout(45000)});
        const reply=await res.json();
        if(!res.ok||reply.state!=='spooled'||!Number.isInteger(reply.job)||reply.job<1)throw Error(reply.message||'未收到打印作业回执');
        const message=(reply.driverTest?'驱动测试作业':'已送至默认打印机')+' · '+reply.device+' · Windows 作业号 '+reply.job;
        setReceipt(message);localStorage.setItem(key(preview.digest),JSON.stringify({...attempt,receipt:message}));
      });
    } catch(e) {
      setError(e instanceof TypeError||e instanceof DOMException?'本机打印服务未返回回执，请核对服务和 Windows 队列后重试。':e instanceof Error?e.message:'请核对原打印作业');
    } finally {setStatus('');setBusy(false);sending.current=false}
  }
  function newCopy(){
    if(!preview||!receipt)return;
    localStorage.removeItem(key(preview.digest));setReceipt('');setStatus('已准备另一份，确认后将再打印一份。');
  }
  return <main className="history-print"><header className="ph"><h1>历史原票补打</h1></header>
    <div className="hp-grid"><section className="card hp-controls"><h2>选择原票</h2>
      <label className={'hp-file'+(hover?' hover':'')} onDragOver={e=>{e.preventDefault();setHover(true)}} onDragLeave={()=>setHover(false)}
        onDrop={e=>{e.preventDefault();setHover(false);void select(e.dataTransfer.files[0])}}>
        <span>本机 PDF 文件</span><input type="file" accept=".pdf,application/pdf" disabled={busy} aria-invalid={!!error&&!preview}
          aria-describedby={error&&!preview?'hp-error':'hp-hint'} onChange={e=>{void select(e.target.files?.[0]);e.target.value=''}}/></label>
      <p id="hp-hint">每次选择一张数电发票，文件仅在本机处理。</p>
      {preview&&<dl><dt>文件</dt><dd>{preview.file.name}</dd><dt>发票号码</dt><dd>{preview.number}</dd><dt>份数</dt><dd>1 份，共 {preview.pages} 页</dd></dl>}
      <p>默认打印机 · A4 竖向 · 黑白 · 上半页</p>
      {receipt?<><p role="status">{receipt}</p><button className="btn" disabled={!enabled} onClick={newCopy}>准备再补打一份</button></>:<button type="button" className="btn p" disabled={!enabled||busy||!preview} onClick={()=>void print()}>{busy?'正在送印…':'确认补打一份'}</button>}
      {!enabled&&<p>当前账号仅可预览。</p>}{status&&<p role="status">{status}</p>}{error&&<p id="hp-error" role="alert">{error}</p>}
    </section><section className="card hp-preview"><h2>打印预览{preview&&preview.pages>1?' · 第 1 页':''}</h2>
      {preview?<div className="hp-paper"><div><img src={preview.image} alt="原票在 A4 纸上的打印位置"/></div></div>:<p>选择文件后可核对票面和打印位置。</p>}</section></div></main>
}
