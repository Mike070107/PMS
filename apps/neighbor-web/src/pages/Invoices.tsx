import {useEffect,useRef,useState} from 'react';
import {request} from '@pms/api-client';
import {useSession} from '@/lib/auth';
import {can} from '@/lib/perm';
import {money} from '@/lib/format';
import Icon from '@/components/Icon';
import RecordInvoice from '@/components/cashier/RecordInvoice';
import CashierInvoice from '@/components/cashier/CashierInvoice';
import './invoices.css';

interface Row {
  id?:number;txnNo?:string;serviceType?:string;day?:string;issuedAt:string;number?:string;buyer:string;
  amountCents:number;state?:string;outcome?:string;reason?:string;challenge?:number;ready?:boolean;
}
const date=(offset:number)=>new Date(Date.now()+28800000+offset*86400000).toISOString().slice(0,10);
function state(row:Row){
  if(row.number)return row.ready===false?'等待 PDF':'已开票';
  if(row.challenge)return '等待二次确认';
  if(row.outcome==='not_accepted')return '百旺未受理';
  if(row.outcome==='accepted')return '百旺已受理';
  return '结果待核对';
}
export default function Invoices(){
  const session=useSession();
  const scope=JSON.stringify([session.actingTenant?.id??session.user?.tenantId,session.user?.id,session.actingOffice?.id]);
  const company=!!session.access?.scopeAll&&(can('fees','edit')||can('invoice-account','view'));
  return <InvoiceList key={scope+company+session.generation} scope={scope} company={company}/>;
}
function InvoiceList({scope,company}:{scope:string;company:boolean}){
  const session=useSession();
  const [source,setSource]=useState(company?'company':'local');
  const [form,setForm]=useState({from:date(-6),to:date(0),number:'',buyer:''});
  const [filters,setFilters]=useState(form),[page,setPage]=useState(1),[size,setSize]=useState(10);
  const [result,setResult]=useState<{rows:Row[];total:number}|null>(null);
  const [refresh,setRefresh]=useState(0),[error,setError]=useState(''),[active,setActive]=useState<Row|null>(null);
  const [notice,setNotice]=useState(''),[checking,setChecking]=useState(false);
  const serial=useRef(0);
  useEffect(()=>{
    const n=++serial.current;
    setError('');setResult(null);
    void request<{rows:Row[];total:number}>({url:'/fees/baiwang/invoices',query:{...filters,page,pageSize:size,source},timeout:25000})
      .then(v=>{if(serial.current===n)setResult(v)}).catch(e=>{if(serial.current===n)setError(e.message||'查询未完成，请稍后重试')});
    return ()=>{serial.current++};
  },[filters,page,size,refresh,source]);
  const pages=Math.max(1,Math.ceil((result?.total||0)/size));
  const edit=(r:Row)=>can(r.serviceType==='access_card'?'business':'fees','edit');
  function close(){setActive(null);setRefresh(n=>n+1)}
  async function check(r:Row){
    if(checking)return;
    setChecking(true);setNotice('正在核对百旺原订单…');
    const n=serial.current;
    try{
      const o=await request<Row>({method:'POST',url:'/fees/baiwang/cashier/'+r.id+'/reconcile',timeout:30000});
      if(n===serial.current){setNotice(state(o)+' · '+(o.reason||o.number||'未重新提交'));setRefresh(v=>v+1)}
    }catch(e){if(n===serial.current)setNotice(e instanceof Error?e.message:'查询中断，请稍后回查')}
    finally{setChecking(false)}
  }
  return <div className="bw-search">
    <div className="ph"><h1>发票查询</h1><button className="btn" onClick={()=>setRefresh(n=>n+1)}>刷新</button></div>
    <section className="card">
      <div className="bw-source">{(company?['company','local']:['local']).map(x=><button key={x} className={'btn '+(x===source?'p':'')} aria-pressed={source===x} onClick={()=>{setSource(x);setPage(1);setNotice('')}}>{x==='company'?'百旺已开发票':'PMS 开票订单'}</button>)}</div>
      <form onSubmit={e=>{e.preventDefault();setPage(1);setNotice('');setFilters({...form,buyer:form.buyer.trim(),number:form.number.trim()})}}>
        <label>{source==='company'?'开票':'提交'}起日<input type="date" required max={form.to} value={form.from} onChange={e=>setForm({...form,from:e.target.value})}/></label>
        <label>截止日期<input type="date" required min={form.from} value={form.to} onChange={e=>setForm({...form,to:e.target.value})}/></label>
        <label>发票号码<input inputMode="numeric" maxLength={20} pattern="[0-9]{20}" placeholder="20 位发票号码" value={form.number} onChange={e=>setForm({...form,number:e.target.value})}/></label>
        <label>购方抬头<input maxLength={100} placeholder="姓名或单位名称" value={form.buyer} onChange={e=>setForm({...form,buyer:e.target.value})}/></label>
        <button className="btn p" type="submit"><Icon name="search"/>查询</button>
      </form>
      <p className="muted">每次最多查询 31 天。{source==='company'?'包含在百旺网页开具的发票。':'仅显示当前权限范围内的开票订单。收款后未提交的，请到办理记录继续开票。'}</p>
      {notice&&<p role="status">{notice}</p>}
      {error?<p role="alert">{error} <button className="btn" onClick={()=>setRefresh(n=>n+1)}>重试</button></p>:!result?<p role="status">正在查询发票…</p>:!result.rows.length?<p role="status">未查到符合条件的记录</p>:<>
      <div className="bw-scroll"><table><thead><tr><th>{source==='company'?'开票':'提交'}时间</th><th>购方抬头</th><th>发票号码 / 办理单号</th><th className="money">价税合计</th><th>状态</th><th>操作</th></tr></thead>
      <tbody>{result.rows.map(r=><tr key={r.number||r.id}>
        <td>{r.issuedAt}</td><td>{r.buyer}</td><td>{r.number||'—'}{r.txnNo&&<small>{r.txnNo}</small>}</td>
        <td className="money">{money(r.amountCents/100)}</td><td>{state(r)}{!r.number&&r.reason&&<small>{r.reason}</small>}</td>
        <td>{r.number?<button className="btn sm" disabled={r.ready===false} onClick={()=>setActive(r)}>打印预览</button>:edit(r)?<button className="btn sm" disabled={checking} onClick={()=>r.challenge?setActive(r):void check(r)}>{r.challenge?'继续确认':'回查原单'}</button>:'—'}</td>
      </tr>)}</tbody></table></div>
      <footer>共 {result.total} 条<select aria-label="每页条数" value={size} onChange={e=>{setSize(Number(e.target.value));setPage(1)}}>{[10,50,100].map(x=><option key={x} value={x}>{x} 条/页</option>)}</select>
        <button className="btn sm" disabled={page<=1} onClick={()=>setPage(page-1)}>上一页</button>{page} / {pages}<button className="btn sm" disabled={page>=pages} onClick={()=>setPage(page+1)}>下一页</button></footer></>}
    </section>
    {active?.number?<RecordInvoice id={active.id||0} vendorDay={source==='company'?active.day:undefined} txnNo={active.txnNo||''} number={active.number} tenant={session.actingTenant?.id??session.user?.tenantId??0} canPrint={edit(active)||can('business','edit')} onClose={close}/>:active?.id?<CashierInvoice id={active.id} scope={scope} resume onClose={close}/>:null}
  </div>;
}
