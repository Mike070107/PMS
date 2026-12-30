import {annualReview} from './bill-period-review';
import type {PaymentProof} from './ReceiptProgress';
import Icon from '@/components/Icon';
import ReceivedAmount from './ReceivedAmount';
import {useHmpay,useHmpayChoice} from './useHmpay';
import {useEffect,useRef,useState} from 'react';import {request} from '@pms/api-client';import {useSession} from '@/lib/auth';import {can} from '@/lib/perm';import {money,payLabel} from '@/lib/format';import PayMethods from '@/components/PayMethods';import FeeIcon from '@/components/FeeIcon';import MisPostingStatus from './MisPostingStatus';
interface Props{houseId:number;label:string;bills:Array<{id:string;amountCents:number;feeName:string;period:string}>;loading?:boolean;onInvoice?:(id:number)=>void;onSaved:(posting?:Posting)=>void;onSynced?:()=>void;onProgress?:(row:PaymentProof)=>void}
interface Readiness{enabled:boolean;methods:string[];reason:string}
interface Command{renewalKey?:string;renewalEndDate?:string;houseId:number;billIds:string[];amountCents:number;paymentMethod:string;confirmed:true;idempotencyKey:string}
interface Posting{status?:string;id:number;txnNo:string;amountCents:number;externalSyncStatus:string;receiptNo?:string;paymentMethod?:string}
interface ParkingMatch {original:number;requestId:string;txnNo:string;plate:string;method:string;paidDate:string;periods:string[];pending:boolean}
interface CheckResult {renewal?:{key:string;plate:string;endDate:string};parkingNotice?:string;parking?:ParkingMatch;ok:boolean;collectorName:string;collectorPrefilled:boolean;collectorChanged:boolean}
const verify=({houseId,billIds,amountCents,paymentMethod}:Pick<Command,'houseId'|'billIds'|'amountCents'|'paymentMethod'>)=>
 request<CheckResult>({method:'POST',url:'/fees/mis/postings/preflight',data:{houseId,billIds,amountCents,paymentMethod},timeout:25000});
function rejection(err:unknown){
 const e=err as {httpStatus?:number;message?:string};
 return [400,403,409,503].includes(e?.httpStatus??0)&&e.message?e.message:'';
}
export default function MisCollectionPanel(props:Props){
 const session=useSession(),actor=JSON.stringify([session.actingTenant?.id,session.user?.id,props.houseId]),context=JSON.stringify([actor,session.generation,session.access?.scopeAll,session.access?.communityIds]),storageKey='pms.mis.pending:'+actor;
 const [ready,setReady]=useState<{context:string;data:Readiness}|null>(null),[error,setError]=useState(''),[retry,setRetry]=useState(0),[chosenPay,setPay]=useState(''),[confirmedStamp,setConfirmedStamp]=useState(''),[busy,setBusy]=useState(false),[posting,setPosting]=useState<{actor:string;data:Posting}|null>(null);
 const [pending,setPending]=useState<{actor:string;command:Command}|null>(()=>{try{const raw=sessionStorage.getItem(storageKey);if(!raw)return null;const command=JSON.parse(raw);if(command.houseId!==props.houseId||!Array.isArray(command.billIds)||!command.billIds.every((s:unknown)=>typeof s==='string'&&/^[1-9]\d{0,17}$/.test(s))||typeof command.idempotencyKey!=='string'||!/^[a-f0-9-]{36}$/.test(command.idempotencyKey)||!Number.isSafeInteger(command.amountCents))throw Error('invalid');return{actor,command}}catch{return{actor,command:null as unknown as Command}}});
 const [refusal,setRefusal]=useState<{key:string;reason:string}|null>(null);
 const [check,setCheck]=useState<{key:string;result?:CheckResult;failure?:string}|null>(null);
 const [revision,recheck]=useState(0),[settledElsewhere,setSettledElsewhere]=useState(false);
 const [resumeContext,setResumeContext]=useState('');
 const running=useRef(false),generation=useRef({context,n:0});if(generation.current.context!==context)generation.current={context,n:generation.current.n+1};
 const currentPending=pending?.actor===actor?pending:null,record=posting?.actor===actor?posting.data:null,readiness=ready?.context===context?ready.data:null;
 const total=props.bills.reduce((s,b)=>s+b.amountCents,0),validBills=props.bills.length>0&&props.bills.length<=120&&new Set(props.bills.map(b=>b.id)).size===props.bills.length&&props.bills.every(b=>/^[1-9]\d{0,17}$/.test(b.id)&&Number.isSafeInteger(b.amountCents)&&b.amountCents>=0)&&Number.isSafeInteger(total)&&total<=2147483647;
 const hmChoice=useHmpayChoice(JSON.stringify([context,session.actingOffice?.id,props.bills.map(b=>[b.id,b.amountCents])]));
 const pay=hmChoice.method&&readiness?.methods.includes(hmChoice.method)?hmChoice.method:chosenPay;
 const stamp=JSON.stringify([context,props.bills.map(b=>[b.id,b.amountCents]),pay]),cashPayment=pay==='cash',confirmed=!cashPayment||confirmedStamp===stamp,canEdit=can('fees','edit'),enabled=!!readiness?.enabled&&canEdit&&!props.loading&&validBills&&readiness.methods.includes(pay);
 useEffect(()=>{let alive=true;const n=++generation.current.n;request<Readiness>({url:'/fees/mis/postings/readiness'}).then(r=>{if(alive&&generation.current.context===context&&generation.current.n===n){setReady({context,data:r});setPay(v=>r.methods.includes(v)?v:r.methods.includes('cash')?'cash':r.methods[0]||'')}}).catch(()=>{if(alive&&generation.current.context===context)setError('MIS收款条件读取失败，请重试')});return()=>{alive=false;generation.current.n++}},[context,retry]);
 const canCheck=enabled&&!currentPending&&!record;
 const key=JSON.stringify([stamp,revision]);
 const blocked=refusal?.key===key?refusal.reason:undefined;
 const verified=canCheck&&!blocked&&check?.key===key?check.result:undefined;
 const [choice,setChoice]=useState<{key:string;date:string}|null>(null);
 const renewal=verified?.renewal;
 const custom=!!choice&&!!renewal&&choice.key===renewal.key;
 const dateValid=!custom||!!(choice?.date&&/^20\d{2}-\d{2}-\d{2}$/.test(choice.date)&&Number.isFinite(Date.parse(choice.date))&&new Date(choice.date).toISOString().slice(0,10)===choice.date);
 useEffect(()=>{if(verified&&choice&&choice.key!==verified.renewal?.key){setChoice(null);setConfirmedStamp('')}},[verified,choice]);
 const failure=canCheck?(blocked||(check?.key===key?check.failure:undefined)):undefined;
 useEffect(()=>{
  if(!canCheck||blocked){setCheck(null);return}
  setRefusal(null);
  let alive=true;
  const timer=setTimeout(async()=>{
   try {
    const result=await verify({houseId:props.houseId,billIds:props.bills.map(b=>b.id),amountCents:total,paymentMethod:pay});
    if(!result?.ok||!result.collectorName)throw Error('invalid preflight');
    if(alive)setCheck({key,result});
   }catch(err){
    if(alive)setCheck({key,failure:rejection(err)||'一通 MIS 核验未完成，请检查网络后重新核验，暂勿收款'});
   }
  },cashPayment ? 180 : 0);
  return()=>{alive=false;clearTimeout(timer)};
 },[key,canCheck,blocked,cashPayment]);
 // 只重读核验，不重放收款。离开页面后返回时不再沿用旧结果。
 useEffect(()=>{
  if(!verified||busy||record||currentPending||verified.parking?.pending)return;
  const invalidate=()=>{if(!running.current)recheck(v=>v+1)};
  const timer=setTimeout(invalidate,45000);
  if(typeof document!=='undefined')document.addEventListener('visibilitychange',invalidate);
  return()=>{
   clearTimeout(timer);
   if(typeof document!=='undefined')document.removeEventListener('visibilitychange',invalidate);
  };
 },[verified,busy,record,currentPending]);
 const [completed,setCompleted]=useState<{actor:string;data:Posting}|null>(null);
 const receipt=completed?.actor===actor&&!props.bills.length?completed.data:null;
 const refreshed=useRef<number|null>(null);
 const update=(row:PaymentProof)=>{
  props.onProgress?.(row);
  if(row.status==='paid'&&row.externalSyncStatus==='synced'&&refreshed.current!==row.id){
   refreshed.current=row.id;
   props.onSynced?.();
  }
 };
 const finish=(row:Posting)=>{
  if(!record||record.id!==row.id||!props.onSynced)return;
  try{
   const raw=sessionStorage.getItem(storageKey);
   if(raw&&JSON.parse(raw).idempotencyKey===currentPending?.command?.idempotencyKey)sessionStorage.removeItem(storageKey);
  }catch{setError('收款已完成，本机原单标识未能清理，请核对办理记录，勿重复收款。')}
  setCompleted({actor,data:row});
  setPosting(null);setPending(null);setConfirmedStamp('');setResumeContext('');
  if(refreshed.current!==row.id)update(row);
 };
 const accept=(data:Posting)=>{if(!Number.isSafeInteger(data.id)||data.id<1)throw Error('invalid result');if(data.status==='paid'){
   try{sessionStorage.removeItem(storageKey);setPending(null)}catch{/* 保留原单核对入口 */}
  }
  setCompleted(null);setPosting({actor,data});setError('');props.onSaved(data)};
 const hmpay=useHmpay(JSON.stringify([context,session.actingOffice?.id]),canEdit&&!currentPending&&!record&&!receipt&&!verified?.parking&&!busy,{houseId:props.houseId,noBills:!props.bills.length,due:validBills&&!props.loading?total:0,suggest:hmChoice.suggest});
 const review=annualReview(props.bills);
 const confirmYears=(action:string)=>!review||window.confirm(
   '跨年度'+action+'，请再次核对'+props.label+'账期\n'+review+'\n合计 ¥'+(total/100).toFixed(2)+'。确认继续'+action+'吗？');
 const submit=async()=>{if(!dateValid||running.current||verified?.parking||!verified||!confirmed||currentPending||!confirmYears('收款'))return;running.current=true;setBusy(true);setError('');const n=generation.current.n;let saved=false;
  try{const command:Command={...(renewal?{renewalKey:renewal.key}:{}),...(custom?{renewalEndDate:choice!.date}:{}),houseId:props.houseId,billIds:props.bills.map(b=>b.id),amountCents:total,paymentMethod:pay,confirmed:true,idempotencyKey:crypto.randomUUID()};sessionStorage.setItem(storageKey,JSON.stringify(command));saved=true;setPending({actor,command});const data=await request<Posting>({method:'POST',url:'/fees/mis/postings',data:command,timeout:25000});if(generation.current.context===context&&generation.current.n===n)accept(data)}
  catch(err){
   if(generation.current.context!==context||generation.current.n!==n)return;
   const reason=rejection(err);
   if(saved&&reason&&(/未登记|未保存|已在一通 MIS 销账|已退款|已变更或不属于|请按同一停车续费申请|车牌绑定已变化/.test(reason))){
    sessionStorage.removeItem(storageKey);setPending(null);setRefusal({key,reason});
    setError('');setConfirmedStamp('');
   }else setError(saved?reason||'本次登记结果未确认，请核对原办理单，不要重新收款':'浏览器未能保存原单标识，尚未提交，请恢复存储后重试');
  }
  finally{running.current=false;if(generation.current.context===context&&generation.current.n===n)setBusy(false)}
 };
 const recover=async(resume=false)=>{
  const command=currentPending?.command;
  if(running.current||!command||resume&&(!canEdit||!readiness?.enabled||resumeContext!==context))return;
  running.current=true;setBusy(true);setResumeContext('');setSettledElsewhere(false);
  const n=generation.current.n,active=()=>generation.current.context===context&&generation.current.n===n;
  let checking=false;
  try{
   const r=await request<{found:boolean;posting?:Posting}>({url:'/fees/mis/postings/lookup',query:{key:command.idempotencyKey}});
   if(!active())return;
   if(r.found&&r.posting){accept(r.posting);return}
   if(r.found!==false||!canEdit||!readiness?.enabled)throw Error('unconfirmed lookup');
   checking=true;
   const result=await verify(command);
   if(!active())return;
   if(!result?.ok||result.parking||result.renewal?.key!==command.renewalKey)throw Error('preflight failed');
   checking=false;
   if(!resume){
    setResumeContext(context);
    setError('未查到原办理单，MIS 仍未销账。请核对实际到账，不要再收钱。继续保存将使用当前登录账号对应的收款人 '+result.collectorName);
    return;
   }
   const data=await request<Posting>({method:'POST',url:'/fees/mis/postings',data:command,timeout:25000});
   if(active())accept(data);
  }catch(err){
   if(!active())return;
   const reason=rejection(err);
   setSettledElsewhere(checking&&reason.includes('已在一通 MIS 销账'));
   setError(reason||'原办理单核对或保存未完成，请重试，不要重新收款');
  }finally{running.current=false;if(active())setBusy(false)}
 };
 const [done,setDone]=useState<{key:string;receipt:string;context:string}|null>(null);
 if(done&&done.context===context&&done.key!==key&&!props.bills.length&&!record&&!currentPending)return <section className="card cart2 mis-collection-panel" role="status">
   <h3>一通 MIS 已销账并回读</h3><p>原凭证 {done.receipt} · 未新增收款或续期</p>
   <button type="button" className="btn" onClick={()=>setDone(null)}>完成</button>
 </section>;
 const match=verified?.parking;
 if(match){
  const settle=async()=>{
   if(running.current||!canEdit||done?.key===key||!confirmYears('补销账'))return;
   const n=generation.current.n;
   running.current=true;setBusy(true);setError('');
   try{
    const result=await request<{synced:boolean;receiptNo:string;original:number}>({url:'/fees/mis/postings/settle-parking',method:'POST',timeout:60000,
      data:{houseId:props.houseId,billIds:props.bills.map(b=>b.id),amountCents:total,original:match.original,requestId:match.requestId,confirmed:true}});
    if(!result.synced||result.original!==match.original||!result.receiptNo)throw Error('missing receipt');
    if(generation.current.n===n&&generation.current.context===context){
     setDone({key,context,receipt:result.receiptNo});props.onSynced?.();
    }
   }catch(e){if(generation.current.n===n)setError(rejection(e)||'补销账结果未确认，请刷新核对原凭证，勿再次收款或续期。')}
   finally{running.current=false;setBusy(false)}
  };
  return <div className="card cart2 mis-collection-panel">
    <div className="cartHd"><Icon name="receipt"/><b>已收款 · 核对一通 MIS</b></div>
    <div className="cartBody" style={{overflowWrap:'anywhere'}}>
      <strong>{match.plate} · {payLabel(match.method)}已收 {money(total/100)}</strong>
      <p>原收款单 {match.txnNo} · 应收申请 #{match.requestId}</p>
      <p>{match.paidDate} 已收款，停车已续期。仅核销下列 {match.periods.length} 笔账单，不再收款、不再续期。</p>
      <p>{match.periods.join('、')}</p>
      {error&&<p role="alert">{error}</p>}
      {done?.key===key?<p role="status">一通 MIS 已销账并回读 · {done.receipt}</p>:<>
        <button type="button" className="btn p" disabled={busy||!canEdit} onClick={()=>void settle()}>
          {busy?'正在核对原凭证…':match.pending||error?'核对原凭证并确认补销账':'确认补销账'}</button>
        <button type="button" className="btn" disabled={busy} onClick={()=>{setError('');recheck(v=>v+1)}}>刷新核对</button>
      </>}
    </div>
  </div>;
 }
 return <div className="cart2 cashier-stack"><div className="card cart2 mis-collection-panel"><div className="cartHd"><Icon name="wallet" size={21}/><b>{receipt?props.label+'收款完成':record?'收款回执 · '+props.label:'本次收款 · '+props.label}</b>
   {!receipt&&!record&&!currentPending&&<span className="cnt">{props.bills.length} 笔</span>}</div><div className="cartBody">
  <p className="counter-clerk"><Icon name="users" size={16}/><span>收款员</span><b>{session.user?.name||'本人'}</b></p>
  {!receipt&&!record&&!currentPending&&(!failure||cashPayment)&&<div aria-live="polite" className={'counter-readiness'+(verified?' ready':'')}>
   <Icon name={verified?'ok-fill':failure||readiness&&!readiness.enabled?'alert':'clock'} size={15}/>
   <span role={failure?'alert':undefined}>{verified?
    (verified.collectorPrefilled?(verified.collectorChanged?'一通 MIS 已预填其他收款人。':'一通 MIS 已预填收款人，保留一致的工号。'):'账单、收款方式及封账核验通过。')+
    '将使用当前登录账号对应的一通 MIS 收款人「'+verified.collectorName+'」。':
    failure|| (canCheck?'正在核验账单、收款人、收款方式及封账，请暂勿收款…':readiness?.reason||'正在核对当前员工的MIS收款映射…')}</span>
  </div>}
  {failure&&cashPayment&&<button className="btn" disabled={busy} onClick={()=>{setError('');recheck(v=>v+1)}}>重新核验</button>}
  {!canEdit?<p>当前账号只有查看权限，不可登记收款。</p>:null}{error&&error!==failure?<div role="alert" className="note">{error}</div>:null}
  {receipt?<section role="status">
    <h3>已实收 {money(receipt.amountCents/100)}</h3>
    <p>收据号 {receipt.receiptNo||receipt.txnNo}</p>
    <p className="tag ok">核销成功，已回读</p>
    {canEdit&&receipt.amountCents>0&&props.onInvoice&&<button type="button" className="btn" onClick={()=>props.onInvoice?.(receipt.id)}>办理本单发票</button>}
    <p>{props.loading?'请查看左侧应收账单的刷新状态。':'如需继续办理，请选择其他待缴账单。'}</p>
  </section>:record?<><MisPostingStatus id={record.id} onProgress={update} onSynced={finish}/><button className="btn" onClick={()=>{try{sessionStorage.removeItem(storageKey);setPending(null);setPosting(null);setConfirmedStamp('');props.onSaved()}catch{setError('原单本地标识未能清理，请保留原单核对')}}}>办理其他账单（本笔已登记）</button></>:currentPending?<div>{settledElsewhere?<button className="btn" disabled={busy} onClick={()=>{sessionStorage.removeItem(storageKey);setPending(null);setSettledElsewhere(false);setError('');props.onSaved()}}>关闭本机待核对提示并刷新应收</button>:<p>原收款请求已保留，请先核对原办理单，不要重复收款。</p>}<button className="btn" disabled={busy||!currentPending.command} onClick={()=>void recover()}>核对原办理单</button>{!currentPending.command?<p>本机原单标识损坏，请到办理记录核查，不能新建收款。</p>:null}</div>:<>
   {props.bills.length?<div className="mis-collection-bills" role="region" aria-label="本次选中账单" tabIndex={0}>{props.bills.map(b=><div className="cartItem" key={b.id}><FeeIcon name={b.feeName} size={26}/><div className="cx"><b>{b.feeName}</b><small>{b.period?.replace(/^(\d{4})(\d{2})$/,'$1年$2月')}</small></div><span className="money">{money(b.amountCents/100)}</span></div>)}</div>:<div className="counter-no-bills"><Icon name="clipboard" size={22}/>{props.loading?'正在读取账单…':'尚未选择账单'}</div>}
   {review&&<p role="status" style={{color:'var(--dang)'}}>跨年度收款，提交前请核对账期。{review}</p>}
   <div className="cartTot"><span>本次应收</span><b>{money(total/100)}</b></div>
   {verified?.parkingNotice&&<p className="note" role="status">{verified.parkingNotice}</p>}
   {renewal&&<div style={{display:'grid',gap:8,padding:'10px 0',minWidth:0}}>
     <strong>{renewal.plate} · 账单到期日 {renewal.endDate}</strong>
     <label style={{display:'flex',alignItems:'center',gap:8,minHeight:40}}>
       <input type="checkbox" disabled={busy} checked={custom} onChange={e=>setChoice(e.target.checked?{key:renewal.key,date:''}:null)}/>
       自定义车牌续期日期
     </label>
     {custom&&<><label>车牌实际到期日
       <input className="in" type="date" min="2000-01-01" max="2099-12-31" style={{width:'100%',minWidth:0}} disabled={busy}
        value={choice!.date} aria-invalid={!dateValid} aria-describedby="renewal-date-hint" required
        onChange={e=>setChoice({key:renewal.key,date:e.target.value})}/>
     </label><small id="renewal-date-hint" style={{color:dateValid?undefined:'var(--dang)'}}>
       {dateValid?'仅调整停车有效期，按账单收款，无需审批。':'请选择有效的车牌实际到期日。'}
     </small></>}
     {dateValid&&<small>一通 MIS 销账核实后续至 {custom?choice!.date:renewal.endDate}</small>}
   </div>}
   {readiness?.enabled&&canEdit?<div className="payPick"><div className="counter-pay-title">收款方式</div><PayMethods value={pay} options={readiness.methods.map(value=>({value,label:payLabel(value)}))} onChange={v=>{
     if (busy) return;
     hmChoice.keepManual();
     if (v === pay && failure) { setError(''); recheck(n=>n+1); }
     if (v !== pay) { setConfirmedStamp(''); setPay(v); }
   }}/></div>:null}
   {verified&&cashPayment?<ReceivedAmount key={stamp} onEdit={hmChoice.keepManual} due={total} onValid={ok=>setConfirmedStamp(ok?stamp:'')}/>:null}
   {failure && !cashPayment && <div role="alert" className="note">
     {payLabel(pay)}核验未通过。{failure}
     <button className="btn" disabled={busy} onClick={()=>{setError('');recheck(n=>n+1)}}>重新核验</button>
   </div>}
   <button className="btn p lg" style={{width:'100%',minHeight:64,fontSize:23,justifyContent:'center'}} disabled={!verified||!dateValid||!confirmed||busy} onClick={()=>void submit()}><Icon name="check" size={19}/>{busy?'保存本次收款…':!cashPayment && canCheck && !verified && !failure ? `正在核验${payLabel(pay)}…` :`${cashPayment?'确认实收':'确认收款'} · ${money(total/100)}`}</button>
   {!readiness?<button className="btn" onClick={()=>setRetry(n=>n+1)}>重新核对收款条件</button>:null}
   {props.bills.length&&!validBills?<p>账单含负数、重复或无法确认的金额/标识，请先在MIS核对，不会猜金额或登记收款。</p>:null}
  </>}
  {currentPending&&!record&&resumeContext===context&&canEdit&&readiness?.enabled?<button className="btn" disabled={busy} onClick={()=>void recover(true)}>继续保存原收款（不再收钱）</button>:null}
  <details className="counter-policy"><summary><Icon name="book" size={16}/>缴费规则</summary><p>按原账单整月缴纳。预缴请先生成应收，再核对账单收款。</p></details>
 </div></div>{hmpay}</div>;
}
