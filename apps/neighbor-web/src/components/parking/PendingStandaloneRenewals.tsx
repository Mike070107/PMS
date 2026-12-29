import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { request } from '@pms/api-client';
import { freshParkingQuery } from '@/lib/parking-ops';
import { can } from '@/lib/perm';

interface Renewal {
  operatorName?:string;
  id:number; database:'parking1'|'parking2'|'deliyun'; plate:string; endDate:string; status:string;
  error:string|null;downloadId:number|null;downloadStatus:string|null;downloadError:string|null;
}
const names={parking1:'一期旧库',parking2:'二期旧库',deliyun:'人防车库'};
export default function PendingStandaloneRenewals({onVisible}:{onVisible:(visible:number|null)=>void}){
  const [rows,setRows]=useState<Renewal[]>([]),[rev,refresh]=useState(0),[busy,setBusy]=useState(0);
  const [error,setError]=useState(''),[message,setMessage]=useState(''),[page,setPage]=useState(1),[size,setSize]=useState(10);
  useEffect(()=>{
    let active=true;
    request<Renewal[]>({url:'/access-card-issuance/parking/pending-renewals'}).then(data=>{
      if(active){setRows(data);onVisible(data.length);setError('');setPage(p=>Math.min(p,Math.max(1,Math.ceil(data.length/size))));}
    }).catch(e=>{if(active){setError(e.message || '续期原单读取失败');onVisible(null);}});
    const timer=setTimeout(()=>refresh(n=>n+1),15000);
    return ()=>{active=false;clearTimeout(timer);};
  },[rev,onVisible,size]);
  async function resume(row:Renewal){
    setBusy(row.id);setMessage('');
    try{
      const query=row.database==='deliyun'?null:await freshParkingQuery(row.plate);
      const result=await request<{message:string}>({method:'POST',url:'/access-card-issuance/parking/pending-renewals/'+row.id+'/continue',data:{queryId:query?.id}});
      setMessage(result.message);refresh(n=>n+1);
    }catch(e){setMessage(e instanceof Error?e.message:'请刷新原任务回执');}finally{setBusy(0);}
  }
  if(!rows.length&&!error&&!message)return null;
  return <section className="card" aria-label="车辆档案续期待办" style={{padding:16,marginBottom:12}}>
    <h2 className="secTitle">车辆档案续期</h2>
    {error&&<p role="alert">{error} <button className="btn sm" onClick={()=>refresh(n=>n+1)}>重新读取</button></p>}
    {rows.slice((page-1)*size,page*size).map(row=><div className="pendRow" key={row.id}><div className="pm">
      <b>{row.plate} · {names[row.database]}</b><small>操作人 {row.operatorName||'未记录'}</small><p>原续期任务 #{row.id} · 目标到期日 {row.endDate}</p>
      {row.downloadId&&<p>设备任务 #{row.downloadId} · {row.downloadStatus==='completed'?'等待核对回执':row.downloadStatus==='failed'?'需要核对通道':'等待逐机回执'}</p>}
      <small>{row.downloadError||row.error||(row.status==='running'?'现场正在执行，等待回执。':'请刷新原任务，核对车辆的到期日。')}</small>
      <Link to={'/vehicles?plate='+encodeURIComponent(row.plate)}>核对 / 修改车辆档案</Link>
    </div>{can('business','edit')&&!['pending','running'].includes(row.status)&&<button className="btn sm" disabled={!!busy} onClick={()=>void resume(row)}>核对原单并继续</button>}
    <button className="btn sm" onClick={()=>refresh(n=>n+1)}>刷新回执</button></div>)}
    {message&&<p role="status">{message}</p>}
    {rows.length>10&&<div><button disabled={page===1} onClick={()=>setPage(page-1)}>上一页</button> {page} / {Math.ceil(rows.length/size)} <button disabled={page*size>=rows.length} onClick={()=>setPage(page+1)}>下一页</button> <label>每页 <select value={size} onChange={e=>{setSize(Number(e.target.value));setPage(1);}}>{[10,50,100].map(n=><option key={n}>{n}</option>)}</select> 条</label></div>}
  </section>;
}
