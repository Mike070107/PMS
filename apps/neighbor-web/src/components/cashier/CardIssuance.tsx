import { useEffect, useState } from 'react';
import { accessCardIssuance } from '@pms/api-client';
import type { AccessCardIssueBatch } from '@pms/api-client/src/endpoints/access-card-issuance';
import { cardWorkstations, workstationKey, type CardWorkstation } from '@/components/access/card-workstations';

export function ReaderPicker({selected, onSelect, disabled}: {
  selected: CardWorkstation | null; onSelect: (value: CardWorkstation | null) => void; disabled: boolean;
}) {
  const [stations,setStations] = useState<CardWorkstation[]>([]);
  const [message,setMessage] = useState('正在读取发卡电脑…');
  const [reload,setReload] = useState(0);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const rows = cardWorkstations(await accessCardIssuance.readiness());
        if (!active) return;
        setStations(rows);
        setMessage(rows.length ? '' : '暂无就绪的发卡电脑，请检查现场助手连接和 ACR122U。');
        if (selected && !rows.some(row => workstationKey(row) === workstationKey(selected))) onSelect(null);
      } catch (e) {
        if (!active) return;
        setStations([]); onSelect(null); setMessage(e instanceof Error ? e.message : '读取发卡电脑失败');
      } finally {
        if (active) timer = setTimeout(refresh,10000);
      }
    }
    void refresh();
    return () => {active = false; clearTimeout(timer);};
  },[selected,onSelect,reload]);
  return <div style={{marginBottom:16}}>
    <label htmlFor="cashier-card-reader">发卡电脑</label>
    <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
      <select id="cashier-card-reader" className="input" style={{flex:'1 1 150px',minWidth:0}} required disabled={disabled}
        value={selected ? workstationKey(selected) : ''}
        onChange={e=>onSelect(stations.find(s=>workstationKey(s)===e.target.value) ?? null)}>
        <option value="">请选择已绑定发卡器的电脑</option>
        {stations.map(s=><option key={workstationKey(s)} value={workstationKey(s)}>{s.name}</option>)}
      </select>
      <button className="btn" type="button" disabled={disabled} onClick={()=>setReload(v=>v+1)}>刷新</button>
    </div>
    {message && <small role="status">{message}</small>}
  </div>;
}

export function CardIssuanceProgress({id,station}: {id:number;station:string}) {
  const [detail,setDetail] = useState<AccessCardIssueBatch | null>(null);
  const [failure,setFailure] = useState('');
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      let finished = false;
      try {
        const data = await accessCardIssuance.batch(id);
        if (!active) return;
        setDetail(data); setFailure('');
        finished = ['completed','cancelled'].includes(data.status);
      } catch (e) { if (active) setFailure(e instanceof Error ? e.message : '读取发卡进度失败'); }
      if (active && !finished) timer=setTimeout(refresh,4000);
    };
    void refresh();
    return () => {active=false;clearTimeout(timer);};
  },[id]);
  return <section style={{padding:'0 20px 16px'}} aria-label="发卡进度">
    <h3>发卡电脑 · {station}</h3>
    {failure && <p role="alert">{failure} · 正在重新查询</p>}
    {!detail && !failure && <p role="status">正在回查发卡进度…</p>}
    {detail && <>
      <p role="status">{({waiting_for_card:'等待放卡，请将初始化后的卡放在所选电脑的读卡器上',processing:'正在办理',needs_operator:'需要核对现场结果',completed:'发卡办理完成',cancelled:'已取消'} as Record<string,string>)[detail.status] ?? '正在核对状态'}</p>
      {detail.items.map(card=><p key={card.id}>第 {card.sequence} 张 · {card.cardCompletedAt?'写卡回读成功':card.lastErrorMessage||'等待写卡回执'}
        {card.legacySyncStatus==='synced'?' · 捷顺已登记':''}
        {card.controllerResults.map((r,i)=><span key={i} style={{display:'block'}}>楼栋 {String(r.buildingNo ?? '未记录')} · {r.status==='controller_uploaded'?'下发成功':r.status==='controller_failed'?'下发失败':'等待下发回执'}</span>)}
      </p>)}
    </>}
  </section>;
}
