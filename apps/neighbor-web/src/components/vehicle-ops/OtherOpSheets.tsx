import { useState } from 'react';
import { accessCardIssuance } from '@pms/api-client';
import type { ParkingQueryRow, DeliyunVehicle } from '@pms/api-client/src/endpoints/access-card-issuance';
import { Sheet, toast } from '@/components/ui';
import Icon from '@/components/Icon';
import { field, vehicleIdentity, normPlate, parkingChannelResults, rawBits } from '@/lib/parking-fields';
import { freshRows, pidOf, submitAndPoll, runOnTargets, passthroughFields, ymd, createIdempotencyKey, dbShort } from '@/lib/parking-ops';

type CloudState = 'loading' | DeliyunVehicle | null | undefined;

interface OpProps {
  plate: string;
  rows: ParkingQueryRow[];
  cloud: CloudState;
  onClose: () => void;
  onDone: (requeryTerm?: string) => void;
}

function targetsOf(rows: ParkingQueryRow[]) {
  return rows.filter((r) => r.database === 'parking1' || r.database === 'parking2');
}
function cloudVehicle(cloud: CloudState): DeliyunVehicle | null {
  return cloud && cloud !== 'loading' ? (cloud as DeliyunVehicle) : null;
}

function normalizePlate(s: string) {
  return s.toUpperCase().replace(/[\s·.．・\-]/g, '');
}

export { ChangePlateSheet } from './PlateChangeSheet';

// Submit both databases before polling. Each assistant revalidates the binding and
// skips matching queue rows under lock; never replay a renewal to repair a camera.
export function DownloadSheet({plate, rows, onClose, onDone, retryOnly}: OpProps & {retryOnly?:boolean}) {
  const [running,setRunning]=useState(false);
  const [attempted,setAttempted]=useState(false);
  const [current,setCurrent]=useState(rows);
  const [unknown,setUnknown]=useState<string[]>([]);
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState<string[]>([]);
  const originals=targetsOf(rows);
  const targets=targetsOf(current);
  const state=(row:ParkingQueryRow)=>parkingChannelResults(row.database,row.fields);
  const channels=targets.flatMap(state);
  const done=channels.filter(c=>c.done).length;
  const pending=targets.filter(row=>row.fields.PmsMeta__DeviceRead==='v1' && state(row).some(c=>!c.done));
  const snapshot=(row:ParkingQueryRow)=>[pidOf(row.fields),rawBits(row.fields,'effective'),field(row.fields,'expiry')].join('|');
  const safe=(row:ParkingQueryRow)=>{
    const from=originals.filter(t=>t.database===row.database);
    return from.length===1 && snapshot(from[0])===snapshot(row) && targets.filter(t=>t.database===row.database).length===1 &&
      !!pidOf(row.fields) && !!ymd(field(row.fields,'expiry')) && !!rawBits(row.fields,'effective');
  };
  const run=async (readOnly=false)=>{
    if(running) return;
    const selected=(attempted || retryOnly ? pending : targets).filter(row=>state(row).length && safe(row) && !unknown.includes(row.database));
    if(!readOnly && !selected.length){setNotice('没有可安全重试的通道，请先重新查询车辆档案。');return;}
    setRunning(true);setNotice('');
    try {
      if(!readOnly){
        setAttempted(true);
        setBusy(selected.map(t=>t.database));
        const batch=createIdempotencyKey();
        const outcomes=await Promise.all(selected.map(async row=>{
          const database=row.database as 'parking1'|'parking2';
          try{
            const result=await submitAndPoll({database,kind:'download_vehicle',sourceRecordId:pidOf(row.fields),
              idempotencyKey:batch+'-'+database,payload:{plate,selectiveDownload:true,
                effective:rawBits(row.fields,'effective'),endDate:ymd(field(row.fields,'expiry'))}});
            if(result.kind==='ok' && result.operation.result?.cameraVerified===true){
              const verified=result.operation.result.cameraChannels;
              if(Array.isArray(verified)) setCurrent(prev=>prev.map(item=>{
                if(item.database!==database) return item;
                const fields={...item.fields,PmsMeta__DeviceRead:'v1',P_Download:String(result.operation.result?.download || rawBits(item.fields,'download'))};
                return {...item,fields:{...fields,...Object.fromEntries(verified.flatMap(n=>[['PmsMeta__Device'+n,'confirmed'],['PmsMeta__Camera'+n,'confirmed']]))}};
              }));
            }
            return result.kind==='timeout' ? database : null;
          }catch{return database;}
          finally{setBusy(prev=>prev.filter(d=>d!==database));}
        }));
        setUnknown(prev=>[...new Set([...prev,...outcomes.filter((db):db is 'parking1'|'parking2'=>db!==null)])]);
      }
      const latest=targetsOf(await freshRows(plate));
      if(latest.length!==originals.length || !originals.every(o=>latest.filter(t=>t.database===o.database && snapshot(t)===snapshot(o)).length===1)){
        setUnknown(originals.map(o=>o.database));setNotice('车档、授权或日期有变化，请关闭后重新查询。');return;
      }
      setCurrent(latest);
      setUnknown(prev=>prev.filter(db=>!latest.some(r=>r.database===db && state(r).length && state(r).every(c=>c.done))));
    }catch{
      setUnknown(originals.map(o=>o.database));
      setNotice('回执查询未完成，请先重新查询，不要重复下发。');
    }finally{setRunning(false);}
  };
  const finish=()=>{if(attempted)onDone(plate);else onClose();};
  return <Sheet open onClose={finish} title={'下发设备 · '+plate}
    subtitle={targets.map(t=>dbShort(t.database)).join(' + ')} width={540}>
    <section className="veh-receipts" aria-live="polite">
      <b>{running ? (busy.length ? busy.map(dbShort).join('、')+' 下发中' : '正在核对各通道') :
        attempted ? '已完成 '+done+' / '+channels.length+' 个通道' : '核对授权通道'}</b>
      <p>按当前有效期分别下发。已确认的设备不重复写入，不会重新收费或续期。</p>
      {targets.map((row,i)=><div key={row.database+i}>
        <p>{dbShort(row.database)} · 有效期至 {field(row.fields,'expiry') || '待核对'}</p>
        {!safe(row) ? <p>档案有重复或资料不完整，请先核对。</p> :
          !state(row).length ? <p>没有可下发的授权通道。</p> :
          <ul>{state(row).map(c=><li key={c.n}><span>{c.name}</span>
            <span className={'tag '+(c.done?'ok':c.offline?'dang':'warn')}>{c.label}</span></li>)}</ul>}
      </div>)}
      {channels.some(c=>c.offline) && <p>连接失败或超时的相机需要人工检查电源和网络，恢复后再重试。</p>}
      {!!unknown.length && <p>{unknown.map(dbShort).join('、')}任务结果尚未确认，请先查回执或办理记录，不要重复提交。</p>}
      {notice && <p role="alert">{notice}</p>}
    </section>
    <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
      {(!attempted && !retryOnly || pending.length>0) &&
        <button className="btn p" disabled={running || !(attempted||retryOnly?pending:targets).some(t=>safe(t)&&state(t).length&&!unknown.includes(t.database))} onClick={()=>void run()}>
          {attempted||retryOnly?'重试未完成通道':'下发设备'}</button>}
      <button className="btn" disabled={running} onClick={()=>void run(true)}>只查回执</button>
      <button className="btn" onClick={finish}>{running?'关闭，后台继续':'关闭'}</button>
    </div>
  </Sheet>;
}

/** 注销车辆：调用旧系统 Add_Del_Plate 写注销流水（不直接删 Car_Issue），可填退费/退押金 */
export function DeleteSheet({ plate, rows, onClose, onDone }: OpProps) {
  const [refund, setRefund] = useState('');
  const [deposit, setDeposit] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [running, setRunning] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [err, setErr] = useState('');
  const targets = targetsOf(rows);
  const identity = vehicleIdentity(field(rows[0]?.fields, 'identity'));

  const run = async () => {
    setErr('');
    if (!targets.length) { setErr('这张车牌不在一期/二期旧库里'); return; }
    setRunning(true); setLog([]);
    const r = await runOnTargets(targets, 'delete_vehicle', () => ({
      plate,
      refund: refund.trim() ? Number(refund) : 0,
      depositRefund: deposit.trim() ? Number(deposit) : 0,
    }), { onLog: (l) => setLog((x) => [...x, l]) });
    if (!r.ok) { setErr(r.error || '注销失败'); setRunning(false); return; }
    toast(r.spaceNeedsReview ? '现场已注销，车位卡片绑定待核对' : '已注销');
    onDone();
  };

  return (
    <Sheet open onClose={() => (running ? null : onClose())} title={`注销车辆 · ${plate}`}
      subtitle={`${identity} · ${targets.map((t) => dbShort(t.database)).join(' + ')}`} width={500}>
      <div style={{ padding: '4px 2px' }}>
        <div className="note" style={{ background: 'var(--dang-w)', color: 'var(--dang)', marginBottom: 14, fontSize: 13 }}>
          注销会调用旧系统 Add_Del_Plate 写注销流水，并校验旧库不再有这张车牌。网页不会直接删 Car_Issue。此操作不可轻易撤销，请核对车牌。
        </div>
        <div className="veh-dl" style={{ gridTemplateColumns: 'auto 1fr', gap: '10px 12px', marginBottom: 14 }}>
          <dt className="muted">退费（元）</dt>
          <dd><input className="in" value={refund} onChange={(e) => setRefund(e.target.value.replace(/[^\d.]/g, ''))} placeholder="0" style={{ width: 120 }} inputMode="decimal" /></dd>
          <dt className="muted">退押金（元）</dt>
          <dd><input className="in" value={deposit} onChange={(e) => setDeposit(e.target.value.replace(/[^\d.]/g, ''))} placeholder="0" style={{ width: 120 }} inputMode="decimal" /></dd>
        </div>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 14, fontSize: 14, cursor: 'pointer' }}>
          <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} style={{ width: 16, height: 16 }} />
          我已核对，确认注销 <b>{plate}</b>
        </label>
        {log.length ? <div className="card" style={{ padding: '10px 12px', marginBottom: 12, background: 'var(--bg)' }}>{[...log].reverse().map((l, i) => <div key={i} style={{ fontSize: 13, lineHeight: 1.9 }}>{l}</div>)}</div> : null}
        {err ? <div className="note" style={{ background: 'var(--dang-w)', color: 'var(--dang)', marginBottom: 12 }}>{err}</div> : null}
        <div style={{ display: 'flex', gap: 10 }}>
          <button className="btn d solid" style={{ flex: 1 }} disabled={running || !confirmed} onClick={() => void run()}>
            <Icon name="trash" size={16} />{running ? '现场执行中…' : '确认注销'}
          </button>
          <button className="btn" disabled={running} onClick={onClose}>取消</button>
        </div>
      </div>
    </Sheet>
  );
}
