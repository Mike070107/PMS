import './IncomeStatement.css';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import DateInput from '@/components/DateInput';
import { money, payLabel } from '@/lib/format';
import { useSession } from '@/lib/auth';
import { fetchIncome } from './TodayIncome';

type Category = Parameters<typeof fetchIncome>[1];
type Line = {category:Category; label:string; source?:'mis'|'pms'; phase?:'parking1'|'parking2'; origin:string};
const lines:Line[] = [
  {category:'property',label:'物业费',origin:'MIS'},
  ...(['berth','garage'] as const).flatMap(category=>(['mis','pms'] as const).map(source=>({category,label:category==='berth'?'泊位费':'停车管理费',source,origin:source.toUpperCase()}))),
  ...(['parking1','parking2'] as const).map(phase=>({category:'temporary' as const,label:'临时停车费',origin:phase==='parking1'?'一期出场应收':'二期出场应收',phase})),
  {category:'card',label:'门禁卡收费',origin:'PMS'},{category:'repair',label:'维修费',origin:'PMS'}
];
const dailyLine=lines.findIndex(x=>x.category==='berth'&&x.source==='pms');
type Data=Extract<Awaited<ReturnType<typeof fetchIncome>>,{rows:unknown}>;
type Summary={total:number;amount:number;days:{date:string;total:number;amount:number}[]};
const formatAmount=(cents:number)=>(cents/100).toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
function offset(date:string,n:number){const d=new Date(date+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10)}
function beijing(){return new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date())}
function read(date:string,index:number,alive:()=>boolean,page?:number){
 const line=lines[index];return fetchIncome(date,line.category,alive,page,line.phase,line.source,'statement').then(r=>{if('reason' in r)throw Error(r.reason);return r});
}
export default function IncomeStatement({purchases=false}:{purchases?:boolean}){
 const session=useSession();
 const scope=JSON.stringify([session.user?.id,session.user?.tenantId,session.actingTenant?.id,session.actingOffice?.id,session.access]);
 const [range,setRange]=useState([beijing(),beijing()]),[draft,setDraft]=useState(range),[mode,setMode]=useState('今日');
 const [selected,select]=useState(purchases?dailyLine:0),[rev,retry]=useState(0);
 const key=JSON.stringify([scope,range,rev,purchases]);
 const [sums,setSums]=useState<{key:string;values:Record<number,Summary|string>}>({key:'',values:{}});
 const values=sums.key===key?sums.values:{};
 useEffect(()=>{
  let alive=true;setSums({key,values:{}});
  async function load(i:number){
   try{const sum:Summary={total:0,amount:0,days:[]};
    for(let date=range[1];date>=range[0]&&alive;date=offset(date,-1)){
     const r=await read(date,i,()=>alive);sum.days.push({date,total:r.total,amount:r.amountCents});sum.total+=r.total;sum.amount+=r.amountCents;
    }
    if(alive)setSums(s=>({key,values:{...s.values,[i]:sum}}));
   }catch(e){if(alive)setSums(s=>({key,values:{...s.values,[i]:e instanceof Error?e.message:'读取失败'}}))}
  }
  (purchases?[dailyLine]:lines.map((_,i)=>i)).forEach(i=>void load(i));return()=>{alive=false};
 },[key]);
 const summary=values[selected],detailKey=key+':'+selected;
 const [detail,setDetail]=useState<{key:string;rows:Data['rows'];error?:string}>(),[page,setPage]=useState(1),[pageSize,setPageSize]=useState(10);
 useEffect(()=>{let alive=true;setPage(1);
  if(!summary||typeof summary==='string')return;
  const days=summary.days;
  async function load(){
   const rows:Data['rows']=[];
   for(const day of days){
    const start=rows.length;
    for(let p=1;p<=Math.ceil(day.total/20)&&alive;p++){
     const r=await read(day.date,selected,()=>alive,p);
     if(r.total!==day.total||r.amountCents!==day.amount)throw Error('查询期间流水发生变化，请刷新');
     rows.push(...r.rows);
    }
    if(!alive)return;
    if(rows.length-start!==day.total || rows.slice(start).reduce((n,r)=>n+r.amountCents,0)!==day.amount)throw Error('明细与汇总不一致，请刷新');
   }
   if(alive)setDetail({key:detailKey,rows});
  }
  load().catch(e=>{if(alive)setDetail({key:detailKey,rows:[],error:e.message})});return()=>{alive=false};
 },[detailKey,summary]);
 const data=detail?.key===detailKey?detail:undefined,line=lines[selected];
 const title=purchases?'泊位费购卡清单':'对账单';
 const headers=purchases?['序号','车牌号','续费月份','金额（元）','室号']:['序','收费日期','房号地址','车牌号','费用时段','收款方式','金额（元）','备注'];
 const cells=(r:Data['rows'][number],i:number)=>purchases?[i+1,r.plate||'未记录',r.period||'未记录',r.amountCents/100,r.address||'未记录']:[i+1,r.paidAt,r.address||'—',r.plate||'—',r.period||'—',r.paymentMethod?(line.origin==='MIS'?r.paymentMethod:payLabel(r.paymentMethod)):'—',r.amountCents/100,r.remark||''];
 const [exportError,setExportError]=useState('');const live=useRef(detailKey);live.current=detailKey;
 const [printKey,setPrintKey]=useState('');
 const printing=purchases&&printKey===key;
 function printToday(){
  const today=beijing(),dates=[today,today],nextRev=rev+1;
  setPrintKey(JSON.stringify([scope,dates,nextRev,purchases]));
  setRange(dates);retry(nextRev);
 }
 useEffect(()=>{
  if(!printing)return;
  if(typeof summary==='string'||data?.error){setPrintKey('');return}
  if(!data||typeof summary!=='object')return;
  window.print();
  setPrintKey('');
 },[printing,summary,data]);
 async function download(){if(!data||data.error||typeof summary!=='object')return;
  try{const {Workbook}=await import('exceljs');if(live.current!==detailKey)return;const wb=new Workbook(),ws=wb.addWorksheet('明细');ws.addRow([title,line.label,line.origin,...range]);ws.addRow(headers);data.rows.forEach((r,i)=>ws.addRow(cells(r,i)));const total=ws.addRow(['合计']);total.getCell(purchases?4:7).value=summary.amount/100;ws.getColumn(purchases?4:7).numFmt='#,##0.00';ws.columns.forEach(c=>{c.width=20});const bytes=await wb.xlsx.writeBuffer();if(live.current!==detailKey)return;const url=URL.createObjectURL(new Blob([bytes]));const a=document.createElement('a');a.href=url;a.download=[title,line.label,line.origin,...range].join('_')+'.xlsx';a.click();setTimeout(()=>URL.revokeObjectURL(url),5000);setExportError('')}
  catch{setExportError('导出失败，请重试')}
 }
 function preset(name:string){setMode(name);const end=beijing(),weekday=new Date(end+'T12:00:00Z').getUTCDay();const next=[name==='本月'?end.slice(0,8)+'01':name==='本周'?offset(end,-((weekday+6)%7)):end,end];setDraft(next);setRange(next)}
 function sourceCells(index:number){
   const value=values[index];
   if(typeof value!=='object')return <><td>{index<0?'—':value||'读取中…'}</td><td>—</td></>;
   return <><td><a href="#statement-detail" onClick={()=>select(index)}>{value.total.toLocaleString('zh-CN')} 笔</a></td><td>{formatAmount(value.amount)}</td></>
 }
 return <><header className="ph"><h1>{title}</h1><button className="btn" onClick={()=>retry(v=>v+1)}>刷新</button></header>
 <div className="card" style={{padding:16,display:'flex',gap:10,alignItems:'center',flexWrap:'wrap'}}>
 {purchases?<label>收款日期 <DateInput value={range[0]} onChange={e=>{if(e.target.value)setRange([e.target.value,e.target.value])}}/></label>:<>
 {['本月','本周','今日','自选日期'].map(n=><button className={'btn '+(n===mode?'p':'')} key={n} onClick={()=>n==='自选日期'?setMode(n):preset(n)}>{n}</button>)}
 {mode==='自选日期'&&<><DateInput aria-label="开始日期" value={draft[0]} onChange={e=>setDraft([e.target.value,draft[1]])}/><span>至</span><DateInput aria-label="结束日期" value={draft[1]} onChange={e=>setDraft([draft[0],e.target.value])}/><button className="btn" disabled={!draft[0]||!draft[1]||draft[1]<draft[0]} onClick={()=>setRange([...draft])}>查询</button></>}
 </>}</div>
 {!purchases&&<section className="card statement-tables">
 <table className="t statement-summary"><caption>{range.join(' 至 ')} 收费汇总（元）</caption><thead><tr>{['项目','MIS 笔数','MIS 金额','本系统笔数','本系统金额','差额'].map(h=><th scope="col" key={h}>{h}</th>)}</tr></thead>
 <tbody>{(['property','berth','garage','card','repair'] as const).map(category=>{
   const mis=lines.findIndex(l=>l.category===category&&l.origin==='MIS');
   const pms=lines.findIndex(l=>l.category===category&&l.origin==='PMS');
   const left=values[mis],right=values[pms];
   const delta=typeof left==='object'&&typeof right==='object'?right.amount-left.amount:null;
   return <tr key={category}><th scope="row">{lines[Math.max(mis,pms)].label}</th>{sourceCells(mis)}{sourceCells(pms)}<td className={delta?'statement-difference':''}>{delta===null?'—':formatAmount(delta)}</td></tr>
 })}</tbody></table><small>差额按本系统金额减去 MIS 金额计算。横线表示该项没有对应数据。</small>
 <table className="t statement-summary"><caption>临时停车费 · 出场应收（元）</caption><thead><tr><th>项目</th><th>笔数</th><th>应收金额</th></tr></thead><tbody>{lines.map((l,i)=>l.phase&&<tr key={l.phase}><th scope="row">{l.origin}</th>{sourceCells(i)}</tr>)}</tbody></table></section>}
 <section id="statement-detail" className="card statement-tables" style={{marginTop:16,padding:16,overflowX:'auto'}}><header className="ph"><div><h2>{purchases?range[0]:line.label+' · '+line.origin+'明细'}</h2>{typeof summary==='object'&&<span>{summary.total} 笔 · 合计 {money(summary.amount/100)}</span>}</div><div className="statement-actions">{purchases&&<button className="btn p" disabled={printing} onClick={printToday}>{printing?'正在准备打印…':'打印今日清单'}</button>}<button className="btn" disabled={!data||!!data.error||!data.rows.length} onClick={()=>void download()}>导出 Excel</button></div></header>
 {exportError&&<p role="alert">{exportError}</p>}
 {typeof summary==='string'?<p role="alert">{summary}</p>:!data?<p>正在读取明细…</p>:data.error?<p role="alert">{data.error}</p>:<><table className={purchases?'t statement-purchases':'t'}><thead><tr>{headers.map(h=><th key={h}>{h}</th>)}</tr></thead><tbody>{data.rows.slice((page-1)*pageSize,page*pageSize).map((r,j)=><tr key={j}>{cells(r,(page-1)*pageSize+j).map((v,i)=><td key={i} className={i===(purchases?3:6)?'statement-money':undefined}>{i===(purchases?3:6)?formatAmount(r.amountCents):v}</td>)}</tr>)}</tbody>{purchases&&typeof summary==='object'&&<tfoot><tr><th colSpan={3}>全部合计</th><th className="statement-money">{formatAmount(summary.amount)}</th><td/></tr></tfoot>}</table>{!data.rows.length&&<p>所选期间暂无记录</p>}{data.rows.length>10&&<nav className="statement-pager" aria-label="明细分页"><label>每页 <select value={pageSize} onChange={e=>{setPageSize(Number(e.target.value));setPage(1)}}>{[10,50,100].map(n=><option value={n} key={n}>{n}</option>)}</select> 条</label><span>共 {data.rows.length} 条</span><button className="btn" disabled={page===1} onClick={()=>setPage(page-1)}>上一页</button> {page} / {Math.ceil(data.rows.length/pageSize)} <button className="btn" disabled={page*pageSize>=data.rows.length} onClick={()=>setPage(page+1)}>下一页</button></nav>}</>}
 </section>
 {printing&&data&&!data.error&&typeof summary==='object'&&createPortal(
  <article className="berth-print-report">
   <h1>{title}</h1><p>收款日期 {range[0]}　共 {summary.total} 笔</p>
   <table><thead><tr>{headers.map(h=><th key={h} scope="col">{h}</th>)}</tr></thead>
   <tbody>{data.rows.map((r,j)=><tr key={j}>{cells(r,j).map((v,i)=><td key={i}>{i===3?formatAmount(r.amountCents):v}</td>)}</tr>)}</tbody></table>
   <p className="berth-print-total">全部合计（元） {formatAmount(summary.amount)}</p>
  </article>,document.body)}
 </>;
}
