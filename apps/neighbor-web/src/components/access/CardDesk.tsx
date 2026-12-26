import {useEffect,useId,useMemo,useState} from 'react';
import {request} from '@pms/api-client';
import type {AccessCardReadiness} from '@pms/api-client/src/endpoints/access-card-issuance';
import Icon from '@/components/Icon';
import {CardMark,WorkstationField} from './IssuanceFields';
import {cardWorkstations} from './card-workstations';
import './card-desk.css';

type Office={id:number;name:string;communityId:number;communities:number[]};
type DeskRecord={id:number;communityId:number;personName:string;roomLabel:string;issuedAt?:string;icCardNo:string;wgCardNo:string};
type Job={id:string;uid?:string;station:string;stage:string;cancelling?:boolean;fault?:string;
  card?:{record?:DeskRecord;source:string;issuedAt:string;personName:string;icNo:number;phase2:boolean};
  targets?:Array<{buildingNo:string}>;events?:Array<{at:string;stage:string;ok:boolean|null}>};
type Pref={station:string|null;pending:Job[]};
const titles:Record<string,string>={scan:'正在读取实卡',lookup:'正在核对捷顺登记',permissions:'正在查询楼栋权限',
  verify:'正在复核原登记',reset:'正在恢复实卡并回读，请勿移卡',revoke:'正在撤销原楼栋权限',remove:'正在清除捷顺和 PMS 卡号登记',
  done:'注销完成，可重新发卡',unknown:'未查到发卡登记',ready:'已查到发卡登记'};
const steps:Record<string,string>={verify:'复核原登记',reset:'恢复实卡',revoke:'撤销楼栋权限',remove:'解除卡号登记'};
const send=<T,>(op:string,data:object)=>request<T>({method:'POST',url:'/access-card-issuance/desk/'+op,data});
export const readerDefaults=(communityId:number)=>send<Pref>('settings',{communityId});
const message=(e:unknown)=>e instanceof Error?e.message:'请求未完成，请重试';
type Props={renderRecord:(row:DeskRecord)=>React.ReactNode;communityId?:number;readiness:AccessCardReadiness|null;refresh:()=>void;changed:()=>void;editable:boolean;error:string};

export default function CardDesk(props:Props){
  const [offices,setOffices]=useState<Office[]>([]);
  const [choice,choose]=useState(0);
  const [error,setError]=useState('');
  const [revision,reload]=useState(0);
  useEffect(()=>{
    let active=true;
    send<Office[]>('offices',{}).then(rows=>{if(active){setOffices(rows);setError('')}}).catch(e=>{if(active)setError(message(e))});
    return ()=>{active=false};
  },[revision]);
  const current=props.communityId?offices.find(o=>o.communities.includes(props.communityId!)):
    offices.find(o=>o.id===choice)??(offices.length===1?offices[0]:undefined);
  return <section className="card card-desk" aria-label="门禁卡查询与注销">
    <div className="panelHd"><CardMark/><b>门禁卡查询与注销</b>
      {current && (props.communityId||offices.length===1)?<span className="muted">{current.name}</span>:
        !props.communityId&&offices.length>1?<label>物业管理处 <select className="in" value={choice} onChange={e=>choose(Number(e.target.value))}>
          <option value={0}>请选择管理处</option>{offices.map(o=><option key={o.id} value={o.id}>{o.name}</option>)}</select></label>:null}
    </div>
    {error?<div role="alert">{error} <button className="btn" onClick={()=>reload(v=>v+1)}>重试</button></div>:current?
      <DeskForOffice key={current.id} {...props} communityId={current.communityId}/>:
      <div className="muted">{props.communityId?'请核对当前小区的管理处归属':'请选择物业管理处或上方房号，再使用发卡器查卡。'}</div>}
  </section>;
}

function DeskForOffice({renderRecord,communityId,readiness,refresh,changed,editable,error}:Props&{communityId:number}){
  const [pref,setPref]=useState<Pref>({station:null,pending:[]});
  const [chosen,choose]=useState<string|null>(null);
  const [job,setJob]=useState<Job|null>(null);
  const [pending,setPending]=useState(false);
  const [expanded,expand]=useState(false);
  const [confirming,confirm]=useState(false);
  const [failure,fail]=useState('');
  const [reload,bump]=useState(0);
  const actions=useId();
  const stations=useMemo(()=>cardWorkstations(readiness).filter(s=>!s.resourceId).map(s=>{
    const a=readiness?.agents?.find(a=>a.id===s.id);
    if(a?.status==='online' && a.capabilities?.pcscReader){
      if(!(a.capabilities as Record<string,boolean>).cardDesk)return {...s,reason:'请升级助手至 2.6.30 或更高版本'};
      return {id:s.id,name:s.name,reason:undefined};
    }
    return s;
  }),[readiness]);
  const station=stations.find(s=>!s.reason&&s.id===(chosen??pref.station));
  const running=!!job&&!job.fault&&!['ready','done','unknown'].includes(job.stage)&&!failure;
  const locked=pending||running||!!(job?.cancelling&&!job.fault&&job.stage!=='done');
  const reset=()=>{setJob(null);expand(false);confirm(false);fail('')};
  useEffect(()=>{
    let live=true;
    readerDefaults(communityId).then(r=>{if(live)setPref(r)}).catch(e=>{if(live)fail(message(e))});
    return ()=>{live=false};
  },[communityId,reload]);
  const get=async(op:string,id=job?.id)=>{
    if(pending)return;
    setPending(true);fail('');expand(false);confirm(false);
    if(op==='scan')setJob(null);
    try{
      const data={communityId,station:station?.id,id,uid:job?.uid};
      if(op==='default'){setPref(await send<Pref>(op,data));return}
      const next=await send<Job>(op,data);
      setJob(next);
      if(next.cancelling||next.stage==='done')bump(v=>v+1);
    }catch(e){fail(message(e));bump(v=>v+1)}
    finally{setPending(false)}
  };
  useEffect(()=>{
    if(!running||!job)return;
    let active=true;
    const timer=setTimeout(async()=>{
      try{
        const next=await send<Job>('status',{communityId,id:job.id});
        if(!active)return;
        setJob(next);
        if(next.stage==='done'){bump(v=>v+1);changed()}
      }catch(e){if(active)fail(message(e))}
    },750);
    return ()=>{active=false;clearTimeout(timer)};
  },[running,job,communityId]);
  const numbers=[...new Set(job?.targets?.map(t=>t.buildingNo))].sort((a,b)=>Number(a)-Number(b));
  const original=job?.card;
  const done=job?.stage==='done';
  const record=job?.stage==='ready' && !job.fault && !job.cancelling ? original?.record : undefined;
  const canCancel=editable&&job?.stage==='ready'&&!job.fault&&!!original?.icNo&&job.station===station?.id;
  return <>
    <div className="desk-reader">
      <WorkstationField label="写卡工作站" stations={stations} selected={station??null} disabled={locked||!editable}
        onSelect={s=>{choose(s?.id??'');reset()}} onRefresh={()=>{refresh();bump(v=>v+1)}}
        hint={error||(!station&&pref.station&&chosen===null?'默认工作站当前不可用，请检查设备或手动选择。':'')}/>
      <button type="button" className="btn" disabled={!editable||locked||!station||pref.station===station.id} onClick={()=>void get('default')}>
        {station&&pref.station===station.id?'管理处默认工作站':'设为管理处默认'}</button>
      <button type="button" className="btn p" disabled={!editable||!station||locked} onClick={()=>void get('scan')}>
        <Icon name="key" size={16}/>{running&&!job?.cancelling?'查询中…':job?'重新查询':'查询'}</button>
    </div>
    {pref.pending.filter(j=>j.id!==job?.id).map(j=><div key={j.id} className="desk-notice">
      卡号 {j.uid} · {steps[j.stage]}待处理 <button className="btn" disabled={locked} onClick={()=>{choose(j.station);void get('status',j.id)}}>查看并继续</button>
    </div>)}
    {failure&&<div className="desk-notice" role="alert">{failure} <button className="btn" disabled={pending} onClick={()=>{if(job)void get('status');else{fail('');bump(v=>v+1);refresh()}}}>刷新结果</button></div>}
    <div className="desk-status" role="status" aria-live="polite">
      {!job?(station?'请将门禁卡放在「'+station.name+'」上，点击查询。':'请选择工作站，再将门禁卡放上读卡器。'):
        job.fault?(steps[job.stage]??'查询')+'未完成。'+job.fault:titles[job.stage]}
      {job?.uid&&!original&&<strong>　IC 卡号 {job.uid}</strong>}
      {job?.fault&&job.cancelling&&<button className="btn" disabled={pending} onClick={()=>void get('retry')}>重试当前步骤</button>}
    </div>
    {record && renderRecord(record)}
    {original&&job&&<div className="desk-result">
      <dl className={record?'desk-summary':undefined}>{[...(record?[]:[['IC 卡号',job.uid],['用户姓名',original.personName],['发卡时间',original.issuedAt?.replace('T',' ').slice(0,19)||'—']]),
        ['发卡来源',original.source],['查卡时已授权楼栋',!original.phase2?'一期无需楼栋授权':done||job.stage==='remove'?'已撤销':job.stage==='permissions'?'待核对':numbers.length?numbers.map(n=>n+'号楼').join('、'):'无']].map(([label,value])=>
        <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {canCancel&&<button className="btn" aria-controls={actions} aria-expanded={expanded} onClick={()=>{expand(!expanded);confirm(false)}}>{expanded?'收起':'注销操作'} <Icon name="chev" size={14}/></button>}
    </div>}
    {job?.stage==='ready'&&!original?.icNo&&<p role="alert">捷顺编号缺失，请核对原登记，暂不能注销。</p>}
    {canCancel&&expanded&&<div className="desk-actions" id={actions}>
      {!confirming?<button className="btn desk-danger" onClick={()=>confirm(true)}>注销</button>:<>
        <div>确认注销 <b>{job?.uid}</b>（{original?.personName}）？请保持原卡在读卡器上。将恢复初始化、撤销原楼栋权限并解除捷顺和 PMS 登记，保留办理及收费历史。</div>
        <button className="btn" autoFocus disabled={pending} onClick={()=>confirm(false)}>取消</button>
        <button className="btn desk-danger" disabled={pending} onClick={()=>void get('cancel')}>确认注销</button>
      </>}
    </div>}
    {job?.cancelling&&<div className="desk-steps">{Object.entries(steps).filter(([s])=>s!=='revoke'||original?.phase2).map(([s,label])=>{
      const ok=job.events?.some(e=>e.stage===s&&e.ok);
      return <span key={s} className={'tag '+(ok?'ok':s===job.stage?'warn':'mute')}>{label} · {ok?'已完成':s===job.stage?(job.fault?'待重试':'执行中'):'待执行'}</span>;
    })}</div>}
  </>;
}
