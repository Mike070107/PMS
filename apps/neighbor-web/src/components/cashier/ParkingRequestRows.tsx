import './parking-request-table.css';
import {paymentSteps,ReceiptSteps,type ParkingProof} from './ReceiptProgress';
import Icon from '@/components/Icon';
import {formatBeijingDateTime} from '@pms/shared-types';
import { Fragment,useEffect,useState } from 'react';
import { request } from '@pms/api-client';
import { can } from '@/lib/perm';
import { useLocation } from 'react-router-dom';

interface Row extends ParkingProof {applicantName?:string;cashierName?:string;paidAt?:string;misFinishedAt?:string;legacyReconciled?:boolean;paidStatus?:string;misStatus?:string;renewal?:{custom:boolean;endDate:string;billEndDate:string};parking_paid?:boolean;created_at?:string;updated_at?:string;space_no:string;garage_code:string;amount_cents:string;posting_id?:number;operation_id?:number;id:string;plate:string;fee_code:string;state:string;first_month:string;last_month:string;pricing:{kind:string;paidMonths?:number};decision_note?:string;last_error?:string}
const states:Record<string,string>={review:'待审批',queued:'正在生成应收',ready:'待收款',rejected:'已驳回并撤销',quote_changed:'账单已变更，需重新核对',generation_failed:'生成待核对',payment_review:'实收后待核对',paid:'已收款 · 核对续期中',synced:'对账一致'};
function summary(r:Row){
  if(r.externalRenewal)return ['续期已完成','停车系统日期已在其他地方更新'];
  if(r.legacyReconciled)return ['已核对旧账','原单已收款，一通账单均已缴清'];
  if(r.overlapTxnId)return ['收款待核对',`#${r.posting_id} 与 #${r.overlapTxnId} 账期重叠，核对支付流水`];
  if(r.failureStage==='renewal'&&/现场到期日.*未重复续期|现场已到期至|现场有效期已/.test(r.last_error||''))return ['有效期已覆盖','核对原单及设备回执，勿重复续期'];
  if(r.failureStage==='download')return ['设备待核对','续期已确认，核对下发回执'];
  if(r.failureStage==='renewal')return ['续期待核对','查看停车系统回执'];
  if(r.failureStage==='mis')return ['销账待核对','核对一通原凭证'];
  if(r.state==='ready'&&(r.posting_id||r.parking_paid))return ['已有停车收款','核对一通已缴账单，勿重复收款'];
  return [states[r.state]||'待核对',r.state==='ready'?'核对账单后收款':r.state==='review'?'核对特批月数':r.state==='generation_failed'?'核对车位和账期':r.state==='synced'?'已办结':'等待系统回执'];
}
export default function ParkingRequestRows({pending,onVisible}:{pending:boolean;onVisible?:(visible:number|null)=>void}){
  const search=useLocation().search;
  const id=new URLSearchParams(search).get('parkingRequest');
  const [expanded,setExpanded]=useState<string|null>(id);
  useEffect(()=>setExpanded(id),[id,pending]);
  const [rows,setRows]=useState<Row[]>([]),[error,setError]=useState(''),[busy,setBusy]=useState(''),[revision,setRevision]=useState(0);
  const [audit,setAudit]=useState<{id:string;original:number;bills:{period:string;paidAt:string|null;amountCents:number;refunded:boolean;differences:string[]}[]}|null>(null);
  const [page,setPage]=useState(1),[size,setSize]=useState(10);
  useEffect(()=>{setPage(1);},[id,pending,size]);
  useEffect(()=>{
    let active=true;
    request<Row[]>({url:'/fees/mis/parking/requests',query:{...(id?{id}:{}),...(pending?{pending:'1'}:{})}})
      .then(value=>{if(active){setRows(value);setPage(p=>Math.min(p,Math.max(1,Math.ceil(value.length/size))));setError('');onVisible?.(value.length)}}).catch(e=>{if(active){setError(e.message);onVisible?.(null)}});
    return ()=>{active=false};
  },[pending,id,revision,onVisible,size]);
  useEffect(()=>{
    if(!rows.some(r=>r.state==='paid')||error)return;
    const timer=setTimeout(()=>setRevision(v=>v+1),10000);
    return()=>clearTimeout(timer);
  },[rows,error]);
  async function decide(row:Row,approve:boolean){
    const note=approve?'':window.prompt('驳回原因（可选）','');
    if(note===null)return;
    setBusy(row.id);setError('');
    try{await request({method:'POST',url:'/fees/mis/parking/requests/'+row.id+'/decision',data:{approve,note}});setRevision(n=>n+1);}
    catch(e){setError(e instanceof Error?e.message:'审批未确认，请刷新原申请');}
    finally{setBusy('');}
  }
  if(!rows.length&&!error)return null;
  return <details className="card desk-requests" open={pending||!!id||!!error||undefined}>
    <summary className="desk-tasks-title"><Icon name="car"/><b>{pending?'停车续费待处理':'停车续费办理记录'}</b><span className="tag mute">{rows.length} 笔</span><Icon name="chev" size={15}/></summary>
    {error&&<p role="alert">{error} <button className="btn sm" onClick={()=>setRevision(n=>n+1)}>重新读取</button></p>}
    {rows.length>0&&<div className="parking-table-scroll" role="region" aria-label="停车续费明细" tabIndex={0}>
      <table className="parking-request-table" aria-label={pending?'停车续费待处理':'停车续费办理记录'}>
        <thead><tr>{['车牌 / 费项','车库 / 车位','账期','金额（元）','当前状态 / 下一步','操作人','更新时间','操作'].map(h=><th key={h} scope="col">{h}</th>)}</tr></thead>
        <tbody>{rows.slice((page-1)*size,page*size).map(r=>{
          const open=expanded===String(r.id),[label,hint]=summary(r);
          const toggle=()=>setExpanded(open?null:String(r.id));
          const panel='parking-proof-'+r.id;
          const month=(v:string)=>v?.replace(/^(\d{4})(\d{2})$/,'$1-$2');
          return <Fragment key={r.id}><tr className={open?'is-expanded':''}>
            <th scope="row"><button type="button" className="parking-plate" aria-expanded={open} onClick={toggle}>{r.plate}</button><small>{r.fee_code==='14'?'停车管理费':'泊位费'} · 申请 #{r.id}</small></th>
            <td>{r.garage_code||'—'} 车库<small>{r.space_no||'—'} 号车位</small></td>
            <td>{month(r.first_month)}<small>至 {month(r.last_month)}</small></td>
            <td className="parking-money">{(Number(r.amount_cents)/100).toFixed(2)}<small>{r.posting_id?'实收':r.parking_paid?'原单金额':'拟收'}</small></td>
            <td className="parking-status"><strong data-tone={r.state==='synced'?'ok':r.failureStage||r.parking_paid||r.state==='generation_failed'?'warn':'normal'}>{label}</strong><small>{hint}</small></td>
            <td>{r.posting_id?'收款人 '+(r.cashierName||'未记录'):'申请人 '+(r.applicantName||'未记录')}{r.posting_id&&r.applicantName&&r.cashierName!==r.applicantName&&<small>申请人 {r.applicantName}</small>}</td>
            <td>{r.updated_at?formatBeijingDateTime(r.updated_at,'YYYY-MM-DD'):'—'}<small>{r.updated_at&&formatBeijingDateTime(r.updated_at,'HH:mm:ss')}</small></td>
            <td><button type="button" className="btn sm" aria-expanded={open} aria-controls={open?panel:undefined} onClick={toggle}>{open?'收起':'详情'}<Icon name="chev" size={13}/></button></td>
          </tr>
          {open&&<tr className="parking-detail"><td colSpan={8}><div id={panel}>
      <p>{r.garage_code} 车库 · {r.space_no} 号车位 · {r.posting_id?'实收':'拟收'} ¥{(Number(r.amount_cents)/100).toFixed(2)}</p>
      <p>{r.first_month} 至 {r.last_month}{r.pricing?.kind==='approved'?' · 特批实收 '+r.pricing.paidMonths+' 个月':r.pricing?.kind==='adjusted'?' · 实收月数调整为 '+r.pricing.paidMonths+' 个月':''}</p>
      {r.renewal&&<p>账单到期日 {r.renewal.billEndDate} · 车牌目标日期 {r.renewal.endDate}{r.renewal.custom?'（自定义）':''}</p>}
      {r.posting_id&&r.paidStatus&&<ReceiptSteps onRefresh={()=>setRevision(n=>n+1)} steps={paymentSteps({
        id:r.posting_id,status:r.paidStatus,createdAt:r.paidAt,execution:{finishedAt:r.misFinishedAt},externalSyncStatus:r.misStatus||'',parking:[{...r,endDate:r.renewal?.endDate,error:r.last_error,receivedAt:r.updated_at}]
      })}/>}
      {r.decision_note&&<p>{r.decision_note}</p>}{r.last_error&&!r.paidStatus&&<p role="alert">{r.last_error}</p>}
      {r.posting_id&&<p>PMS 收费记录 #{r.posting_id}{r.operation_id?' · 旧停车系统续期任务 #'+r.operation_id:''}</p>}
      {['queued','paid','payment_review','generation_failed'].includes(r.state)&&<p>{r.state==='queued'?'正在生成原申请的应收，请刷新查看生成结果。':r.state==='generation_failed'?'应收生成未确认，请核对车位、收费月份和上方原因，再核对原申请。':'请核对以上回执，勿再次收款。'} <a href={'/vehicles?plate='+encodeURIComponent(r.plate)}>核对车辆</a> <button className="btn sm" onClick={()=>setRevision(n=>n+1)}>刷新原申请</button></p>}
      {r.state==='ready'&&r.parking_paid&&can('fees','view')&&<>
        <button className="btn sm" disabled={!!busy} onClick={async()=>{
          setBusy(r.id);setError('');setAudit(null);
          try{
            const data=await request<Omit<NonNullable<typeof audit>,'id'>>({url:'/fees/mis/postings/parking-bills/'+r.id,timeout:30000});
            setAudit({...data,id:r.id});
          }catch(e){setError(e instanceof Error?e.message:'一通 MIS 未返回结果')}
          finally{setBusy('')}
        }}>{busy===r.id?'核对中…':'核对一通 MIS（只读）'}</button>
        {audit?.id===r.id&&<section role="status">
          <strong>停车原单 #{audit.original} · 一通 MIS 已缴 {audit.bills.filter(b=>b.paidAt&&!b.refunded).length} / {audit.bills.length} 笔</strong>
          {audit.bills.some(b=>b.differences.length>0)&&<p>已缴账单存在缺失或不同的字段，请按下方明细核对，不要重复收款或销账。</p>}
          {audit.bills.map(b=><p key={b.period}>{b.period} · ¥{(b.amountCents/100).toFixed(2)} · {b.refunded?'已退款':b.paidAt?'已缴 '+b.paidAt:'未缴'}
            {b.differences.length>0&&' · 核对项 '+b.differences.join('、')}</p>)}
        </section>}
      </>}
      {r.state==='ready'&&r.posting_id&&can('fees','edit')&&<button type="button" className="btn sm" disabled={!!busy} onClick={async()=>{
        setBusy(r.id);setError('');
        try{
          await request({method:'POST',url:'/fees/mis/postings/'+r.posting_id+'/inspect-parking',timeout:30000});
          setRevision(n=>n+1);
        }catch(e){setError(e instanceof Error?e.message:'原凭证未核实，请勿重复收款')}
        finally{setBusy('')}
      }}>仅回查 MIS 原凭证</button>}
      {r.state==='ready'&&!(audit?.id===r.id&&audit.bills.some(b=>b.paidAt||b.refunded))&&<a href={'/cashier?parkingRequest='+r.id}>{r.parking_paid?'核对已收原单与 MIS 账单':'前往收银台'}</a>}
      {can('fees','edit')&&r.state==='generation_failed'&&<button className="btn sm" disabled={!!busy} onClick={async()=>{setBusy(r.id);try{await request({method:'POST',url:'/fees/mis/parking/requests/'+r.id+'/retry'});setRevision(n=>n+1);}catch(e){setError(e instanceof Error?e.message:'重试失败');}finally{setBusy('');}}}>仅重试生成应收</button>}
      {pending&&(can('app:approve-business-manager','edit')||can('app:approve-manager','edit'))&&r.state==='review'&&<div><button className="btn p" disabled={!!busy} onClick={()=>void decide(r,true)}>审批通过并生成应收</button> <button className="btn" disabled={!!busy} onClick={()=>void decide(r,false)}>驳回并撤销</button></div>}
          </div></td></tr>}</Fragment>;
        })}</tbody>
      </table></div>}
    {rows.length>10&&<div className="parking-pages"><button className="btn sm" disabled={page===1} onClick={()=>setPage(page-1)}>上一页</button> {page} / {Math.ceil(rows.length/size)} <button className="btn sm" disabled={page*size>=rows.length} onClick={()=>setPage(page+1)}>下一页</button> <label>每页 <select value={size} onChange={e=>setSize(Number(e.target.value))}>{[10,50,100].map(n=><option key={n}>{n}</option>)}</select> 条</label></div>}</details>
}
