import BrowserInvoicePrint from './BrowserInvoicePrint';
import {auth} from '@/lib/auth';
import {ReceiptSteps,type Step} from './ReceiptProgress';
import InvoiceSheet from './InvoiceSheet';
import './record-invoice.css';
import {printAttempt} from './printReceipt';
import Icon from '@/components/Icon';
import {useEffect,useRef,useState} from 'react';
import {request} from '@pms/api-client';
import {can} from '@/lib/perm';
import BaiwangProductPicker, {type ListedProduct} from './BaiwangProductPicker';
import BaiwangSmsLogin from './BaiwangSmsLogin';
import InvoicePickup from './InvoicePickup';
import './cashier-invoice.css';

interface Buyer {note:string;kind:'person'|'company';name:string;taxId:string;email:string;phone:string;address:string;telephone:string;bank:string;account:string}
interface Order {challenge?:number;buyer?:string;lines?:{name:string;rate:string;amount:string}[];outcome?:string;reason?:string;state:string;number:string|null;hash:string;amountCents:number}
interface Defaults {billedPeriod?:string;phone?:string;prepared?:Draft|null;room:string;personTitle?:string;project:string;note:string;amountCents:number;txnNo:string;order:Order|null}
interface Draft {hash:string;invoice:{xsfMc:string;xsfNsrsbh:string;jshj:string;hjje:string;hjse:string;bz?:string;detailParam:{spmc:string;spmcJc?:string;sl:string;dj:string;je:string;dw:string;slv:string;se:string}[]}}
interface Customer {name:string;taxId:string}
interface Pending {id:number;hash:string}
const sleep=(ms:number)=>new Promise<void>(ok=>setTimeout(ok,ms));
const printer='http://127.0.0.1:18759/invoice';
const blank:Buyer={note:'',kind:'person',name:'',taxId:'',phone:'',email:'',address:'',telephone:'',bank:'',account:''};
const errorText=(e:unknown)=>e instanceof Error?e.message:'请求未完成';
const storageKey=(scope:string)=>'pms.cashier.invoice:'+scope;
function pendingRows(scope:string):Pending[]{
  try{
    const rows:unknown=JSON.parse(sessionStorage.getItem(storageKey(scope))||'[]');
    return Array.isArray(rows)?rows.filter(row=>row&&Number.isSafeInteger(row.id)&&row.id>0&&/^[0-9a-f]{64}$/.test(row.hash)):[];
  }catch{return []}
}
function remember(scope:string,id:number,row?:Pending){
  const rows=pendingRows(scope).filter(v=>v.id!==id);
  if(row)rows.push(row);
  sessionStorage.setItem(storageKey(scope),JSON.stringify(rows));
}
export function pendingInvoice(scope:string){return pendingRows(scope)[0]?.id}
export function rejectionText(order:{reason?:string}){
  return '百旺未受理本次开票。'+(order.reason||'原单没有保存拒绝原因。')+' 请在百旺核对原单，勿重复提交。';
}
function validate(b:Buyer){
  const errors:Partial<Record<keyof Buyer,string>>={};
  if(!b.name.trim()||(b.kind==='person'&&(b.name.trim().length<2||b.name.trim().length>96)))errors.name=b.kind==='person'?'请填写 2 至 96 个字符的自然人名称':'请填写公司全称';
  if(b.kind==='company'&&!/^(?:[A-Z0-9]{15}|[A-Z0-9]{17,18}|[A-Z0-9]{20})$/i.test(b.taxId.trim()))errors.taxId='请核对公司纳税人识别号';
  if(b.phone&&!/^1\d{10}$/.test(b.phone.trim()))errors.phone='请填写 11 位手机号';
  if(b.email&&(b.email.split(';').length>4||b.email.split(';').some(s=>!/^[^\s@;]+@[^\s@;]+\.[^\s@;]+$/.test(s))))errors.email='请核对邮箱，多个地址以英文分号分隔';
  return errors;
}


export default function CashierInvoice({id,scope,resume,onClose,writeReceipt,steps=[],onSteps,onContinue}:{resume?:boolean;steps?:Step[];onSteps?:(steps:Step[])=>void;onContinue?:()=>void;id:number;scope:string;onClose:()=>void;writeReceipt?:string}){
  const base='/fees/baiwang/cashier/'+id,dialog=useRef<HTMLDialogElement>(null);
  const identity=useRef(auth.captureIdentity()).current;
  const initial=useRef(pendingRows(scope).find(v=>v.id===id)).current;
  const [stage,setStage]=useState<'ask'|'edit'|'result'>(initial?'result':resume?'edit':'ask');
  const [pushPhone,setPushPhone]=useState(false);
  const [info,setInfo]=useState<Defaults|null>(null),[buyer,setBuyer]=useState<Buyer>(blank);
  const [draft,setDraft]=useState<Draft|null>(null);
  const [product,setProduct]=useState<ListedProduct|null>(null);
  const [face,setFace]=useState<Draft['invoice']|null>(null);
  const [customers,setCustomers]=useState<Customer[]>([]),[active,setActive]=useState(-1),[search,setSearch]=useState(false);
  const [searchError,setSearchError]=useState(''),[errors,setErrors]=useState<ReturnType<typeof validate>>({});
  const [message,setMessage]=useState(''),[busy,setBusy]=useState(false),[retry,setRetry]=useState(0);
  const [issued,setIssued]=useState(''),[pdf,setPdf]=useState<Blob|null>(null);
  const [preview,setPreview]=useState<Blob|null>(null),[sheetVersion,setSheetVersion]=useState(0);
  const [printState,setPrintState]=useState<'ask'|'sending'|'sent'|'error'>('ask');
  const [prompt,setPrompt]=useState<Order|null>(null);
  const [rejected,setRejected]=useState('');
  const invoiceSteps:Step[]=stage!=='result'?[]:[{label:issued?'开票成功':prompt?'等待二次确认':rejected?'百旺未受理':busy?'等待百旺开票回执':'开票结果待核对',state:issued?'done':busy?'waiting':'attention',note:issued||rejected||undefined}];
  if(issued)invoiceSteps.push({label:pdf?'原票已核验':'等待百旺生成 PDF',state:pdf?'done':busy?'waiting':'attention'});
  if(printState!=='ask')invoiceSteps.push({label:printState==='sent'?'发票打印已发送':printState==='sending'?'等待打印队列回执':'打印结果待核对',state:printState==='sent'?'done':printState==='sending'?'waiting':'attention'});
  useEffect(()=>{onSteps?.(invoiceSteps)},[stage,issued,busy,printState,rejected,prompt,pdf]);
  const url=useRef(''),alive=useRef(true),running=useRef(false),skipPrint=useRef<HTMLButtonElement>(null);
  useEffect(()=>{if(pdf)skipPrint.current?.focus()},[pdf]);
  const pending=useRef<Pending|undefined>(initial), revision=useRef(0), initialized=useRef(false);
  useEffect(()=>{
    alive.current=true;const el=dialog.current;el?.showModal();
    return ()=>{alive.current=false;el?.close();if(url.current)URL.revokeObjectURL(url.current)};
  },[]);
  function edit(field:keyof Buyer,value:string){
    if(field==='phone')setPushPhone(false);
    revision.current++;setDraft(null);setMessage('');setErrors(e=>({...e,[field]:undefined}));
    setBuyer(b=>({...b,[field]:value,...(field==='name'&&b.kind==='company'?{taxId:''}:{})}));
    if(field==='name'&&buyer.kind==='company'){setCustomers([]);setActive(-1);setSearch(true);setSearchError(value.trim()?'正在查找历史客户…':'')}
  }
  const personalName=useRef<string|null>(null);
  function toggle(person:boolean){
    if(!person)personalName.current=buyer.name;
    setPushPhone(false);
    revision.current++;setDraft(null);setErrors({});setCustomers([]);setActive(-1);setSearch(false);setSearchError('');setMessage('');
    setBuyer(b=>({...b,kind:person?'person':'company',name:person?(personalName.current??info?.personTitle??info?.room??''):'',taxId:'',address:'',telephone:'',bank:'',account:''}));
  }
  function choose(c:Customer){
    revision.current++;setBuyer(b=>({...b,name:c.name,taxId:c.taxId}));setDraft(null);setSearch(false);setSearchError('');setCustomers([]);setActive(-1);setErrors(e=>({...e,name:undefined,taxId:undefined}));
  }
  useEffect(()=>{
    if(stage!=='edit')return;
    let current=true;
    request<Defaults>({url:base}).then(v=>{
      if(!current)return;setInfo(v);
      if(v.order){pending.current={id,hash:v.order.hash};setStage('result');return}
      if(!initialized.current){setBuyer({...blank,name:v.personTitle||v.room,note:v.note||'',phone:v.phone||''});if(v.prepared)setFace(v.prepared.invoice);initialized.current=true;}
    }).catch(e=>{if(current)setMessage(errorText(e))});
    return ()=>{current=false};
  },[stage,base,retry,id]);
  useEffect(()=>{
    if(stage!=='edit'||!info||Object.keys(validate(buyer)).length)return;
    let current=true;const rev=revision.current;
    const t=setTimeout(()=>{request<Draft>({method:'POST',url:base+'/preview',data:{...buyer,phone:pushPhone?buyer.phone:'',...(product&&{productId:product.id,productTerm:product.spmc})}}).then(v=>{
      if(current&&rev===revision.current){setDraft(v);setFace(v.invoice);setMessage('')}
    }).catch(e=>{if(current&&rev===revision.current)setMessage(errorText(e))})},180);
    return ()=>{current=false;clearTimeout(t)};
  },[buyer,pushPhone,product,stage,info,base,retry]);
  useEffect(()=>{
    if(!search||buyer.kind!=='company'||!buyer.name.trim())return;
    let current=true;const rev=revision.current;
    const t=setTimeout(()=>{request<Customer[]>({url:base+'/customers',query:{name:buyer.name.trim()}}).then(rows=>{
      if(current&&rev===revision.current){setCustomers(rows);setActive(-1);setSearchError(rows.length?'':'无匹配客户，可手动填写公司名称和税号')}
    }).catch(()=>{if(current)setSearchError('历史客户暂不可用，可填写完整公司名称和税号')})},180);
    return ()=>{current=false;clearTimeout(t)};
  },[buyer.kind,buyer.name,base,search]);
  function showRejection(order:Order,job:Pending){
    if(order.hash!==job.hash)throw Error('回执与确认票面不一致，请核对原单');
    if(order.challenge&&order.state!=='issued'){
      remember(scope,id);
      if(alive.current){
        setPrompt(order);
        setMessage(order.challenge===-5?'未填写手机和邮箱。继续开票将不推送发票，可下载或打印。':order.reason||'请核对百旺提示');
      }
      return true;
    }
    if(order.state==='issued'||order.outcome!=='not_accepted'||order.hash!==job.hash)return false;
    remember(scope,id);
    if(alive.current){
      const text=rejectionText(order);
      setRejected(text);setMessage(text);
    }
    return true;
  }
  async function follow(job:Pending){
    if(alive.current)setMessage('正在按原开票订单回查…');
    let order:Order|undefined;
    const deadline=Date.now()+120000;
    for(let attempt=0;Date.now()<deadline;attempt++){
      if(attempt)await sleep(2000);
      if(!alive.current||!auth.isCurrent(identity))return;
      try{order=await request<Order>({method:'POST',url:base+'/reconcile'})}
      catch(e){
        if((e as {httpStatus?:number}).httpStatus===404){
          const current=await request<Defaults>({url:base});
          if(!current.order&&alive.current){remember(scope,id);pending.current=undefined;setStage('edit');throw Error('暂未查到开票订单，请核对当前预览后确认');}
        }
        throw e;
      }
      if(order.hash!==job.hash)throw Error('回查订单与确认的票面不一致');
      if(showRejection(order,job))return;
      if(order.state==='issued'&&order.number)break;
      setMessage(order.outcome==='accepted'?'百旺已受理，正在等待开票…':'提交结果待核对，正在查询原订单，请勿重复开票。');
    }
    if(!order?.number||order.state!=='issued')throw Error('等待已超过 120 秒。请到发票查询核对原单，请勿重复开票。');
    if(!auth.isCurrent(identity))return;
    if(!alive.current){remember(scope,id);return}
    setRejected('');setIssued(order.number);setMessage('发票已开具，正在核对原票…');
    let blob:Blob;
    for(;;){
      try{blob=await request<Blob>({url:base+'/original.pdf',responseType:'blob',timeout:45000});break}
      catch(e){
        if(!alive.current||!auth.isCurrent(identity))return;
        if(Date.now()>=deadline||![502,503,504].includes((e as {httpStatus?:number}).httpStatus||0))
          throw Error('发票已开具，原票暂未取得。请稍后继续查询本单，不要重新开票。');
        setMessage('发票已开具，正在等待百旺生成 PDF…');
        await sleep(2000);
        if(!alive.current||!auth.isCurrent(identity))return;
      }
    }
    if(!alive.current||!auth.isCurrent(identity))return;
    if(!blob.type.startsWith('application/pdf')||await blob.slice(0,5).text()!=='%PDF-')throw Error('暂未取得已核对的原票 PDF');
    if(url.current)URL.revokeObjectURL(url.current);
    url.current=URL.createObjectURL(blob);setPdf(blob);
    remember(scope,id);pending.current=undefined;
    setMessage('开票成功，已核对原票。');
  }
  // 旧版待办中即使保存过打印勾选，也只能恢复查询。每次送印都需由收银员明确选择。
  async function printOriginal(){
    if(!pdf||preview!==pdf||!issued||running.current||printState==='sent')return;
    const report=printAttempt(id,issued,'print');void report('sending');
    running.current=true;setBusy(true);setPrintState('sending');setMessage('正在送至本机默认打印机…');
    try{
      const res=await fetch(printer,{method:'POST',headers:{'Content-Type':'application/pdf','X-Invoice-Number':issued},body:pdf,signal:AbortSignal.timeout(45000)});
      const r=await res.json();
      if(!res.ok||r.state!=='spooled'||!Number.isSafeInteger(r.job)||r.job<1){
        void report('unknown');if(!alive.current)return;
        setPrintState('error');setMessage('发票已开具。'+(r.message||'打印作业需要核对'));return;
      }
      const saved=await report('sent',r.job);
      if(!alive.current)return;
      setPrintState('sent');
      setMessage('已送至 '+r.device+'，Windows 作业号 '+r.job+(r.driverTest?'（驱动联调）':'')+(saved?'':'。办理记录未确认收到打印回执，请勿重复打印。'));
    }catch{
      void report('unknown');
      if(alive.current){setPrintState('error');setMessage('发票已开具，未收到打印回执。请先核对本机打印队列，确认未送印后可用浏览器打印。')}
    }finally{running.current=false;if(alive.current)setBusy(false)}
  }
  async function run(submit:boolean,approval?:Order){
    if(running.current)return;
    if(submit){
      const invalid=validate(buyer);setErrors(invalid);
      const first=Object.keys(invalid)[0];if(first){dialog.current?.querySelector<HTMLInputElement>('#ci-'+first)?.focus();return}
      if(!draft){setMessage('请等候后台核对票面后确认');return}
    }
    running.current=true;setBusy(true);
    try{
      if(approval?.challenge&&pending.current){
        const job=pending.current;
        setPrompt(null);remember(scope,id,job);setMessage('正在按原申请号确认…');
        const reply=await request<Order>({method:'POST',url:base+'/approve',data:{hash:job.hash,code:approval.challenge},timeout:45000});
        if(!auth.isCurrent(identity)||showRejection(reply,job))return;
      }else if(submit&&draft){
        const job={id,hash:draft.hash};remember(scope,id,job);pending.current=job;
        setStage('result');setMessage('正在提交百旺开票申请…');
        try{const reply=await request<Order>({method:'POST',url:base+'/confirm',data:{...buyer,phone:pushPhone?buyer.phone:'',...(product&&{productId:product.id,productTerm:product.spmc}),hash:draft.hash},timeout:45000});
          if(!auth.isCurrent(identity)||showRejection(reply,job))return;
        }
        catch(e){
          if(!auth.isCurrent(identity))return;
          const http=(e as {httpStatus?:number}).httpStatus;
          if(http&&[400,403,409,422].includes(http)){
            remember(scope,id);pending.current=undefined;setStage('edit');throw e;
          }
          // 先核对是否已经保存订单，避免因提交前的禁用或断线把本单锁死。
          const current=await request<Defaults>({url:base});
          if(!current.order){remember(scope,id);pending.current=undefined;setStage('edit');throw e;}
        }
      }
      if(pending.current&&auth.isCurrent(identity))await follow(pending.current);
    }catch(e){if(alive.current)setMessage(errorText(e))}
    finally{running.current=false;if(alive.current)setBusy(false)}
  }
  useEffect(()=>{if(stage==='result'&&pending.current&&!running.current)void run(false)},[stage]);
  const loginPanel=can('invoice-account','edit')?<details><summary>百旺短信认证</summary><BaiwangSmsLogin onConnected={()=>{if(stage==='result')void run(false);else setRetry(v=>v+1)}}/></details>:null;
  const input=(key:Exclude<keyof Buyer,'kind'|'name'>,label:string,max:number)=><label htmlFor={'ci-'+key}>{label}<input id={'ci-'+key} value={buyer[key]} maxLength={max} aria-invalid={!!errors[key]} aria-describedby={'ci-err-'+key} onChange={e=>edit(key,e.target.value)}/><small id={'ci-err-'+key}>{errors[key]}</small></label>;
  if(pdf)return <dialog ref={dialog} className="rec-invoice ci-preview" aria-labelledby="ci-title"
    onCancel={e=>{e.preventDefault();if(!busy)onClose()}}>
    <header><h2 id="ci-title">发票打印预览</h2><InvoicePickup id={id} number={issued}/></header>
    <div className="rec-invoice-meta"><span>发票号码 {issued}</span>
      <a href={url.current} target="_blank" rel="noreferrer">查看原票 PDF</a>
      <a href={url.current} download={issued+'.pdf'}>下载原票 PDF</a>
    </div>
    <p role={printState==='error'?'alert':'status'}>{message}</p>
    <details><summary>办理进度</summary><ReceiptSteps steps={[...steps,...invoiceSteps]}/></details>
    <InvoiceSheet key={sheetVersion} blob={pdf} onReady={setPreview} retry={()=>{setPreview(null);setSheetVersion(v=>v+1)}}/>
    <footer>
      {printState!=='sent'&&url.current&&<BrowserInvoicePrint url={url.current} disabled={busy||preview!==pdf}/>}
      <div className="ci-print-actions">
        <button ref={skipPrint} className="btn" disabled={busy} onClick={onClose}>{printState==='ask'?'暂不打印':'关闭'}</button>
        {printState!=='sent'&&<button className="btn p" disabled={busy||preview!==pdf} onClick={()=>void printOriginal()}>
          {printState==='sending'?'正在打印…':printState==='error'?'确认重试打印':'确认打印一份'}</button>}
      </div>
    </footer>
  </dialog>;
  return <dialog ref={dialog} className={'cashier-invoice '+(stage==='edit'?'':stage==='ask'?' ci-ask':' ci-result')} aria-labelledby="ci-title" onCancel={e=>{e.preventDefault();if(!busy)onClose()}}>
    <div className="ci-head"><h2 id="ci-title"><Icon name={stage==='ask'?'ok-fill':'receipt'} size={22}/>{stage==='ask'?'收款成功，是否开发票？':stage==='edit'?'电子发票（普通发票）':'开票结果'}</h2></div>
    {stage==='ask'&&<ReceiptSteps steps={steps}/>}
    {stage==='ask'&&writeReceipt&&<p role="status" style={{padding:'0 20px',overflowWrap:'anywhere'}}>{writeReceipt}</p>}
    {stage==='ask'?<footer><button className="btn" onClick={onClose}>否</button><button className="btn p" onClick={()=>setStage('edit')}>是，开发票</button></footer>:
    stage==='edit'?<><main>
      {info?<><div className="ci-overview"><span>收款单号　{info.txnNo}</span><b>实收 ¥{(info.amountCents/100).toFixed(2)}</b></div>
      <div className="ci-parties"><fieldset><legend><Icon name="users" size={17}/>购买方</legend><label className="ci-check"><input type="checkbox" checked={buyer.kind==='person'} onChange={e=>toggle(e.target.checked)}/>自然人</label>
      <div className="ci-grid"><div className="ci-name"><label htmlFor="ci-name">开票抬头（可修改）</label><input id="ci-name" role="combobox" autoComplete="off" aria-expanded={customers.length>0} aria-controls="ci-customers" aria-autocomplete="list" aria-activedescendant={active>=0?'ci-opt-'+active:undefined} aria-invalid={!!errors.name} aria-describedby="ci-err-name" maxLength={100} value={buyer.name}
        onChange={e=>edit('name',e.target.value)} onBlur={()=>{setSearchError('');setSearch(false);setCustomers([]);setActive(-1)}} onKeyDown={e=>{
          if(!customers.length)return;
          if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();setActive(n=>(n+(e.key==='ArrowDown'?1:-1)+customers.length)%customers.length)}
          if(e.key==='Enter'&&active>=0){e.preventDefault();choose(customers[active])}
          if(e.key==='Escape'){e.preventDefault();e.stopPropagation();setSearch(false);setCustomers([]);setActive(-1)}
        }}/><small id="ci-err-name">{errors.name||searchError}</small>
        <ul id="ci-customers" role="listbox" hidden={!customers.length}>{customers.map((c,i)=><li key={c.name+c.taxId} id={'ci-opt-'+i} role="option" aria-selected={active===i} onMouseDown={e=>e.preventDefault()} onClick={()=>choose(c)}>{c.name}<span>{c.taxId}</span></li>)}</ul></div>
        {buyer.kind==='company'&&input('taxId','纳税人识别号',20)}</div>
        {buyer.kind==='company'&&<details><summary>地址、电话及开户信息</summary><div className="ci-grid">{input('address','地址',100)}{input('telephone','电话',30)}{input('bank','开户行',100)}{input('account','账号',50)}</div></details>}</fieldset>
      <fieldset className="ci-seller"><legend><Icon name="building" size={17}/>销售方</legend><dl><dt>名称</dt><dd>{face?.xsfMc||'待后台核对'}</dd><dt>纳税人识别号</dt><dd>{face?.xsfNsrsbh||'—'}</dd></dl></fieldset></div>
      <section className="ci-lines" aria-label="收费明细">
        <div className="ci-product"><span>收费项目　<b>{info.project}</b></span><BaiwangProductPicker label="更换发票商品" url={base+'/products'} current={product?.spmcJc||face?.detailParam[0]?.spmcJc} onSelect={item=>{revision.current++;setProduct(item);setDraft(null);setFace(null);setMessage('')}}/></div>
        <div className="ci-table-wrap"><table><thead><tr>{['项目名称','单位','数量','单价（含税）','金额（含税）','税率','税额'].map(h=><th key={h} scope="col">{h}</th>)}</tr></thead>
          <tbody>{face?face.detailParam.map((item,i)=><tr key={i}><td>{item.spmcJc||item.spmc}</td><td>{item.dw}</td><td>{item.sl}</td><td>{item.dj}</td><td>{item.je}</td><td>{Number(item.slv)*100}%</td><td>{item.se}</td></tr>):
            <tr><td>{info.project}</td><td colSpan={6}>待核对票面</td></tr>}</tbody></table></div>
        <div className="ci-totals"><span>不含税金额　{face?'¥'+face.hjje:'—'}</span><span>税额　{face?'¥'+face.hjse:'—'}</span><b>价税合计　¥{(info.amountCents/100).toFixed(2)}</b></div>
        <label className="ci-note" htmlFor="ci-note">发票备注
          <textarea id="ci-note" maxLength={200} rows={2} value={buyer.note} onChange={e=>edit('note',e.target.value)}/>
          <small>{info.billedPeriod?'实收账期 '+info.billedPeriod+'，按年缴优惠预填全年。非年缴请修改备注。':'可修改或清空，最多 200 字'}</small>
        </label>
      </section>
      <fieldset><legend><Icon name="export" size={17}/>发票推送</legend><div className="ci-grid">{input('phone','手机',11)}{input('email','邮箱',85)}</div>
        <label className="ci-push"><input type="checkbox" checked={pushPhone} disabled={!buyer.phone.trim()||!!validate(buyer).phone}
          onChange={e=>{revision.current++;setDraft(null);setPushPhone(e.target.checked)}}/>已核对手机号，请百旺短信推送发票</label>
        <small>不勾选不会提交手机号。短信服务及送达情况以百旺为准。</small></fieldset></>:!message&&<p>正在读取收费记录…</p>}
      <p role="status">{message}</p>{message&&loginPanel}</main><footer><button className="btn" onClick={onClose}>取消</button>{message&&<button className="btn" onClick={()=>setRetry(v=>v+1)}>重新读取</button>}
       <button className="btn p" disabled={!info||busy||(!draft&&!Object.keys(validate(buyer)).length)} onClick={()=>void run(true)}>确认开票</button></footer></>:
    <><main>
      <p role="status">{message}</p>
      <ReceiptSteps steps={[...steps,...invoiceSteps]}/>
      {busy&&<p>可关闭弹窗，稍后到「办理记录」核对原单，请勿重复提交。</p>}
      {prompt&&<section className="ci-overview"><strong>{prompt.buyer} · ¥{(prompt.amountCents/100).toFixed(2)}</strong>
        {prompt.lines?.map((line,i)=><p key={i}>{line.name}　¥{line.amount}　税率 {Number((+line.rate*100).toFixed(4))}%</p>)}</section>}
      {issued&&<p>发票号码　<b>{issued}</b></p>}
      {!busy&&!rejected&&!prompt&&loginPanel}
    </main><footer>
      {prompt&&!busy&&<button className="btn p" onClick={()=>void run(false,prompt)}>{prompt.challenge===-5?'不推送，继续开票':prompt.challenge===-4?'确认税率，继续开票':'确认超额，继续开票'}</button>}
      {!prompt&&!busy&&<button className="btn p"  onClick={()=>void run(false)}>{rejected?'仅回查原单':'继续办理原单'}</button>}
      {busy&&<button className="btn" onClick={onContinue||onClose}>关闭，继续办理其他业务</button>}
      <button className="btn" disabled={busy} onClick={onClose}>{prompt?'暂不提交':'关闭'}</button>
    </footer></>}
  </dialog>;
}
