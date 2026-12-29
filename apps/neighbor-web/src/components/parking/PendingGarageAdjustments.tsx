import { useEffect, useState } from 'react';
import { Modal } from 'antd';
import { Link } from 'react-router-dom';
import { accessCardIssuance, request } from '@pms/api-client';
import { freshParkingQuery } from '@/lib/parking-ops';
import { can } from '@/lib/perm';

interface GarageCase {
  operatorName?:string;id:number;plate:string;legacyId:number|null;legacyStatus:string|null;civilId:number|null;civilStatus:string|null;
  billingDb?:string;billingId?:number;billingStatus?:string;billingError?:string;billingClass?:string;
  legacyError:string|null;civilError:string|null;room:string|null;space:string|null;endDate:string|null;authorized:string|null;
}
const stages:Record<string,string>={completed:'已收到成功回执',running:'正在执行，等待回执',pending:'已排队，等待助手领取',failed:'需要核对'};
function instruction(row:GarageCase) {
  const error=row.legacyError || row.civilError || '';
  if(row.legacyStatus==='failed') return /住户|Owner|房号/i.test(error)?'核对旧库车辆关联的住户及房号；修正后仅继续原旧库任务。':'先核对旧库的车牌、车辆记录和所选授权，再继续原任务。';
  if(row.billingDb && row.legacyStatus==='completed' && (!row.civilId || row.civilStatus==='completed') && (row.civilId || !row.space)) return '车辆授权已回读，请核对原房号和产权车收费档位，再继续档位同步。';
  if(row.civilStatus==='failed') {
    if(/重复人员|住户|人员/.test(error))return '核对人防的所属人员、房号和有效期。有同房号重复人员时，先在德立云确认正确人员。';
    if(/车位|卡号/.test(error))return '核对人防档案中的车位号，必要时修改下方车位，再核对原人防任务。';
    if(/有效期|日期/.test(error))return '核对原单和人防当前截止日。继续办理会保留后续续期取得的更晚日期。';
    return '先对照人防当前档案和原单，再继续人防步骤。';
  }
  if(row.legacyStatus==='completed'&&!row.civilId)return '原单选择了人防，旧库已完成。请核对房号、车位后继续人防步骤。';
  return '任务已发出，请刷新原任务回执。现场助手长时间没有响应时，到设备管理检查网关。';
}
export default function PendingGarageAdjustments({onVisible}:{onVisible:(visible:number|null)=>void}){
  const [rows,setRows]=useState<GarageCase[]>([]),[id,setId]=useState<number|null>(null),[rev,setRev]=useState(0);
  const [room,setRoom]=useState(''),[space,setSpace]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[msg,setMsg]=useState('');
  const [loadError,setLoadError]=useState(''),[page,setPage]=useState(1),[size,setSize]=useState(10);
  const [live,setLive]=useState(''),[liveReady,setLiveReady]=useState(false);
  const [cloudMissing,setCloudMissing]=useState(false);
  const row=rows.find(x=>x.id===id);
  useEffect(()=>{let yes=true;
    request<GarageCase[]>({url:'/access-card-issuance/parking/pending-garages'}).then(r=>{if(!Array.isArray(r))throw new Error('授权待办返回格式错误，请刷新');if(yes){onVisible(r.length);setRows(r);setLoadError('');setPage(p=>Math.min(p,Math.max(1,Math.ceil(r.length/size))));}})
      .catch(e=>{if(yes){onVisible(null);setLoadError(e.message || '授权任务读取失败');}});
    const timer=setTimeout(()=>setRev(n=>n+1),15000);
    return()=>{yes=false;clearTimeout(timer);};
  },[rev,size,onVisible]);
  const billingStage=!!row?.billingDb && row.legacyStatus==='completed' && (row.civilStatus==='completed'||(!row.civilId&&!row.space));
  const cloudStage=!billingStage && !!row && (!row.legacyId || row.legacyStatus==='completed');
  useEffect(()=>{let active=true; setLiveReady(false);setLive('');
    if(!row || !cloudStage)return;
    accessCardIssuance.deliyunVehiclesByPlate(row.plate).then(r=>{if(active){
      setLive(r.rows.length?r.rows.map(v=>[v.civilDefenseAuthorized?'已授权':'未授权',v.ownerName||'未登记房号',v.parkingSpace||v.cardNo||'未登记车位','到期 '+(v.endDate||'未知')].join(' · ')).join('；'):'未查到此车牌');
      setCloudMissing(r.rows.length===0);setLiveReady(r.rows.length<=1);
    }}).catch(e=>{if(active)setLive('读取人防失败：'+e.message);});
    return()=>{active=false;};
  },[id,cloudStage,row?.plate,rev]);
  if(!rows.length && !loadError && !msg)return null;
  const open=(r:GarageCase)=>{setRoom(r.room||'');setSpace(r.space||'');setId(r.id);setError('');};
  const canContinue=row && can('business','edit') && (billingStage?(!row.billingId || row.billingStatus==='failed'):cloudStage?(liveReady && (!row.civilId || row.civilStatus==='failed')):row.legacyStatus==='failed');
  return <section className="card" style={{padding:16,marginBottom:12}} aria-label="车库授权待办"><h2 className="secTitle">调整车库授权</h2>
    {loadError && <p role="alert">{loadError} <button className="btn sm" onClick={()=>setRev(n=>n+1)}>重新读取</button></p>}
    {msg && <p role="status">{msg}</p>}
    {rows.slice((page-1)*size,page*size).map(r=><div className="pendRow" key={r.id}><div className="pm"><b>{r.plate}</b><small>操作人 {r.operatorName||'未记录'}</small>
      {r.legacyId && <p>旧库 #{r.legacyId} · {stages[r.legacyStatus!]||r.legacyStatus}</p>}
      {(r.civilId || r.legacyStatus==='completed') && <p>人防{r.civilId?' #'+r.civilId:''} · {stages[r.civilStatus!]||'待办理'}</p>}
      {r.billingDb && <p>{r.billingDb==='parking1'?'一期':'二期'}收费档位 {r.billingId?'#'+r.billingId:''} · {stages[r.billingStatus!]||'待同步'} {r.billingError}</p>}
      <small>{r.legacyError || r.civilError}</small><p>{instruction(r)}</p></div>
      <button className="btn sm" onClick={()=>open(r)}>查看 / 继续授权</button></div>)}
    {rows.length>10 && <p><button disabled={page===1} onClick={()=>setPage(page-1)}>上一页</button> {page} / {Math.ceil(rows.length/size)} <button disabled={page*size>=rows.length} onClick={()=>setPage(page+1)}>下一页</button> <label>每页 <select value={size} onChange={e=>{setSize(Number(e.target.value));setPage(1);}}>{[10,50,100].map(n=><option key={n}>{n}</option>)}</select> 条</label></p>}
    {row && <Modal open title={'处理车库授权 · '+row.plate} onCancel={()=>{if(!busy)setId(null);}} footer={null}>
      <p>{instruction(row)}</p>{cloudStage && <p>人防当前档案：{live || '正在读取…'}</p>}
      {row.endDate && <p>原单到期日：{row.endDate}</p>}
      <label>住户房号 <input value={room} disabled={billingStage || busy || !canContinue} onChange={e=>setRoom(e.target.value)}/></label>
      {cloudStage && row.authorized!=='false' && <p><label>人防车位号 <input value={space} disabled={busy || !canContinue} onChange={e=>setSpace(e.target.value)}/></label></p>}
      <p><Link to={'/vehicles?plate='+encodeURIComponent(row.plate)}>打开这辆车的档案</Link> · <Link to="/devices">检查现场网关</Link></p>
      {error && <p role="alert">{error}</p>}
      <button className="btn sm" disabled={busy} onClick={()=>setRev(n=>n+1)}>刷新回执</button>
      {canContinue && <button className="btn sm p" disabled={busy} onClick={async()=>{
        setBusy(true);setError('');try{
          const needsQuery=row.legacyId && (!cloudStage || !row.civilId || (cloudMissing && row.authorized!=='false'));
          const query=needsQuery ? await freshParkingQuery(row.plate):null;
          const result=await request<{message:string}>({url:'/access-card-issuance/parking/pending-garages/'+row.id+'/continue',method:'POST',data:{room,space,queryId:query?.id}});
          setMsg(result.message);setId(null);setRev(n=>n+1);
        }catch(e){setError(e instanceof Error?e.message:'未收到续办结果，请先刷新原任务回执');}finally{setBusy(false);}
      }}>{busy?'正在核对原单…':billingStage?'继续收费档位同步':cloudStage?'仅继续人防步骤':'继续原旧库任务'}</button>}
    </Modal>}
  </section>;
}
