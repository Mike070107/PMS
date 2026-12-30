import '@/styles/counter-fields.css';
import { useId, useLayoutEffect, useState } from 'react';
import { money } from '@/lib/format';
export default function ReceivedAmount({due,onValid,onEdit}:{due:number;onEdit?:()=>void;onValid:(valid:boolean)=>void}){
  const hint=useId();
  const [value,setValue]=useState(() => (due / 100).toFixed(2));
  const match=/^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(value);
  const change=match?Number(match[1])*100+Number((match[2]||'').padEnd(2,'0'))-due:null;
  const valid = change !== null && change >= 0;
  useLayoutEffect(() => { onValid(valid); }, [onValid, valid]);
  return <div className="cash-received">
    <label>收款（元）
      <input className="in" inputMode="decimal" value={value} placeholder="0.00" aria-invalid={!valid} aria-describedby={hint}
        onChange={e => {onEdit?.();setValue(e.target.value)}}/>
    </label>
    <div aria-live="polite" id={hint} className={valid?'':'short'}>
      {change===null?'请输入有效金额，最多两位小数':change<0?'还差（元）':'找零（元）'}
      {change!==null&&<b>{money(Math.abs(change)/100)}</b>}
    </div>
  </div>;
}
