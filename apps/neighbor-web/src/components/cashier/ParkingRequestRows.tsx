import { useEffect,useState } from 'react';
import { request } from '@pms/api-client';
import { useLocation } from 'react-router-dom';

interface Row {space_no:string;garage_code:string;amount_cents:string;posting_id?:number;operation_id?:number;id:string;plate:string;fee_code:string;state:string;first_month:string;last_month:string;pricing:{kind:string;paidMonths?:number};decision_note?:string;last_error?:string}
const states:Record<string,string>={review:'待审批',queued:'正在生成应收',ready:'待收款',rejected:'已驳回并撤销',generation_failed:'生成待核对',payment_review:'实收后待核对',paid:'已收款 · 核对续期中',synced:'对账一致'};
export default function ParkingRequestRows({pending}:{pending:boolean}){
  const search=useLocation().search;
  const id=new URLSearchParams(search).get('parkingRequest');
  const [rows,setRows]=useState<Row[]>([]),[error,setError]=useState(''),[busy,setBusy]=useState(''),[revision,setRevision]=useState(0);
  useEffect(()=>{
    let active=true;
    request<Row[]>({url:'/fees/mis/parking/requests',query:{...(id?{id}:{}),...(pending?{pending:'1'}:{})}})
      .then(value=>{if(active)setRows(value)}).catch(e=>{if(active)setError(e.message)});
    return ()=>{active=false};
  },[pending,id,revision]);
  async function decide(row:Row,approve:boolean){
    const note=approve?'':window.prompt('驳回原因（可选）','');
    if(note===null)return;
    setBusy(row.id);setError('');
    try{await request({method:'POST',url:'/fees/mis/parking/requests/'+row.id+'/decision',data:{approve,note}});setRevision(n=>n+1);}
    catch(e){setError(e instanceof Error?e.message:'审批未确认，请刷新原申请');}
    finally{setBusy('');}
  }
  if(!rows.length&&!error)return null;
  return <section className="card" style={{padding:16,marginBottom:12}}><b>{pending?'停车续费特批':'停车续费办理记录'}</b>{error&&<p role="alert">{error}</p>}
    {rows.map(r=><details key={r.id} open={String(r.id)===id||undefined}><summary>{r.plate} · {r.fee_code==='04'?'泊位费':'停车管理费'} · {states[r.state]||r.state}</summary>
      <p>{r.garage_code} 车库 · {r.space_no} 号车位 · 拟收 ¥{(Number(r.amount_cents)/100).toFixed(2)}</p>
      <p>{r.first_month} 至 {r.last_month}{r.pricing.kind==='approved'?' · 特批实收 '+r.pricing.paidMonths+' 个月':''}</p>
      {r.decision_note&&<p>{r.decision_note}</p>}{r.last_error&&<p role="alert">{r.last_error}</p>}
      {r.posting_id&&<p>PMS 收费记录 #{r.posting_id}{r.operation_id?' · 旧停车系统续期任务 #'+r.operation_id:''}</p>}
      {r.state==='ready'&&<a href={'/cashier?parkingRequest='+r.id}>前往收银台</a>}
      {['generation_failed','payment_review'].includes(r.state)&&<button className="btn sm" disabled={!!busy} onClick={async()=>{setBusy(r.id);try{await request({method:'POST',url:'/fees/mis/parking/requests/'+r.id+'/retry'});setRevision(n=>n+1);}catch(e){setError(e instanceof Error?e.message:'重试失败');}finally{setBusy('');}}}>核对原单并重试</button>}
      {pending&&r.state==='review'&&<div><button className="btn p" disabled={!!busy} onClick={()=>void decide(r,true)}>审批通过并生成应收</button> <button className="btn" disabled={!!busy} onClick={()=>void decide(r,false)}>驳回并撤销</button></div>}
    </details>)}</section>
}
