import Icon from '@/components/Icon';
import './ParkingMonthInventory.css';
import { useEffect, useRef, useState } from 'react';
import { request } from '@pms/api-client';
import { dayjs, money } from '@/lib/format';

interface Registration { registeredPlate?:string|null; boundPlate?:string|null; registrationId:string; garageCode:string; spaceNo:string; officeCode:string }
interface Month {period:string; action:'paid'|'reuse'|'create'; collectCents:number}
interface Props { onGenerated?:(ids:string[],plate:string)=>void; houseId:number; feeCode:'04'|'14'; vehicles:{plateNo:string; validUntil:string|null}[] }
function monthIndex(value:string) {
  return /^\d{4}(0[1-9]|1[0-2])$/.test(value) ? Number(value.slice(0,4))*12+Number(value.slice(4))-1 : NaN;
}
function monthText(index:number) {
  return Number.isInteger(index) ? String(Math.floor(index/12))+String(index%12+1).padStart(2,'0') : '';
}
export default function ParkingMonthInventory({houseId,feeCode,vehicles,onGenerated}:Props) {
  const alive=useRef(true);
  useEffect(()=>{alive.current=true;return ()=>{alive.current=false}},[]);
  const [open,setOpen]=useState(false);
  const [rows,setRows]=useState<Registration[]>([]);
  const [registration,setRegistration]=useState('');
  const [plate,setPlate]=useState('');
  const [binding,setBinding]=useState(false);
  const [bindingError,setBindingError]=useState('');
  async function bindPlate(next:string) {
    setBindingError('');setMessage('');
    if(!next){setPlate('');setPaid('');return;}
    const current=rows.find(r=>r.registrationId===registration);
    if(!current || binding)return;
    setBinding(true);
    try {
      const saved=await request<{plate:string}>({url:'/fees/mis/parking/bindings/'+houseId,method:'POST',
        data:{feeCode,registrationId:registration,plate:next,previous:current.boundPlate??null}});
      setRows(previous=>previous.map(row=>row.registrationId===registration?{...row,boundPlate:saved.plate}:row));
      setPlate(saved.plate);setPaid('');
    } catch(e){setBindingError(e instanceof Error?e.message:'绑定失败，请重新打开并核对');}
    finally {setBinding(false);}
  }
  const [special,setSpecial]=useState(false),[paid,setPaid]=useState(''),[firstPlate,setFirstPlate]=useState('');
  const [cover,setCover]=useState<string[]>([]),[message,setMessage]=useState(''),[saving,setSaving]=useState(false),[revision,setRevision]=useState(0);
  const [first,setFirst]=useState(()=>dayjs().format('YYYYMM'));
  const [end,setEnd]=useState(first);
  const [count,setCount]=useState('1');
  const [error,setError]=useState('');
  const [inventoryKey,setInventoryKey]=useState('');
  const [inventory,setInventory]=useState<Month[]|null>(null);
  const [pending,setPending]=useState(false);
  const [lookupError,setLookupError]=useState('');
  useEffect(()=>{
    if(!open)return;
    let active=true;
    setRows([]);setPlate('');setRegistration('');setLookupError('');setBindingError('');
    request<{registrations:Registration[];firstPlate?:string}>({url:'/fees/mis/parking/registrations/'+houseId,query:{feeCode}})
      .then(data=>{if(active){
        const options=Array.from(new Map(data.registrations.map(row=>[row.registrationId,row])).values());
        setFirstPlate(data.firstPlate||'');setRows(options);if(options.length===1){setRegistration(options[0].registrationId);setPlate(options[0].boundPlate||'');}
        if(!options.length)setLookupError('本户未查到此费项的有效车位登记');
      }}).catch(e=>{if(active)setLookupError(String(e.message||e))});
    return ()=>{active=false};
  },[open,houseId,feeCode]);
  const months=Number(count);
  const valid=Number.isInteger(months)&&months>=1&&months<=60&&monthIndex(end)-monthIndex(first)+1===months;
  const inputsKey=JSON.stringify([houseId,feeCode,registration,plate,first,end,months,special,special?paid:null,revision]);
  // 车位登记与车牌不是一一对应。只补入所选登记的车牌，保留本户停车档案及已确认绑定。
  const selected=rows.find(r=>r.registrationId===registration);
  const misPlate=selected?.registeredPlate?.trim().toUpperCase()||'';
  const bound=selected?.boundPlate||'';
  const candidates=new Map<string,{plateNo:string;validUntil:string|null}>();
  for(const raw of [bound,misPlate]){
    if(raw&&!candidates.has(raw.trim().toUpperCase()))candidates.set(raw.trim().toUpperCase(),{plateNo:raw,validUntil:null});
  }
  for(const v of vehicles){
    const key=v.plateNo.trim().toUpperCase();
    if(key)candidates.set(key,{...v,plateNo:key===bound.trim().toUpperCase()?bound:key});
  }
  const vehicle=candidates.get(plate.trim().toUpperCase());
  useEffect(()=>{
    let active=true;
    setInventory(null);setError('');setPending(false);
    if(!open||!valid||!vehicle||!registration||(special&&(!Number.isInteger(Number(paid))||Number(paid)<1||Number(paid)>months)))return;
    setPending(true);
    request<{inventory:Month[];coveredMonths?:string[]}>({url:'/fees/mis/parking/months/'+houseId,query:{registrationId:registration,feeCode,months,first,...(special?{paidMonths:Number(paid)}:{})}})
      .then(data=>{if(active){setInventoryKey(inputsKey);setInventory(data.inventory);setCover(data.coveredMonths||[])}})
      .catch(e=>{if(active)setError(String(e.message||e))})
      .finally(()=>{if(active)setPending(false)});
    return ()=>{active=false};
  },[open,valid,vehicle?.plateNo,registration,houseId,feeCode,months,first,special,paid,revision]);
  async function designate(){
    setSaving(true);setError('');
    try{await request({method:'POST',url:'/fees/mis/parking/first-car/'+houseId,data:{registrationId:registration,feeCode,plate}});
      setFirstPlate(plate);setRevision(n=>n+1);
    }catch(e){setError(e instanceof Error?e.message:'首车认定失败');}finally{setSaving(false);}
  }
  async function submit(){
    if(!inventory||inventoryKey!==inputsKey||pending||saving)return;
    setSaving(true);setError('');setMessage('');
    try{
      const amountCents=inventory.reduce((sum,b)=>sum+b.collectCents,0);
      const key=JSON.stringify([houseId,feeCode,registration,plate,first,months,special?paid:null,amountCents]);
      let requestKey=sessionStorage.getItem('parking-request:'+key);
      if(!requestKey){requestKey=crypto.randomUUID();sessionStorage.setItem('parking-request:'+key,requestKey);}
      let row=await request<{id:string;state:string;parking_paid?:boolean;last_error?:string;bills?:{billId:string;action:string}[]}>({method:'POST',url:'/fees/mis/parking/requests',
        data:{houseId,feeCode,registrationId:registration,plate,first,months,...(special?{paidMonths:Number(paid)}:{}),amountCents,requestKey}});
      // 只读跟踪原申请，生成排队时不重发 POST。
      for(let attempt=0;alive.current&&row.state==='queued'&&attempt<12;attempt++){
        setMessage('正在等待一通 MIS 生成应收，尚未收款…');
        await new Promise(resolve=>setTimeout(resolve,1500));
        if(!alive.current)return;
        const rows:typeof row[]=await request({url:'/fees/mis/parking/requests',query:{id:row.id},timeout:6000});
        row=rows.find(r=>r.id===row.id)??row;
      }
      if(!alive.current)return;
      if(row.id&&row.state!=='queued')sessionStorage.removeItem('parking-request:'+key);
      if(row.state==='quote_changed'){
        setInventory(null);setRevision(n=>n+1);
        setMessage(row.last_error||'缴费状态已变化，请重新核对剩余月份和金额');
      }else if(row.state==='ready'){setOpen(false);setMessage(row.parking_paid?'已有停车收款，请核对一通 MIS，不要再次收款。':'应收已生成，尚未收款。请核对下方账单后收款。');onGenerated?.((row.bills||[]).filter(b=>b.action==='reuse').map(b=>b.billId),plate);}
      else setMessage(row.state==='review'?'历史申请仍待审批，请核对原申请 #'+row.id:'申请 #'+row.id+' 已登记，请在办理记录查看执行结果');
    } catch(e){setError(e instanceof Error?e.message:'提交未确认，请核对原办理记录');}finally{setSaving(false);}
  }
  function quantity(value:string){
    setCount(value);setEnd(value&&Number(value)>=1?monthText(monthIndex(first)+Number(value)-1):'');
  }
  const [page,setPage]=useState(1),[size,setSize]=useState(10);
  useEffect(()=>setPage(1),[inputsKey,open]);
  return <section className="parking-ledger">
    <button type="button" className="btn counter-generate" disabled={binding||saving} aria-expanded={open} onClick={()=>{setOpen(!open);setSpecial(false);setPaid('');setMessage('')}}><Icon name="clipboard" size={18}/>{open?'收起车位账单':'生成应收'}<Icon name="chev" size={14}/></button>
    {!open&&message&&<p role="status">{message}</p>}
    {open&&<div className="card pl-panel"><h3><Icon name="car" size={19}/> {feeCode==='04'?'泊位费':'停车管理费'}续费</h3><p>此处只生成应收，不收款、不续期。生成后自动查询账单。</p>
      <div className="pl-options">
        <label><input type="checkbox" disabled={saving} checked={special} onChange={e=>{setMessage('');setPaid('');setSpecial(e.target.checked)}}/>调整实收月数</label>
        <span>{special?'填写实际收费月数。按结束月倒推计费，生成应收时记录本次调整。':'需要减免月份时勾选。已收款请先核对原单。'}</span>
      </div><div className="pl-fields">
      <label>MIS 车位 <select value={registration} disabled={binding||saving} onChange={e=>{setMessage('');setPaid('');setRegistration(e.target.value);setPlate(rows.find(r=>r.registrationId===e.target.value)?.boundPlate||'');setBindingError('')}}><option value="">请选择车位</option>{rows.map(r=><option key={r.registrationId} value={r.registrationId}>{r.officeCode} 项目 · {r.garageCode} 车库 · {r.spaceNo} 号车位{r.registeredPlate?.trim()?' · '+r.registeredPlate.trim().toUpperCase():''}</option>)}</select></label>
      {lookupError&&<span role="alert">{lookupError}</span>}
      <label>本户车牌 <select value={plate} disabled={!registration||binding||saving} onChange={e=>void bindPlate(e.target.value)}>
        <option value="">{registration?'请选择车牌':'请先选择车位'}</option>
        {Array.from(candidates,([key,v])=><option key={key} value={v.plateNo}>
          {v.plateNo}{key===misPlate?' · MIS 登记':''}{v.plateNo===bound?' · 已绑定':''}{v.validUntil?' · 当前截止 '+v.validUntil:''}
        </option>)}
      </select></label>
      </div>{binding&&<span role="status">正在保存车位绑定…</span>}{bindingError&&<span role="alert">{bindingError}</span>}
      {selected&&misPlate&&bound&&bound.trim().toUpperCase()!==misPlate&&<span role="alert">MIS 登记 {misPlate}，PMS 已绑定 {bound}。请核对后再办理，选择其他车牌将更新绑定。</span>}
      {selected&&!candidates.size&&<span role="status">此车位未登记车牌，也未查到本户车辆。请核对车位登记。</span>}
      {selected&&misPlate&&!bound&&<span role="status">MIS 登记车牌 {misPlate}，选择车牌后保存本车位绑定。</span>}
      {vehicle&&registration&&<>
        <div className="pl-options">{!firstPlate&&<button type="button" className="btn sm" disabled={saving} onClick={()=>void designate()}>认定 {plate} 为本户第一辆车</button>}
        {firstPlate&&<span>本户首车 · {firstPlate}</span>}
        {special&&(!Number.isInteger(Number(paid))||Number(paid)<1||Number(paid)>months)&&<span role="alert" id="pl-paid-error">实收月数应为 1 至 {months} 的整数。</span>}
        {special&&<label>实收月数 <input type="number" placeholder="请填写" aria-invalid={!Number.isInteger(Number(paid))||Number(paid)<1||Number(paid)>months} aria-describedby="pl-paid-error" min={1} max={months} step={1} value={paid} onChange={e=>setPaid(e.target.value)}/></label>}

        </div><h4><Icon name="today" size={17}/> 续费期限</h4><div className="pl-term"><label>续费月数 <input type="number" min="1" max="60" value={count} onChange={e=>quantity(e.target.value)}/></label>
        <div className="pl-presets">{[1,3,6,12].map(n=><button className="btn sm" key={n} aria-pressed={months===n} onClick={()=>quantity(String(n))}>{n}个月</button>)}<button className="btn sm" aria-label="减少一个月" disabled={months<=1} onClick={()=>quantity(String(months-1))}>−</button><button className="btn sm" aria-label="增加一个月" disabled={months>=60} onClick={()=>quantity(String(months+1))}>＋</button></div>
        <label>开始月份 <input inputMode="numeric" maxLength={6} value={first} onChange={e=>{setFirst(e.target.value);setEnd(monthText(monthIndex(e.target.value)+months-1))}}/></label>
        <label>结束月份 <input inputMode="numeric" maxLength={6} value={end} onChange={e=>{setEnd(e.target.value);const n=monthIndex(e.target.value)-monthIndex(first)+1;setCount(Number.isFinite(n)?String(n):'')}}/></label>
        </div>{!valid&&<span role="alert">请用六位年月填写起止月份，范围为 1 至 60 个月。</span>}
        {pending&&<span role="status">正在核对 MIS 账单…</span>}{error&&<span role="alert">{error}</span>}
        {inventory&&<><h4>逐月账单</h4><table className="pl-table"><thead><tr><th>年月</th><th>账单状态</th><th>待收金额</th></tr></thead><tbody>{inventory.slice((page-1)*size,page*size).map(row=><tr key={row.period}><td>{row.period}</td><td><span className={'pl-status pl-'+row.action}>{{paid:'已缴',reuse:'已有应收',create:'尚未生成'}[row.action]}</span></td><td>{money(row.collectCents/100)}</td></tr>)}</tbody></table>{inventory.length>10&&<nav className="pl-pager" aria-label="逐月账单分页"><label>每页 <select value={size} onChange={e=>{setPage(1);setSize(Number(e.target.value))}}>{[10,50,100].map(n=><option key={n}>{n}</option>)}</select> 条</label><button className="btn sm" disabled={page===1} onClick={()=>setPage(page-1)}>上一页</button><span>{page} / {Math.ceil(inventory.length/size)}</span><button className="btn sm" disabled={page*size>=inventory.length} onClick={()=>setPage(page+1)}>下一页</button></nav>}</>}
        {inventory&&inventory.every(b=>b.action==='paid')&&<p role="status">所选计费月份已缴清，不必再收款。</p>}
        {inventory&&special&&<p>续期 {months} 个月，按末尾 {paid} 个月核对应收。已缴月份不重复收费。</p>}
        {inventory&&<div className="pl-total"><div><small>本次待收</small><strong>{money(inventory.reduce((sum,b)=>sum+b.collectCents,0)/100)}</strong></div><div><small>车牌续至</small><b>{dayjs(end+'01').endOf('month').format('YYYY-MM-DD')}</b></div>
          {cover.length>0&&<span>PMS 覆盖月份 {cover[0]}–{cover.at(-1)}</span>}
          <button type="button" className="btn p" disabled={saving||pending||inventoryKey!==inputsKey||inventory.every(b=>b.action==='paid')} onClick={()=>void submit()}>{saving?'正在生成…':'生成应收'}</button></div>}
        {message&&<span role="status">{message}</span>}
      </>}
    </div>}
  </section>
}
