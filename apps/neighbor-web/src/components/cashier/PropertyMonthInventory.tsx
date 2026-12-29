import { useEffect, useRef, useState } from 'react';
import { request } from '@pms/api-client';
import Icon from '@/components/Icon';
import { money } from '@/lib/format';
import './ParkingMonthInventory.css';

interface Month {period:string; action:'paid'|'reuse'|'create'; collectCents:number; billId:string|null}
interface Quote {token:string; inventory:Month[]}
const monthLabel=(p:string)=>p.slice(0,4)+'年'+p.slice(4)+'月';

export default function PropertyMonthInventory({houseId,onGenerated}:{houseId:number;onGenerated:(ids:string[])=>void}){
  const current=new Date(Date.now()+8*3600000).toISOString().slice(0,7);
  const [open,setOpen]=useState(false),[first,setFirst]=useState(current),[count,setCount]=useState('1');
  const [page,setPage]=useState(1),[size,setSize]=useState(10),[revision,setRevision]=useState(0);
  const [quote,setQuote]=useState<(Quote & {key:string})|null>(null);
  const [error,setError]=useState(''),[notice,setNotice]=useState(''),[saving,setSaving]=useState(false);
  const alive=useRef(true),busy=useRef(false);
  useEffect(()=>{alive.current=true;return ()=>{alive.current=false}},[]);
  const months=Number(count),start=first.replace('-','');
  const validFirst=/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(first)&&first>=current;
  const validCount=Number.isInteger(months)&&months>=1&&months<=60;
  const valid=validFirst&&validCount;
  const key=[houseId,first,count,revision].join('/');
  const rows=quote?.key===key?quote.inventory:null;
  const missing=rows?.filter(b=>b.action==='create').length||0;
  const reuse=rows?.filter(b=>b.action==='reuse').length||0;
  useEffect(()=>{
    setPage(1);setQuote(null);setError('');
    if(!open||!valid)return;
    let active=true;
    const timer=setTimeout(()=>{
      request<Quote>({url:'/fees/mis/property/months',query:{houseId,first:start,months},timeout:25000})
        .then(q=>{if(active)setQuote({...q,key})})
        .catch(e=>{if(active)setError(e.message||'查询一通 MIS 失败，请重新核对')});
    },250);
    return ()=>{active=false;clearTimeout(timer)};
  },[open,key,valid,houseId,start,months]);
  async function submit(){
    if(!rows||!quote||busy.current||error||!valid)return;
    busy.current=true;setSaving(true);
    try{
      const result=missing?await request<{inventory:Month[];created:number}>({method:'POST',url:'/fees/mis/property/generate',
        data:{houseId,first:start,months,token:quote.token},timeout:45000}):{inventory:rows,created:0};
      if(!alive.current)return;
      setOpen(false);
      setNotice((result.created?'已生成 '+result.created+' 个月物业费应收。':'已选用原账单。')+'尚未收款，请核对下方账单。');
      onGenerated(result.inventory.flatMap(b=>b.action==='reuse'&&b.billId?[b.billId]:[]));
    }catch(e){if(alive.current)setError(e instanceof Error?e.message:'生成结果未确认，请先重新核对 MIS 账单');}
    finally{busy.current=false;if(alive.current)setSaving(false);}
  }
  return <section className="parking-ledger" aria-label="物业费预缴">
    <button type="button" className="btn counter-generate" disabled={saving} aria-expanded={open} onClick={()=>{setOpen(!open);setNotice('')}}>
      <Icon name="clipboard" size={18}/>{open?'收起物业费账单':'生成应收'}<Icon name="chev" size={14}/>
    </button>
    {notice&&<p role="status">{notice}</p>}
    {open&&<div className="card pl-panel">
      <h3>物业费预缴</h3>
      <div className="pl-term property-months">
        <label>开始月份<input type="month" min={current} value={first} disabled={saving} aria-invalid={!validFirst} aria-describedby={!validFirst?'property-first-error':undefined} onChange={e=>setFirst(e.target.value)}/>
          {!validFirst&&<span id="property-first-error" role="alert">请选择本月或未来月份</span>}</label>
        <label>缴费月数<input type="number" min="1" max="60" value={count} disabled={saving} aria-invalid={!validCount} aria-describedby={!validCount?'property-count-error':undefined} onChange={e=>setCount(e.target.value)}/>
          {!validCount&&<span id="property-count-error" role="alert">请输入 1 至 60 的整数</span>}</label>
      </div>
      <div className="pl-presets">{[1,3,6,12].map(n=><button type="button" className="btn sm" key={n} disabled={saving} aria-pressed={months===n} onClick={()=>setCount(String(n))}>{n}个月</button>)}
        <button type="button" className="btn sm" disabled={saving} onClick={()=>{setFirst((Number(current.slice(0,4))+1)+'-01');setCount('12')}}>下一自然年</button>
      </div>
      {valid&&!rows&&!error&&<span role="status">正在核对一通 MIS 账单…</span>}
      {rows&&<><h4>{monthLabel(start)}至{monthLabel(rows[rows.length-1].period)}</h4>
        <table className="pl-table"><thead><tr><th>年月</th><th>账单状态</th><th>待收金额</th></tr></thead>
          <tbody>{rows.slice((page-1)*size,page*size).map(b=><tr key={b.period}><td>{b.period}</td><td><span className={'pl-status pl-'+b.action}>{{paid:'已缴',reuse:'已有应收',create:'待生成'}[b.action]}</span></td><td>{money(b.collectCents/100)}</td></tr>)}</tbody>
        </table>
        {rows.length>10&&<nav className="pl-pager" aria-label="物业费逐月账单分页"><label>每页 <select value={size} onChange={e=>{setPage(1);setSize(Number(e.target.value))}}>{[10,50,100].map(n=><option key={n}>{n}</option>)}</select> 条</label>
          <button type="button" className="btn sm" disabled={page===1} onClick={()=>setPage(page-1)}>上一页</button>{page} / {Math.ceil(rows.length/size)}
          <button type="button" className="btn sm" disabled={page*size>=rows.length} onClick={()=>setPage(page+1)}>下一页</button></nav>}
        {missing+reuse===0?<p role="status">所选月份已缴清，无需生成应收。</p>:<>
          <p>补建 {missing} 个月，沿用 {reuse} 个月，跳过已缴 {rows.length-missing-reuse} 个月。本次不收款。</p>
          <div className="pl-total"><div><small>本次待收</small><strong>{money(rows.reduce((sum,b)=>sum+b.collectCents,0)/100)}</strong></div>
            <button type="button" className="btn p" disabled={saving||!!error} onClick={()=>void submit()}>{saving?'正在核对并生成…':missing?'确认生成应收':'选用已有账单'}</button></div>
        </>}
      </>}
      {error&&<div role="alert">{error} <button type="button" className="btn sm" onClick={()=>setRevision(n=>n+1)}>重新核对</button></div>}
    </div>}
  </section>;
}
