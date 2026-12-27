import {useEffect,useRef,type ReactNode} from 'react';
import Icon from '@/components/Icon';
import {formatBeijingDateTime} from '@pms/shared-types';
import './receipt-progress.css';

export type Step={label:string;state:'waiting'|'done'|'attention';at?:string|null;note?:string};
export type PaymentProof={id:number;externalSyncStatus:string;status?:string;execution?:{finishedAt?:string|null;lastError?:string|null};parking?:Array<{plate:string;endDate?:string;state:string;receivedAt?:string;error?:string}>};

export function paymentSteps(row:PaymentProof):Step[]{
 const ok=row.status==='paid'&&row.externalSyncStatus==='synced';
 const pending=['mis_queued','mis_running','mis_checking'].includes(row.externalSyncStatus);
 return [{label:ok?'一通销账成功':pending?'等待一通销账回执':'一通销账待核对',
  state:ok?'done':pending?'waiting':'attention',at:row.execution?.finishedAt,note:row.execution?.lastError||undefined},
  ...(row.parking||[]).map((p):Step=>({
   label:p.state==='synced'?'停车系统续期成功':p.state==='paid'?'等待停车系统续期回执':'停车系统续期待核对',
   state:p.state==='synced'?'done':p.state==='paid'?'waiting':'attention',at:p.receivedAt,note:[p.plate,p.endDate&&'目标日期 '+p.endDate,p.error].filter(Boolean).join(' · ')
  }))];
}

export function ReceiptSteps({steps}:{steps:Step[]}){
 if(!steps.length)return null;
 return <ul className="receipt-steps" aria-live="polite">{steps.map((step,i)=><li key={i} className={step.state}>
  <span aria-hidden="true">{step.state==='waiting'?<i/>:<Icon name={step.state==='done'?'check':'alert'} size={17}/>}</span>
  <div><b>{step.label}</b>{step.note&&<small>{step.note}</small>}</div>
  {step.at&&<time dateTime={step.at}>{formatBeijingDateTime(step.at,'MM-DD HH:mm:ss')}</time>}
 </li>)}</ul>;
}

export function ReceiptDialog({title,summary,steps,onClose,children}:{children?:ReactNode;title:string;summary:ReactNode;steps:Step[];onClose:()=>void}){
 const ref=useRef<HTMLDialogElement>(null);
 useEffect(()=>{const el=ref.current;el?.showModal();return()=>el?.close()},[]);
 return <dialog className="payment-proof" ref={ref} aria-label="办理回执" onCancel={e=>{e.preventDefault();onClose()}}>
  <header><h2>{title}</h2><div>{summary}</div></header>
  <main><ReceiptSteps steps={steps}/>{children}<p>关闭后不影响后台处理。请到「办理记录」展开本单，查看各项回执和时间。</p></main>
  <footer><button type="button" className="btn p" onClick={onClose}>关闭，继续办理其他业务</button></footer>
 </dialog>;
}
