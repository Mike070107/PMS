import {request} from '@pms/api-client';
import {can} from '@/lib/perm';
import {useEffect,useRef,useState,type ReactNode} from 'react';
import Icon from '@/components/Icon';
import {formatBeijingDateTime} from '@pms/shared-types';
import './receipt-progress.css';

type Stage='mis'|'renewal'|'download';
type Retry={stage:Stage;token:string;requestId:string;txnId:number};
export type Step={label:string;state:'waiting'|'done'|'attention'|'idle';at?:string|null;note?:string;retry?:Retry};
export type ParkingProof={externalRenewal?:{actual:string;checkedAt:string;deviceConfirmed:boolean};overlapTxnId?:number;receiptReuse?:{operationId:number;downloadId:number};plate:string;endDate?:string;state:string;receivedAt?:string;error?:string;
 requestId?:string;retryToken?:string;failureStage?:Stage;renewedAt?:string;downloadId?:string};
export type PaymentProof={id:number;externalSyncStatus:string;status?:string;createdAt?:string;execution?:{finishedAt?:string|null;lastError?:string|null};parking?:ParkingProof[]};

export function paymentSteps(row:PaymentProof):Step[]{
 const paid=row.status==='paid',ok=paid&&row.externalSyncStatus==='synced';
 const pending=['mis_queued','mis_running','mis_checking'].includes(row.externalSyncStatus);
 const steps:Step[]=[];
 steps.push({label:paid?'PMS 收款已完成':row.status==='refunded'?'PMS 已退款':'收款待核对',state:paid?'done':'attention',at:row.createdAt});
 const mis:Step={label:ok?'一通销账已完成':pending?'等待一通销账回执':'一通销账待核对',
  state:ok?'done':pending?'waiting':'attention',at:row.execution?.finishedAt,note:row.execution?.lastError||undefined};
 steps.push(mis);
 for(const p of row.parking||[]){
   const failed=p.state==='payment_review',done=p.state==='synced';
   if(done && p.externalRenewal){
     const {actual,checkedAt,deviceConfirmed}=p.externalRenewal;
     steps.push({label:'停车系统续期已完成',state:'done',at:checkedAt,
       note:'停车系统日期已在其他地方更新。回查有效期至 '+actual+'，未重复续期。'});
     steps.push(deviceConfirmed?{label:'设备下发已确认',state:'done',at:checkedAt,note:'现场回查已确认，未重复下发。'}:
       {label:'本单未重复下发设备',state:'idle',note:'未取得逐机确认，已按停车系统有效期办结。'});
     continue;
   }
   const renewed=!!(done||p.renewedAt||p.downloadId);
   const stage=failed?p.failureStage:undefined;
   if(stage==='renewal' && (p.overlapTxnId || /现场到期日.*未重复续期|现场已到期至|现场有效期已/.test(p.error||''))){
     steps.push({label:p.overlapTxnId?'收款记录待核对':'现场有效期已覆盖目标日期',state:'attention',at:p.receivedAt,
       note:p.overlapTxnId?`本单 #${row.id} 与停车收款 #${p.overlapTxnId} 的账期重叠。请在办理记录核对两笔支付流水，勿重复收款或续期。`:
         '现场到期日已达到或超过目标，缺少本单完整回执。请核对停车系统的续期记录和设备下发结果，勿重复续期。'});
     continue;
   }
   const retry=ok&&stage&&p.retryToken&&p.requestId?{stage,token:p.retryToken,requestId:p.requestId,txnId:row.id}:undefined;
   if(stage==='mis'){
     mis.label='一通 MIS 原凭证待核对';mis.state='attention';mis.note=p.error;mis.retry=retry;
   }
   const waiting=ok&&!failed&&p.state==='paid';
   const renewalError=failed&&!renewed&&stage!=='mis';
   steps.push({label:renewed?'停车系统续期已完成':renewalError?'停车续期失败或未确认':waiting?'等待停车系统续期回执':'停车续期未执行',
     state:renewed?'done':renewalError?'attention':waiting?'waiting':'idle',at:p.renewedAt||(renewalError?p.receivedAt:null),
     note:[p.plate,p.endDate&&'目标日期 '+p.endDate,renewalError&&p.error].filter(Boolean).join(' · '),retry:stage==='renewal'?retry:undefined});
   steps.push({label:done?'设备下发已完成':stage==='download'?'设备下发失败或未确认':waiting&&renewed?'等待设备下发回执':'设备尚未下发',
     state:done?'done':stage==='download'?'attention':waiting&&renewed?'waiting':'idle',at:done||stage==='download'?p.receivedAt:null,
     note:[p.receiptReuse&&'已核对原续期任务 #'+p.receiptReuse.operationId+'，未重复办理',p.downloadId&&'设备任务 #'+p.downloadId,stage==='download'&&p.error].filter(Boolean).join(' · '),retry:stage==='download'?retry:undefined});
 }
 return steps;
}

function RetryStage({action,onRefresh}:{action:Retry;onRefresh?:(id:number)=>void}){
 const [state,setState]=useState(''),lock=useRef(false);
 if(!can('fees','edit'))return null;
 async function run(){
   if(lock.current)return;
   lock.current=true;setState('正在核对原单…');
   try{
     await request({url:'/fees/mis/parking/requests/'+action.requestId+'/retry',method:'POST',
       data:{stage:action.stage,token:action.token},timeout:25000});
     setState('已提交，请查看原单进度');
   }catch(e){setState((e instanceof Error?e.message:'结果未确认')+'，请刷新原单，勿重复收款。')}
   onRefresh?.(action.txnId);
 }
 return <div style={{marginTop:6}}>
   <button type="button" className="btn sm" style={{minHeight:40}} disabled={!!state} onClick={()=>void run()}>
     {{renewal:'仅重试停车续期',download:'仅重试设备下发',mis:'仅回查 MIS 原凭证'}[action.stage]}
   </button>
   <small role="status">{state|| (action.stage==='download'?'不重复收款、销账或续期。':'不重复收款或销账。')}</small>
   {state&&<a href={'/records?parkingRequest='+action.requestId}>查看原单</a>}
 </div>;
}

export function ReceiptSteps({steps,onRefresh}:{steps:Step[];onRefresh?:(id:number)=>void}){
 if(!steps.length)return null;
 const dates=steps.map(step=>step.at?formatBeijingDateTime(step.at,'YYYY-MM-DD'):null);
 return <ul className="receipt-steps" aria-live="polite">{steps.map((step,i)=><li key={i} className={step.state}>
  <span aria-hidden="true">{step.state==='idle'?'–':step.state==='waiting'?<i/>:<Icon name={step.state==='done'?'check':'alert'} size={17}/>}</span>
  {step.at&&<time dateTime={step.at} title={formatBeijingDateTime(step.at,'YYYY-MM-DD HH:mm:ss')}>{dates[i]!==dates.slice(0,i).filter(Boolean).at(-1)?formatBeijingDateTime(step.at,'YYYY-MM-DD HH:mm:ss'):formatBeijingDateTime(step.at,'HH:mm:ss')}</time>}
  <div><b>{step.label}</b>{step.note&&<small>{step.note}</small>}{step.retry&&<RetryStage key={step.retry.requestId+step.retry.token} action={step.retry} onRefresh={onRefresh}/>}</div>

 </li>)}</ul>;
}

export function ReceiptDialog({title,summary,steps,onClose,children,onProgress}:{onProgress?:(row:PaymentProof)=>void;children?:ReactNode;title:string;summary:ReactNode;steps:Step[];onClose:()=>void}){
 const ref=useRef<HTMLDialogElement>(null);
 const [watch,setWatch]=useState<{id:number}|null>(null);
 const update=useRef(onProgress);update.current=onProgress;
 useEffect(()=>{
   if(!watch||!update.current)return;
   let alive=true,timer:ReturnType<typeof setTimeout>|undefined,attempts=0;
   const read=async()=>{
     try{
       const row=await request<PaymentProof>({url:'/fees/mis/postings/'+watch.id,timeout:15000});
       if(!alive||row.id!==watch.id)return;
       update.current?.(row);
       if(!row.parking?.some(p=>p.state==='paid'))return;
     }catch{/* 只读查询失败不重发重试请求 */}
     if(alive&&++attempts<40)timer=setTimeout(read,5000);
   };
   void read();return()=>{alive=false;clearTimeout(timer)};
 },[watch]);
 useEffect(()=>{const el=ref.current;el?.showModal();return()=>el?.close()},[]);
 return <dialog className="payment-proof" ref={ref} aria-label="办理回执" onCancel={e=>{e.preventDefault();onClose()}}>
  <header><h2>{title}</h2><div>{summary}</div></header>
  <main><ReceiptSteps steps={steps} onRefresh={id=>setWatch({id})}/>{children}<p>关闭后不影响后台处理。请到「办理记录」展开本单，查看各项回执和时间。</p></main>
  <footer><button type="button" className="btn p" onClick={onClose}>关闭，继续办理其他业务</button></footer>
 </dialog>;
}
