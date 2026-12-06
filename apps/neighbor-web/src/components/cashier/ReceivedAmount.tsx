import { useLayoutEffect, useState } from 'react';
import { money } from '@/lib/format';
export default function ReceivedAmount({due,onValid}:{due:number;onValid:(valid:boolean)=>void}){
  const [value,setValue]=useState(() => (due / 100).toFixed(2));
  const match=/^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(value);
  const change=match?Number(match[1])*100+Number((match[2]||'').padEnd(2,'0'))-due:null;
  const valid = change !== null && change >= 0;
  useLayoutEffect(() => { onValid(valid); }, [onValid, valid]);
  return <div style={{display:'grid',gridTemplateColumns:'minmax(0,1fr)',minWidth:0,width:'100%',gap:8,marginBlock:12}}>
    <label style={{display:'flex',alignItems:'center',justifyContent:'space-between'}}>收款（元）
      <input inputMode="decimal" value={value} placeholder="0.00" style={{width:'60%',minWidth:0,maxWidth:'60%',boxSizing:'border-box',textAlign:'right',fontSize:28,fontWeight:700,color:'#b42332'}}
        onChange={e => setValue(e.target.value)}/>
    </label>
    <div aria-live="polite" style={{display:'flex',justifyContent:'space-between'}}>找零（元）
      <b style={{fontSize:24,color:change!==null&&change<0?'#b42332':'#167044'}}>{change===null?'—':money(change/100)}{change!==null&&change<0?' · 不足':''}</b>
    </div>
  </div>;
}
