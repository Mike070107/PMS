import '@/styles/counter-fields.css';
import { useEffect, useState } from 'react';
import { accessCardIssuance } from '@pms/api-client';
import type { DeliyunMovement, ParkingMovementEntry } from '@pms/api-client/src/endpoints/access-card-issuance';
import { Sheet } from '@/components/ui';
import { dayjs } from '@/lib/format';

export default function MovementSheet({ plate, onClose }: { plate: string; onClose: () => void }) {
  const [range, setRange] = useState(() => ({
    start: dayjs().subtract(6, 'day').format('YYYY-MM-DD'), end: dayjs().format('YYYY-MM-DD'),
  }));
  const [draft, setDraft] = useState(range);
  const [cloud, setCloud] = useState<DeliyunMovement[]>([]);
  const [cloudStatus, setCloudStatus] = useState('查询中…');
  useEffect(() => {
    let active = true;
    setCloud([]);
    setCloudStatus('查询中…');
    accessCardIssuance.deliyunMovements(plate, range.start, range.end).then(rows => {
      if (active) { setCloud(rows); setCloudStatus(''); }
    }).catch(() => { if (active) setCloudStatus('德立云记录查询失败，请重试'); });
    return () => { active = false; };
  }, [plate, range]);
  const [records, setRecords] = useState<ParkingMovementEntry[]>([]);
  const [status, setStatus] = useState('查询中…');
  useEffect(() => {
    let active = true;
    async function load() {
      setStatus('查询中…');
      setRecords([]);
      try {
        let query = await accessCardIssuance.createParkingMovementQuery(plate, range.start, range.end);
        for (let i = 0; i < 90 && (query.status === 'pending' || query.status === 'running'); i++) {
          await new Promise(resolve => window.setTimeout(resolve, 800));
          if (!active) return;
          query = await accessCardIssuance.parkingMovementQuery(query.id);
        }
        if (!active) return;
        if (query.status !== 'completed') throw new Error(query.error || '未收到查询结果，请重试');
        setRecords(query.movements);
        setStatus('');
      } catch (err) {
        if (active) setStatus(err instanceof Error ? err.message : '查询失败，请重试');
      }
    }
    void load();
    return () => { active = false; };
  }, [plate, range]);
  return <Sheet open onClose={onClose} title={`车辆进出记录 · ${plate}`}>
    <form style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'end', gap: 12 }} onSubmit={e => {
      e.preventDefault();
      setRange({ ...draft });
    }}>
      <label className="pms-inline-field">开始日期<input className="in" type="date" required value={draft.start} max={draft.end}
        onChange={e => setDraft({ ...draft, start: e.target.value })} /></label>
      <label className="pms-inline-field">结束日期<input className="in" type="date" required value={draft.end} min={draft.start}
        max={draft.start ? dayjs(draft.start).add(30, 'day').format('YYYY-MM-DD') : undefined}
        onChange={e => setDraft({ ...draft, end: e.target.value })} /></label>
      <button className="btn" type="submit">查询记录</button>
    </form>
    <p>{range.start} 至 {range.end} · 一期、二期各最多显示 50 条</p>
    {(['parking1', 'parking2', 'deliyun'] as const).map((source, index) => {
      const rows = records.filter(row => row.database === source).sort((a, b) =>
        (b.outTime || b.inTime || '').localeCompare(a.outTime || a.inTime || ''));
      return <details key={source} className="card" style={{ marginBottom: 12, padding: 14 }}>
        <summary style={{ cursor: 'pointer' }}><strong>{['一期库', '二期库', '德立云系统'][index]}</strong>
          {source !== 'deliyun' && !status && ` · ${rows.length} 条`}</summary>
        {source === 'deliyun' ? <div>
          <small>入场、出场、收费分别列示，每类最多 50 条</small>
          {cloudStatus ? <p role="status">{cloudStatus}</p> : cloud.length ? cloud.map((event, i) => {
            const minutes = dayjs(event.outTime).diff(dayjs(event.inTime), 'minute');
            return <div key={i} style={{ borderTop: '1px solid #ddd', paddingBlock: 8 }}>
              <strong>{{ entry: '入场记录', exit: '出场记录', charge: '收费记录' }[event.kind]}　{event.channel}</strong>
              {event.inTime && <div>入场　{event.inTime}</div>}
              {event.outTime && <div>出场　{event.outTime}</div>}
              {event.inTime && event.outTime && minutes >= 0 && <div>停留时长　{Math.floor(minutes / 60)} 小时 {minutes % 60} 分钟</div>}
              {event.kind === 'charge' && <div>计费金额（应收）　{event.amount === null ? '未提供' : '¥' + event.amount.toFixed(2)}</div>}
            </div>;
          }) : <p>所选日期内无记录。</p>}
        </div> : status ? <p role="status">{status}</p> :
          rows.length ? rows.map((row, i) => <div key={i} style={{ borderTop: '1px solid #ddd', paddingBlock: 8 }}>
            <div>入场　{row.inTime || '时间未知'}　{row.inGate}</div>
            <div>出场　{row.outTime || '未记录'}　{row.outGate}</div>
          </div>) : <p>所选日期内无进出记录。</p>}
      </details>;
    })}
  </Sheet>;
}
