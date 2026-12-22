import {useId} from 'react';
import Icon from '@/components/Icon';
import type {AccessCardReadiness} from '@pms/api-client/src/endpoints/access-card-issuance';
import {workstationKey, type CardWorkstation} from './card-workstations';
import './issuance-fields.css';

export function CardMark(){
  return <svg className="issue-mark" width="48" height="36" viewBox="0 0 48 36" fill="none" aria-hidden="true">
    <rect x="1" y="2" width="46" height="32" rx="6" fill="currentColor"/>
    <path d="M1 25Q14 16 27 24T47 23V28Q47 34 41 34H7Q1 34 1 28Z" fill="#fff" opacity=".12"/>
    <rect x="8" y="10" width="11" height="8" rx="2" fill="#F4D598"/>
    <path d="M8 14H19M13.5 10V18" stroke="#BD995A"/>
    <path d="M29 13Q32 16 29 19M33 10Q38 16 33 22M37 7Q44 16 37 25M8 25H19" stroke="white" strokeWidth="1.9" strokeLinecap="round"/>
  </svg>;
}

export function CardQuantity({value,onChange,disabled}:{value:number;onChange:(n:number)=>void;disabled:boolean}){
  return <div className="issue-qty" role="group" aria-label="发卡张数">
    <span className="issue-caption">发卡张数</span>
    <div className="issue-step">
      <button type="button" aria-label="减少发卡张数" disabled={disabled||value<=1} onClick={()=>onChange(value-1)}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M1 8H15" stroke="currentColor" strokeWidth="1.8"/></svg>
      </button>
      <output aria-live="polite">{value} 张</output>
      <button type="button" aria-label="增加发卡张数" disabled={disabled||value>=6} onClick={()=>onChange(value+1)}><Icon name="plus" size={16}/></button>
    </div>
  </div>;
}

export function readerHint(data: AccessCardReadiness | null){
  if (!data) return '正在读取发卡电脑…';
  return '暂无就绪的发卡电脑。请在现场助手绑定发卡器后刷新。';
}

export function WorkstationField({label,stations,selected,disabled,onSelect,onRefresh,pending=false,hint}:{
  label:string;stations:CardWorkstation[];selected:CardWorkstation|null;disabled:boolean;
  onSelect:(s:CardWorkstation|null)=>void;onRefresh:()=>void;pending?:boolean;hint:string;
}){
  const id=useId();
  const blocked=stations.filter(s=>s.reason);
  const available=stations.length-blocked.length;
  const ready=stations.find(s=>!s.reason&&selected&&workstationKey(s)===workstationKey(selected));
  const status=pending?'正在刷新':ready?'已就绪':available?available+' 台可用':stations.length?'暂无可用设备':'';
  return <div className="issue-reader">
    <div className="issue-label"><label className="issue-caption" htmlFor={id}>{label}</label>
      <span className={'issue-state'+(!pending&&available?' ready':'')} role="status">{status}</span>
    </div>
    <div className="issue-reader-row">
      <div className="issue-choose">
        <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round"><rect x="2" y="3" width="20" height="14" rx="2.5"/><path d="M8 21h8M12 17v4"/></svg>
        <select className="in" id={id} aria-label={label} required disabled={disabled||!stations.length} title={ready?.name}
          aria-describedby={hint||blocked.length?id+'-hint':undefined} value={ready ? workstationKey(ready) : ''}
          onChange={e=>onSelect(stations.find(s=>!s.reason&&workstationKey(s)===e.target.value)??null)}>
          <option value="">{available?(label==='发卡电脑'?'请选择已绑定发卡器的电脑':'请选择实际写卡工作站'):pending?'正在查询…':stations.length?'查看已绑定设备及原因':'暂无可用设备'}</option>
          {stations.map(s=><option key={workstationKey(s)} value={workstationKey(s)} disabled={!!s.reason}>{s.name}{s.reason?' · '+s.reason:''}</option>)}
        </select>
        <Icon name="chev" size={15}/>
      </div>
      <button className="btn" type="button" disabled={disabled||pending} onClick={onRefresh}><Icon name="refresh" size={16}/>刷新</button>
    </div>
    {(hint||blocked.length>0)&&<div className="issue-hint" role="status" id={id+'-hint'}>
      {hint}
      {blocked.map(s=><div key={workstationKey(s)} className="issue-unavailable">
        <strong>{s.name} · {s.reason}</strong>
        {!available && <div>{s.action}</div>}
      </div>)}
    </div>}
  </div>;
}
