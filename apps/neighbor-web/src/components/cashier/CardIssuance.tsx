import {WorkstationField,readerHint} from '@/components/access/IssuanceFields';
import Icon from '@/components/Icon';
import { useEffect, useState } from 'react';
import { accessCardIssuance } from '@pms/api-client';
import type { AccessCardIssueBatch } from '@pms/api-client/src/endpoints/access-card-issuance';
import { cardWorkstations, workstationKey, type CardWorkstation } from '@/components/access/card-workstations';

export function ReaderPicker({selected, onSelect, disabled}: {
  selected: CardWorkstation | null; onSelect: (value: CardWorkstation | null) => void; disabled: boolean;
}) {
  const [stations,setStations] = useState<CardWorkstation[]>([]);
  const [message,setMessage] = useState('');
  const [pending,setPending] = useState(true);
  const [reload,setReload] = useState(0);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const data = await accessCardIssuance.readiness();
        const rows = cardWorkstations(data);
        if (!active) return;
        setStations(rows);
        setMessage(rows.length ? '' : readerHint(data));
        if (selected && !rows.some(row => workstationKey(row) === workstationKey(selected))) onSelect(null);
      } catch (e) {
        if (!active) return;
        setStations([]); onSelect(null); setMessage('未能读取发卡电脑，请刷新重试。'+(e instanceof Error ? e.message : ''));
      } finally {
        if (active) { setPending(false); timer = setTimeout(refresh,10000); }
      }
    }
    void refresh();
    return () => {active = false; clearTimeout(timer);};
  },[selected,onSelect,reload]);
  return <WorkstationField label="发卡电脑" stations={stations} selected={selected} onSelect={onSelect}
    disabled={disabled} pending={pending} hint={pending?'':message} onRefresh={()=>{setPending(true);setReload(v=>v+1)}}/>;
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
  return <section className="issue-progress" aria-label="发卡进度">
    <div className="issue-progress-head"><Icon name="cpu" size={18}/><b>发卡电脑 · {station}</b></div>
    {failure && <p role="alert">{failure} · 正在重新查询</p>}
    {!detail && !failure && <p role="status">正在回查发卡进度…</p>}
    {detail && <>
      <p role="status" className={detail.status==='needs_operator'?'issue-hint':''}>{({waiting_for_card:'等待放卡，请将初始化后的卡放在所选电脑的读卡器上',processing:'正在办理',needs_operator:'需要核对现场结果',completed:'发卡办理完成',cancelled:'已取消'} as Record<string,string>)[detail.status] ?? '正在核对状态'}</p>
      {detail.items.map(card=><div key={card.id} className="issue-progress-row">
        <b>第 {card.sequence} 张</b>
        <div>
          <div className={card.cardCompletedAt?'is-done':''}>{card.cardCompletedAt?'写卡回读成功':'等待写卡回执'}{card.legacySyncStatus==='synced'?' · 捷顺已登记':''}</div>
          {card.controllerResults.map((r,i)=><div key={i} className={r.status==='controller_uploaded'?'is-done':r.status==='controller_failed'?'is-failed':''}>
            楼栋 {String(r.buildingNo ?? '未记录')} · {r.status==='controller_uploaded'?'下发成功':r.status==='controller_failed'?'下发失败':'等待下发回执'}</div>)}
          {card.lastErrorMessage&&<div className="is-failed">{card.lastErrorMessage}</div>}
        </div>
      </div>)}
    </>}
  </section>;
}
