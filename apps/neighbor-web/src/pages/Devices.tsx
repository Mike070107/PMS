import IntegrationRegistration from '@/components/access/IntegrationRegistration';
import { useCallback, useEffect, useRef, useState } from 'react';
import { PrinterContext, type Inventory } from '@/components/access/ReceiptPrinters';
import { useSession, auth } from '@/lib/auth';
import { can } from '@/lib/perm';
import { accessCardIssuance, request } from '@pms/api-client';
import type { AccessCardReadiness } from '@pms/api-client/src/endpoints/access-card-issuance';
import { Pagination } from 'antd';
import './Devices.css';
import { Loading, ErrorNote, toast } from '@/components/ui';
import { ago } from '@/lib/format';
import Icon from '@/components/Icon';
import type { IconName } from '@/components/Icon';
import ToneIcon from '@/components/ToneIcon';

const KIND: Record<string, { label: string; icon: IconName }> = {
  issuer: { label: '发卡器助手', icon: 'key' },
  access_gateway: { label: '门禁网关', icon: 'cpu' },
  legacy_sync: { label: '旧库同步', icon: 'refresh' },
  parking_gateway: { label: '停车网关', icon: 'car' },
};
const STATUS: Record<string, { text: string; tone: string; tag: string }> = {
  online: { text: '正常', tone: 'green', tag: 'ok' },
  degraded: { text: '部分可用', tone: 'amber', tag: 'warn' },
  offline: { text: '离线', tone: 'red', tag: 'dang' },
};
const FEATURES: Array<[keyof AccessCardReadiness['features'], string]> = [
  ['cardWrite', '写卡'], ['legacyDbWrite', '旧门禁库写入'], ['accessDbWrite', '新门禁库写入'],
  ['parkingDbRead', '停车库读取'], ['parkingDbWrite', '停车库写入'], ['controllerUpload', '控制器下发'],
];

/**
 * 系统与设备（卡片式，对齐新设计）：现场助手 / 库连接 / 控制器状态集中一页。
 * 能力状态来自 /access-card-issuance/readiness；注册管理经独立鉴权入口，业务写入仍在正式业务页。
 */
export default function Devices() {
  const { access } = useSession();
  const allowed = !!(can('business','edit') && access?.scopeAll && access.isTenantAdmin);
  return <DevicePanel key={JSON.stringify(auth.captureIdentity())+allowed} allowed={allowed} />;
}

function DevicePanel({allowed}:{allowed:boolean}) {
  const [inventory,setInventory] = useState<Inventory>();
  const [printerError,setPrinterError] = useState('');
  const loadPrinters = useCallback(async () => {
    if (!allowed) return;
    try {
      const value=await request<Inventory>({url:'/receipt-printers/manage'});
      setInventory(value);
      setPrinterError('');
    } catch {
      setInventory(undefined);
      setPrinterError('无法获取打印助手状态，请刷新重试');
    }
  },[allowed]);
  useEffect(()=>{
    if(!allowed) return;
    let stopped=false;
    let timer:number;
    const tick=async()=>{
      if(!document.hidden) await loadPrinters();
      if(!stopped) timer=window.setTimeout(tick,15000);
    };
    void tick();
    return ()=>{ stopped=true; window.clearTimeout(timer); };
  },[allowed,loadPrinters]);
  const printers = inventory?.printers ?? [];
  const pending = inventory?.pendingHosts ?? [];
  const printerRows = <>
    {printerError && <ErrorNote>{printerError}</ErrorNote>}
    {printers.map(p=>{
      const expired=!p.bound && p.expires_at && Date.parse(p.expires_at)<=Date.now();
      const state=!p.bound ? (expired?'绑定码已过期':'待配对') : p.online?'在线':p.seen_at?'离线':'等待首次连接';
      return <div key={p.id} className="lrow" style={{height:'auto',alignItems:'flex-start'}} data-printer-status={p.id}>
        <div className={'li ic '+(p.online?'green':p.bound?'red':'amber')}><Icon name="receipt"/></div>
        <div className="lt" style={{minWidth:0,overflowWrap:'anywhere'}}>
          <b style={{whiteSpace:'normal'}}>{p.name} <span className={'tag '+(p.online?'ok':p.bound?'dang':'warn')}>{state}</span></b>
          <small style={{whiteSpace:'normal',display:'block'}}>小票打印助手 · {[p.host_name,p.queue_name].filter(Boolean).join(' / ') || '未连接打印队列'}</small>
          <small style={{whiteSpace:'normal',display:'block'}}>{p.bound
            ? '最近连接 '+(p.seen_at?new Date(p.seen_at).toLocaleString('zh-CN',{hour12:false}):'暂无记录')+(p.online?' · 请以现场出纸为准':' · 请检查打印机和助手服务')
            : expired?'在接入类型中选择独立小票打印助手，重新配对':'请在打印电脑完成绑定'}</small>
        </div>
      </div>;
    })}
    {pending.map(h=><div key={'host-'+h.id} className="lrow">
      <div className="li ic amber"><Icon name="receipt"/></div>
      <div className="lt"><b>{h.name} <span className="tag warn">{h.bound?'待添加打印机':h.expires_at && Date.parse(h.expires_at)<=Date.now()?'绑定码已过期':'待配对'}</span></b>
      <small>现场助手 · {h.bound?'在助手中选择本地打印机':'请在电脑上绑定现场助手'}</small></div>
    </div>)}
  </>;
  const [adding,setAdding]=useState(false);
  const [data, setData] = useState<AccessCardReadiness | null>(null);
  const [err, setErr] = useState('');

  const [target,setTarget] = useState<AccessCardReadiness['agents'][number]>();
  const [removing,setRemoving]=useState(false);
  const [feedback,setFeedback]=useState('');
  const modal=useRef<HTMLDialogElement>(null);
  const sequence=useRef(0);
  const load = useCallback(async () => {
    const seq=++sequence.current;
    try {
      const next=await accessCardIssuance.readiness();
      if(seq!==sequence.current)return null;
      setData(next);setErr('');return next;
    } catch(e){
      if(seq===sequence.current)setErr(e instanceof Error ? e.message : '设备状态读取失败');
      return null;
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  useEffect(()=>{ if(target)modal.current?.showModal(); },[target]);
  async function remove(){
    if(!allowed||removing||!target?.revision||target.status!=='offline')return;
    const identity=auth.captureIdentity();
    setRemoving(true);
    let failure='';
    try{
      const reply=await request<{removed:boolean}>({
        url:'/access-card-issuance/agents/'+encodeURIComponent(target.id)+'/remove',
        method:'POST',data:{revision:target.revision},timeout:15000,
      });
      if(!reply?.removed)failure='没有收到移除回执';
    }catch(e){failure=e instanceof Error?e.message:'移除请求未确认'}
    if(!auth.isCurrent(identity))return;
    const current=await load();
    if(!auth.isCurrent(identity))return;
    setRemoving(false);
    if(current&&!current.agents.some(a=>a.id===target.id)){
      toast(failure?'列表中已无该助手，未重复提交':'已移除助手并撤销连接');
      modal.current?.close();
      return;
    }
    setFeedback((failure||'已收到移除回执，尚未核实列表变化')+'。请关闭弹窗并刷新设备列表，核对后再操作。');
  }
  if (!data && !err) return <Loading />;

  const agents = data?.agents ?? [];
  const doors=agents.filter(a=>a.kind!=='parking_gateway');
  const parking=agents.filter(a=>a.kind==='parking_gateway');
  const cloud=data?.deliyun;
  const buildings=data?.doorControlBuildings ?? [];
  const failed=buildings.filter(b=>!b.routeReady).length;
  const problems=(list:typeof agents)=>list.filter(a=>a.status!=='online').length;
  const doorIssues=failed+problems(doors);
  const parkIssues=problems(parking)+(cloud?.configured&&!cloud.connected?1:0);
  const printerIssues=printers.filter(p=>!p.online).length+pending.length;
  function agentRows(list:typeof agents){
    return list.map(a=>{
      const st=STATUS[a.status]||STATUS.offline;
      const kind=KIND[a.kind]||{label:a.kind,icon:'cpu' as IconName};
      return <div key={a.id} className="lrow">
        <div className={'li ic '+st.tone}><Icon name={kind.icon}/></div>
        <div className="lt"><b>{a.name||kind.label}</b>
          <small>{kind.label} · 版本 {a.version||'—'} · 最近心跳 {a.lastSeenAt?ago(a.lastSeenAt):'未知'}</small>
          {Object.entries(a.capabilities||{}).some(([,v])=>v)&&<small>支持 {Object.entries(a.capabilities).filter(([,v])=>v).map(([k])=>k).join('、')}</small>}
        </div><div className="dv-agent-actions">
          <span className={'tag '+st.tag}>{st.text}</span>
          {allowed && a.status==='offline' && a.revision &&
            <button type="button" className="btn sm dv-remove" disabled={!!err||removing}
              aria-label={'移除'+(a.name||kind.label)} aria-haspopup="dialog"
              onClick={()=>{setFeedback('');setTarget(a)}}>
              <Icon name="trash" size={15}/>移除
            </button>}
        </div>
      </div>;
    });
  }
  function features(parkingOnly:boolean){
    return data && <div className="dv-switches"><b>功能开关</b>
      {FEATURES.filter(([k])=>k.startsWith('parking')===parkingOnly).map(([k,label])=>
        <span key={k} className={'tag '+(data.features[k]?'ok':'mute')}>{label} · {data.features[k]?'启用':'停用'}</span>)}
      {!parkingOnly&&data.simulationEnabled&&<span className="tag warn">模拟模式</span>}
    </div>;
  }
  return <div className="device-hub">
    <dialog ref={modal} className="dv-remove-dialog" aria-labelledby="dv-remove-title"
      onCancel={e=>{if(removing)e.preventDefault()}} onClose={()=>setTarget(undefined)}>
      {target&&<>
        <h2 id="dv-remove-title">移除离线助手</h2>
        <div className="dv-remove-info">
          <b>{target.name||target.id}</b>
          <p>{KIND[target.kind]?.label||target.kind} · {target.lastSeenAt?'最近心跳 '+ago(target.lastSeenAt):'未收到心跳'}</p>
          <small>设备编号 {target.id}</small>
        </div>
        <p>移除后，原连接凭据立即失效，历史办理记录保留。如需再次使用，请重新登记并配对。</p>
        {feedback&&<p role="alert">{feedback}</p>}
        <footer>
          <button type="button" className="btn" disabled={removing} onClick={()=>modal.current?.close()}>{feedback?'关闭':'取消'}</button>
          {!feedback&&<button type="button" className="btn d" disabled={removing} onClick={()=>void remove()}>
            <Icon name="trash" size={16}/>{removing?'正在核对…':'确认移除'}
          </button>}
        </footer>
      </>}
    </dialog>
    <div className="ph">
      <div><div className="h1row"><ToneIcon kind="devices"/><h1>系统与设备</h1></div>
        <p>查看现场连接状态，展开系统核对设备与服务</p></div>
      <div className="act">
        <button className="btn" onClick={async()=>{ await loadPrinters(); if(await load()) toast('已刷新'); }}><Icon name="refresh" size={17}/>刷新</button>
        <button className="btn p" aria-expanded={adding} aria-controls="device-add" onClick={()=>setAdding(!adding)}>
          <Icon name={adding?'x':'plus'} size={17}/>{adding?'收起接入管理':'添加设备与配对'}</button>
      </div>
    </div>
    <div id="device-add" hidden={!adding}>
      <PrinterContext.Provider value={{inventory,load:loadPrinters}}>
        <IntegrationRegistration agents={agents} legacyKnown={data!==null&&!err} onChanged={()=>{void load();}} />
      </PrinterContext.Provider>
    </div>
    {err&&<ErrorNote>{err}</ErrorNote>}
    <div className="dv-title"><h2>现场助手 / 服务</h2><span>连接状态不代表设备已执行任务</span></div>
    <div className="dv-groups">
      <DeviceGroup title="门禁系统" icon="key" count={doorIssues} unavailable={!!err} info={data?doors.length+' 个助手 · '+buildings.length+' 栋楼 · '+failed+' 条路由不可达':'状态待核实'}>
        <div className="dv-sub"><b>发卡、旧库与门禁网关</b><a className="btn" href={import.meta.env.BASE_URL+'access-cards'}>门禁管理</a></div>
        {agentRows(doors)}
        {features(false)}
        {!!buildings.length&&<DoorList buildings={buildings}/>}
      </DeviceGroup>
      <DeviceGroup title="停车系统" icon="car" count={parkIssues} unavailable={!!err} info={parking.length+' 个停车网关 · 德立云'+(cloud?.connected?'已连接':cloud?.configured?'未连接':cloud?'未配置':'暂无状态')}>
        {agentRows(parking)}
        {cloud&&<div className="lrow"><div className="lt"><b>德立云停车（二期人防）</b><small>{cloud.message}</small></div>
          <span className={'tag '+(cloud.connected?'ok':cloud.configured?'dang':'mute')}>{cloud.connected?'已连接':cloud.configured?'未连接':'未配置'}</span></div>}
        {features(true)}
      </DeviceGroup>
      {allowed&&<DeviceGroup title="小票打印助手" icon="print" expanded count={printerIssues} unavailable={!!printerError}
        info={printerError?'状态读取失败':inventory?printers.filter(p=>p.online).length+' / '+printers.length+' 台在线 · 每 15 秒刷新':'读取中…'}>
        {printerRows}
        {!printers.length&&!pending.length&&!printerError&&inventory&&<p className="dv-empty">暂无打印机。点击上方「添加设备与配对」，接入类型选择「小票打印助手」。</p>}
      </DeviceGroup>}
    </div>
  </div>;
}

function DeviceGroup({title,icon,info,count,unavailable,expanded,children}:{
  title:string;icon:IconName;info:string;count:number;unavailable:boolean;expanded?:boolean;children:React.ReactNode
}){
  const [open,setOpen]=useState(!!expanded);
  return <section className="card dv-group">
    <button className="dv-toggle" aria-expanded={open} onClick={()=>setOpen(!open)}>
      <span className="ic blue"><Icon name={icon}/></span>
      <span className="dv-text"><strong>{title}</strong><span>{info}</span></span>
      {unavailable?<span className="tag warn">待核实</span>:count>0?<span className="tag warn">{count} 项待处理</span>:null}
      <span className="dv-arrow"><Icon name="chev" size={16}/></span>
    </button>
    {open&&<div className="dv-body rowList">{children}</div>}
  </section>;
}

function DoorList({buildings}:{buildings:NonNullable<AccessCardReadiness['doorControlBuildings']>}){
  const [only,setOnly]=useState(false);
  const [page,setPage]=useState(1);
  const [size,setSize]=useState(10);
  const rows=buildings.filter(b=>!only||!b.routeReady).sort((a,b)=>Number(a.routeReady)-Number(b.routeReady));
  const current=Math.min(page,Math.max(1,Math.ceil(rows.length/size)));
  return <>
    <div className="dv-sub"><b>楼栋门禁下发路由 · {rows.length}</b><label><input type="checkbox" checked={only} onChange={e=>{setOnly(e.target.checked);setPage(1);}}/> 只看不可达</label></div>
    {rows.slice((current-1)*size,current*size).map(b=><div className="lrow" key={b.id}>
      <div className="lt"><b>{b.buildingNo}</b><small>门禁系统 · {b.accessSystem}</small></div>
      <span className={'tag '+(b.routeReady?'ok':'dang')}>{b.routeReady?'已就绪':'不可达'}</span></div>)}
    {!rows.length&&<p className="dv-empty">暂无不可达路由</p>}
    {rows.length>10&&<Pagination size="small" current={current} total={rows.length} pageSize={size} showSizeChanger pageSizeOptions={[10,50,100]}
      onChange={(p,n)=>{setPage(n===size?p:1);setSize(n);}}/>}
  </>;
}
