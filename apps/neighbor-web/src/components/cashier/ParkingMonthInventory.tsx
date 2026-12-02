import { useEffect, useState } from 'react';
import { request } from '@pms/api-client';
import { dayjs, money } from '@/lib/format';

interface Registration { boundPlate?:string|null; registrationId:string; garageCode:string; spaceNo:string; officeCode:string }
interface Month {period:string; action:'paid'|'reuse'|'create'; collectCents:number}
interface Props { houseId:number; feeCode:'04'|'14'; vehicles:{plateNo:string; validUntil:string|null}[] }
function monthIndex(value:string) {
  return /^\d{4}(0[1-9]|1[0-2])$/.test(value) ? Number(value.slice(0,4))*12+Number(value.slice(4))-1 : NaN;
}
function monthText(index:number) {
  return Number.isInteger(index) ? String(Math.floor(index/12))+String(index%12+1).padStart(2,'0') : '';
}
export default function ParkingMonthInventory({houseId,feeCode,vehicles}:Props) {
  const [open,setOpen]=useState(false);
  const [rows,setRows]=useState<Registration[]>([]);
  const [registration,setRegistration]=useState('');
  const [plate,setPlate]=useState('');
  const [binding,setBinding]=useState(false);
  const [bindingError,setBindingError]=useState('');
  async function bindPlate(next:string) {
    setBindingError('');
    if(!next){setPlate('');return;}
    const current=rows.find(r=>r.registrationId===registration);
    if(!current || binding)return;
    setBinding(true);
    try {
      const saved=await request<{plate:string}>({url:'/fees/mis/parking/bindings/'+houseId,method:'POST',
        data:{feeCode,registrationId:registration,plate:next,previous:current.boundPlate??null}});
      setRows(previous=>previous.map(row=>row.registrationId===registration?{...row,boundPlate:saved.plate}:row));
      setPlate(saved.plate);
    } catch(e){setBindingError(e instanceof Error?e.message:'绑定失败，请重新打开并核对');}
    finally {setBinding(false);}
  }
  const [first,setFirst]=useState(()=>dayjs().format('YYYYMM'));
  const [end,setEnd]=useState(first);
  const [count,setCount]=useState('1');
  const [error,setError]=useState('');
  const [inventory,setInventory]=useState<Month[]|null>(null);
  const [pending,setPending]=useState(false);
  const [lookupError,setLookupError]=useState('');
  useEffect(()=>{
    if(!open)return;
    let active=true;
    setRows([]);setPlate('');setRegistration('');setLookupError('');setBindingError('');
    request<{registrations:Registration[]}>({url:'/fees/mis/parking/registrations/'+houseId,query:{feeCode}})
      .then(data=>{if(active){
        const options=Array.from(new Map(data.registrations.map(row=>[row.registrationId,row])).values());
        setRows(options);if(options.length===1){setRegistration(options[0].registrationId);setPlate(options[0].boundPlate||'');}
        if(!options.length)setLookupError('本户未查到此费项的有效车位登记');
      }}).catch(e=>{if(active)setLookupError(String(e.message||e))});
    return ()=>{active=false};
  },[open,houseId,feeCode]);
  const months=Number(count);
  const valid=Number.isInteger(months)&&months>=1&&months<=60&&monthIndex(end)-monthIndex(first)+1===months;
  const vehicle=vehicles.find(v=>v.plateNo===plate);
  useEffect(()=>{
    let active=true;
    setInventory(null);setError('');setPending(false);
    if(!open||!valid||!vehicle||!registration)return;
    setPending(true);
    request<{inventory:Month[]}>({url:'/fees/mis/parking/months/'+houseId,query:{registrationId:registration,feeCode,months,first}})
      .then(data=>{if(active)setInventory(data.inventory)})
      .catch(e=>{if(active)setError(String(e.message||e))})
      .finally(()=>{if(active)setPending(false)});
    return ()=>{active=false};
  },[open,valid,vehicle?.plateNo,registration,houseId,feeCode,months,first]);
  function quantity(value:string){
    setCount(value);setEnd(value&&Number(value)>=1?monthText(monthIndex(first)+Number(value)-1):'');
  }
  return <section style={{marginBlock:12}}>
    <button type="button" className="btn g sm" disabled={binding} aria-expanded={open} onClick={()=>setOpen(!open)}>{open?'收起车位账单':'查询车位及续费月份'}</button>
    {open&&<div className="card" style={{padding:16,display:'grid',gap:12}}>
      <label>MIS 车位 <select value={registration} disabled={binding} onChange={e=>{setRegistration(e.target.value);setPlate(rows.find(r=>r.registrationId===e.target.value)?.boundPlate||'');setBindingError('')}}><option value="">请选择车位</option>{rows.map(r=><option key={r.registrationId} value={r.registrationId}>{r.officeCode} 项目 · {r.garageCode} 车库 · {r.spaceNo} 号车位</option>)}</select></label>
      {lookupError&&<span role="alert">{lookupError}</span>}
      <label>本户车牌 <select value={plate} disabled={!registration||binding} onChange={e=>void bindPlate(e.target.value)}><option value="">请选择车牌</option>{vehicles.map(v=><option key={v.plateNo} value={v.plateNo}>{v.plateNo} · 当前截止 {v.validUntil||'待核对'}</option>)}</select></label>
      {binding&&<span role="status">正在保存车位绑定…</span>}{bindingError&&<span role="alert">{bindingError}</span>}
      {vehicle&&registration&&<>
        <label>续费月数 <input type="number" min="1" max="60" value={count} onChange={e=>quantity(e.target.value)}/></label>
        <div style={{display:'flex',gap:6,flexWrap:'wrap'}}>{[1,3,6,12].map(n=><button className="btn sm" key={n} onClick={()=>quantity(String(n))}>{n}个月</button>)}<button className="btn sm" aria-label="减少一个月" disabled={months<=1} onClick={()=>quantity(String(months-1))}>−</button><button className="btn sm" aria-label="增加一个月" disabled={months>=60} onClick={()=>quantity(String(months+1))}>＋</button></div>
        <label>开始月份 <input inputMode="numeric" maxLength={6} value={first} onChange={e=>{setFirst(e.target.value);setEnd(monthText(monthIndex(e.target.value)+months-1))}}/></label>
        <label>结束月份 <input inputMode="numeric" maxLength={6} value={end} onChange={e=>{setEnd(e.target.value);const n=monthIndex(e.target.value)-monthIndex(first)+1;setCount(Number.isFinite(n)?String(n):'')}}/></label>
        {!valid&&<span role="alert">请用六位年月填写起止月份，范围为 1 至 60 个月。</span>}
        {pending&&<span role="status">正在核对 MIS 账单…</span>}{error&&<span role="alert">{error}</span>}
        {inventory&&<table><thead><tr><th>年月</th><th>账单状态</th><th>待收金额</th></tr></thead><tbody>{inventory.map(row=><tr key={row.period}><td>{row.period}</td><td>{{paid:'已缴',reuse:'已有应收',create:'尚未生成'}[row.action]}</td><td>{money(row.collectCents/100)}</td></tr>)}</tbody></table>}
      </>}
    </div>}
  </section>
}
