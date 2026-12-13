import { useEffect, useState } from 'react';
import { Modal } from 'antd';
import { Link } from 'react-router-dom';
import { request } from '@pms/api-client';

type Review = {id:number;status:string;payload:{plate:string;newPlate:string};lastError?:string};
type Step = {id:number;database:string;status:string;verified:boolean;reason?:string|null};
const garage:Record<string,string>={parking1:'一期旧库',parking2:'二期旧库',deliyun:'人防（德立云）',legacy:'旧车库'};
function instruction(step:Step) {
  if(step.verified && step.status==='completed') return '已收到换牌成功回执';
  if(step.status==='review') return '等待经理审核，尚未下发';
  if(step.status==='pending') return '任务已排队，等待现场助手领取';
  if(step.status==='running') return '助手已领取，尚未收到成功回执。请先按新、旧车牌核对车辆档案';
  if(step.status==='not_started') return '尚未生成原人防任务，请先核对前面的旧库任务';
  if(step.status==='missing') return '原任务缺失，请将此任务号交给系统管理员核对记录';
  if(step.status==='cancelled') return '该任务已取消，请核对原申请的审批结果';
  return step.verified ? '已收到旧库回执，请核对 PMS 资料' : '尚无成功回执，请核对下方原因及该车库的车辆档案';
}
function nextStep(row:Review) {
  const reason=row.lastError || '';
  if(row.status==='review') return '核对新旧车牌。新牌有误可在此修改，保存后回到原单审核。';
  if(/车位|绑定/.test(reason)) return '请核对车辆档案中的车位号及绑定关系，修正后点「重新核对原单」。';
  if(/人防|德立云/.test(reason)) return '请在德立云按新、旧牌核对车位和有效期，再查看原人防任务的回执。';
  if(/类别|档位/.test(reason)) return '请核对两块车牌的收费类别，再选择新牌采用的类别。';
  if(/助手|离线|网关/.test(reason)) return '请在现场停车助手确认网关和数据库连接已经恢复，再刷新原单回执。';
  return '先看各车库的回执。已成功的车库无需再次换牌；需要修正车辆资料时，可从下方打开对应车牌。';
}
export default function PlateReviewHandling({row,canEdit,vehicleAccess,choose,onClose,onSaved}:
  {row:Review;canEdit:boolean;vehicleAccess:boolean;choose?:()=>void;onClose:()=>void;onSaved:()=>void}) {
  const [steps,setSteps]=useState<Step[]|null>(null),[loadError,setLoadError]=useState(''),[error,setError]=useState('');
  const [plate,setPlate]=useState(row.payload.newPlate),[invalid,setInvalid]=useState(false),[busy,setBusy]=useState(false),[reload,setReload]=useState(0);
  const url='/access-card-issuance/plate-reviews/'+row.id;
  useEffect(()=>{let active=true;setLoadError('');setSteps(null);
    request<{steps:Step[]}>({url:url+'/steps'}).then(data=>{if(active)setSteps(data.steps);})
      .catch(e=>{if(active)setLoadError(e instanceof Error?e.message:'无法读取原任务，请重试');});
    return ()=>{active=false;};
  },[url,reload]);
  async function submit(action:'revise'|'recheck') {
    if(busy)return;
    if(action==='revise' && !plate.trim()){setInvalid(true);document.getElementById('correct-plate')?.focus();return;}
    setBusy(true);setError('');
    try{await request({method:'POST',url:url+'/'+action,data:action==='revise'?{newPlate:plate,previousPlate:row.payload.newPlate}:{}});
      onSaved();onClose();
    }catch(e){setError(e instanceof Error?e.message:'保存未完成，请重试');if(action==='revise'){setInvalid(true);document.getElementById('correct-plate')?.focus();}}
    finally{setBusy(false);}
  }
  return <Modal open title={'处理换牌单 #'+row.id} onCancel={()=>{if(!busy)onClose();}} footer={null} maskClosable={false}>
    <p><strong>{row.payload.plate} → {row.payload.newPlate}</strong></p>
    {row.lastError && <p role="status">{row.lastError}</p>}
    <p>{nextStep(row)}</p>
    <h4>各车库执行情况</h4>
    {loadError ? <p role="alert">{loadError}</p> : !steps ? <p>正在读取原任务…</p> : steps.map((s,i)=><p key={s.id||i}>
      <strong>{garage[s.database] || s.database}{s.id?' #'+s.id:''}</strong> · {instruction(s)}
      {s.reason && <><br/>{s.reason}</>}
    </p>)}
    <button className="btn sm" onClick={()=>setReload(n=>n+1)}>刷新执行明细</button>
    {vehicleAccess && <p>{[row.payload.plate,row.payload.newPlate].map((v,i)=><Link key={v} className="btn sm" to={'/vehicles?plate='+encodeURIComponent(v)}>{i?'新牌':'旧牌'}车辆档案</Link>)}</p>}
    {canEdit && row.status==='review' && <form onSubmit={e=>{e.preventDefault();void submit('revise');}}>
      <label htmlFor="correct-plate">更正新车牌</label>
      <input id="correct-plate" value={plate} aria-invalid={invalid} aria-describedby={invalid?'correct-plate-error':undefined} onChange={e=>{setPlate(e.target.value);setInvalid(false);setError('');}}/>
      {invalid && <p id="correct-plate-error" role="alert">{error || '请填写完整的新车牌'}</p>}
      <button className="btn sm p" disabled={busy || plate===row.payload.newPlate}>保存新车牌</button>
    </form>}
    {choose && <button className="btn sm p" onClick={choose}>选择收费类别</button>}
    {canEdit && row.status==='failed' && !choose && steps?.every(s=>s.verified || s.database==='deliyun') &&
      <button className="btn sm p" disabled={busy} onClick={()=>void submit('recheck')}>重新核对原单</button>}
    {!canEdit && <p>此单的修改和审核由有收费审核权限的人员办理。</p>}
    {error && !invalid && <p role="alert">{error}</p>}
  </Modal>;
}
