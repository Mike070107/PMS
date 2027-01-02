import { useSearchParams } from 'react-router-dom';
import SearchLoading from '@/components/search/SearchLoading';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Cashier from './Cashier';
import { resolveAddressQuery } from '@pms/shared-types';
import { accessCardIssuance, request } from '@pms/api-client';
import type { ParkingQuery, ParkingQueryRow, DeliyunVehicle } from '@pms/api-client/src/endpoints/access-card-issuance';
import { legacyUrl } from '@/lib/legacy';
import AddressSearch from '@/components/AddressSearch';
import { useAddressTree } from '@/lib/address-tree';
import { Btn, Card, ErrorNote, Sheet, toast } from '@/components/ui';
import HousePicker, { type PickedHouse } from '@/components/HousePicker';
import type { PickedAddress } from '@/components/HouseAddressPicker';
import Icon from '@/components/Icon';

import { can } from '@/lib/perm';
import { parkingChannelResults, field, vehicleIdentity, identityTone, deliyunVehicleIdentity, GARAGES, garageState, groupByPlate, plateMatchScore, normPlate } from '@/lib/parking-fields';
import { RenewalCheckout } from '@/components/vehicle-ops/RenewSheet';
import OwnerBusinessContact from '@/components/OwnerBusinessContact';
import VehicleActions from '@/components/vehicle-ops/VehicleActions';
import { DownloadSheet } from '@/components/vehicle-ops/OtherOpSheets';
import { CreatePmsOwnerSheet } from '@/components/vehicle-ops/HistoryAndOwnerSheets';
import ToneIcon from '@/components/ToneIcon';
import type { Intake } from '@/components/cashier/NewPlateCard';
import { vehicleIntakeOperation } from '@/lib/vehicle-intake-operation';

type CloudState = 'loading' | DeliyunVehicle | null | undefined;

function go(path: string) { window.location.href = legacyUrl(path); }
function dbLabel(db: string) { return db === 'parking1' ? '一期库' : db === 'parking2' ? '二期库' : db === 'deliyun' ? '德立云' : db; }
function daysLeft(dateStr: string): number | null {
  const d = new Date(dateStr.replace(/[./]/g, '-'));
  if (Number.isNaN(d.getTime())) return null;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  return Math.round((d.getTime() - today.getTime()) / 86400000);
}

/**
 * 住户车辆：一个房号 / 车牌的完整档案。
 *
 * 停车库查询是「提交任务 → 轮询结果」的异步接口（本地网关去读现场库）。
 * 一张车牌可能同时在一期 / 二期库里，这里按车牌并组展示：车辆授权类型、
 * 车库授权清单（P_Effective/P_Download 位解码）、旧库信息 vs PMS 业主信息、
 * 人防（德立云）授权状态。续期 / 改牌 / 调整授权等写操作要走现场网关确认回执，
 * 这一版先把「查得清、看得全」做到位，写操作暂连旧停车管理页。
 */
export default function Vehicles() {
  const [params] = useSearchParams();
  const requestedPlate = params.get('plate')?.trim() || '';
  const [expanded, setExpanded] = useState<string | null>(null);
  const [term, setTerm] = useState(requestedPlate);

  const [newOpen, setNewOpen] = useState(false);
  const [newKind, setNewKind] = useState<'paid' | 'family'>('paid');
  const [newHouse, setNewHouse] = useState<PickedHouse | null>(null);
  const [newShop, setNewShop] = useState<PickedAddress | null>(null);
  const [newQr, setNewQr] = useState<Intake | null>(null);
  const creating = useRef(false);

  const [existingRenewal, setExistingRenewal] = useState('');
  const [newBusy, setNewBusy] = useState(false);
  const [newErr, setNewErr] = useState('');
  const createIntakeNow = async (anotherVehicle = false) => {
    const shopId = newShop?.buildingId;
    const subject = shopId ? { shopBuildingId: shopId } : newHouse ? { houseId: newHouse.houseId } : null;
    if (!subject || creating.current || (newQr && !anotherVehicle)) return;
    creating.current = true;
    setNewBusy(true); setNewErr('');
    // 操作编号跨超时/刷新保留：重试继续原登记，不重复建单；只有明确成功才释放。
    const operation = vehicleIntakeOperation(shopId ? `shop:${shopId}` : newHouse!.houseId, newKind, anotherVehicle);
    try {
      const formBase = `${window.location.origin}${import.meta.env.BASE_URL.replace(/\/+$/, '')}/m/plate`;
      const r = await request<Intake>({ method: 'POST', url: '/vehicle-intakes', data: {
        ...subject, kind: newKind, formBase,
        operationKey: operation.operationKey, anotherVehicle: operation.anotherVehicle,
      } });
      operation.resolve();
      setNewQr(r);
    } catch (e) {
      operation.onFailure(e);
      setNewErr(e instanceof Error ? e.message : '生成二维码失败');
    } finally { creating.current = false; setNewBusy(false); }
  };

  const { communities } = useAddressTree();
  const [query, setQuery] = useState<ParkingQuery | null>(null);
  const [polling, setPolling] = useState(false);
  const [err, setErr] = useState('');
  const [cloud, setCloud] = useState<Record<string, CloudState>>({});
  const timer = useRef<number | null>(null);

  const searchGeneration = useRef(0);
  const pendingTerm = useRef<string | null>(null);
  useEffect(() => () => { searchGeneration.current++; if (timer.current) window.clearTimeout(timer.current); }, []);

  const poll = useCallback(async (id: number, attempt: number, generation: number) => {
    if (generation !== searchGeneration.current) return;
    if (attempt >= 22) { pendingTerm.current = null; setPolling(false); setErr('停车库查询超时，现场网关可能不在线'); return; }
    try {
      const q = await accessCardIssuance.parkingQuery(id);
      if (generation !== searchGeneration.current) return;
      setQuery(q);
      if (q.status === 'completed' || q.status === 'failed') {
        pendingTerm.current = null;
        setPolling(false);
        if (q.status === 'failed') setErr(q.error || '查询失败');
        return;
      }
      timer.current = window.setTimeout(() => void poll(id, attempt + 1, generation), attempt === 0 ? 700 : attempt === 1 ? 1000 : 1500);
    } catch (e) {
      if (generation !== searchGeneration.current) return;
      pendingTerm.current = null;
      setPolling(false);
      setErr(e instanceof Error ? e.message : '查询失败');
    }
  }, []);

  const search = async (kwOverride?: string, showReceipts = false) => {
    const kw = (kwOverride ?? term).trim();
    const key = kw.toUpperCase();
    if (!kw || pendingTerm.current === key) return;
    pendingTerm.current = key;
    const generation = ++searchGeneration.current;
    if (timer.current) window.clearTimeout(timer.current);
    setErr('');
    setExpanded(showReceipts ? kw : null);
    setQuery(null);
    setCloud({});
    setPolling(true);
    try {
      const created = await accessCardIssuance.createParkingQuery(kw);
      if (generation !== searchGeneration.current) return;
      setQuery(created);
      if (created.status === 'completed' || created.status === 'failed') {
        pendingTerm.current = null;
        setPolling(false);
        if (created.status === 'failed') setErr(created.error || '查询失败');
        return;
      }
      timer.current = window.setTimeout(() => void poll(created.id, 0, generation), 400);
    } catch (e) {
      if (generation !== searchGeneration.current) return;
      pendingTerm.current = null;
      setPolling(false);
      setErr(e instanceof Error ? e.message : '提交查询失败');
    }
  };

  useEffect(() => {
    if (requestedPlate) { setTerm(requestedPlate); void search(requestedPlate, params.get('receipts')==='1'); }
  }, [requestedPlate, params]);

  const rows = query?.rows ?? [];
  const localGroups = useMemo(() => groupByPlate(query?.rows ?? []).sort((a,b) => plateMatchScore(b.plate, query?.term || '') - plateMatchScore(a.plate, query?.term || '')), [query]);
  const exactPlate = normPlate(query?.term || '');
  const checkCloudOnly = !localGroups.length && /^[\u4e00-\u9fff][A-Z][A-Z0-9]{5,6}$/.test(exactPlate);
  const cloudOnly = checkCloudOnly ? cloud[exactPlate] : null;
  const groups = cloudOnly && cloudOnly !== 'loading' ? [{plate:exactPlate,rows:[]}] : localGroups;

  // Carry the completed query's stable PMS household, never guess IDs from room text.
  // All rows must agree; incomplete/ambiguous/out-of-scope matches stay manual.
  const queryHouse = useMemo<PickedHouse | null>(() => {
    // Address context exists even before a household owns its first vehicle.
    const addressHit = resolveAddressQuery(term, communities);
    const addressId = addressHit?.level === 'house' && addressHit.houseIds.length === 1 ? addressHit.houseIds[0] : null;
    if (!addressId && (polling || query?.status !== 'completed' || query.term !== term.trim() || !query.rows.length)) return null;
    const ids = new Set<number>(addressId ? [addressId] : []);
    for (const row of addressId ? [] : query?.rows ?? []) {
      const match = row.pmsMatch;
      if (!match?.houseId || !Number.isSafeInteger(match.houseId) || match.houseId <= 0 || match.status === 'disabled'
        || (match.house && match.house.id !== match.houseId)) return null;
      ids.add(match.houseId);
    }
    if (ids.size !== 1) return null;
    const houseId = [...ids][0];
    for (const community of communities) for (const building of community.buildings) {
      const house = building.houses.find(h => h.id === houseId);
      if (!house) continue;
      const buildingText = `${building.lane ? `${building.lane}弄` : ''}${building.buildingNo}号`;
      const text = `${community.name} ${buildingText}${house.roomNo}室`;
      return { communityId: community.id, communityName: community.name, lane: building.lane ?? null,
        buildingId: building.id, buildingNo: building.buildingNo, buildingText, houseId,
        roomNo: house.roomNo, ownerName: house.ownerName ?? null, ownerPhone: house.ownerPhone ?? null,
        ownerId: house.ownerId ?? null, text, shortText: `${community.name}/${buildingText}${house.roomNo}` };
    }
    return null;
  }, [query, term, polling, communities]);

  // 查询完成后，按车牌拉一次德立云人防授权状态（civil 车库不走旧库位串）
  useEffect(() => {
    if (query?.status !== 'completed') return;
    const generation = searchGeneration.current;
    const plate = checkCloudOnly ? exactPlate : expanded;
    if (!plate) return;
    const key = normPlate(plate);
    if (cloud[key] !== undefined) return;
    setCloud((c) => ({ ...c, [key]: 'loading' }));
    accessCardIssuance.deliyunVehiclesByPlate(plate)
      .then((r) => {
        if (generation !== searchGeneration.current) return;
        const hits = (r.rows || []).filter((v) => normPlate(v.plate) === key);
        if (hits.length > 1) throw new Error('人防同牌记录不唯一，请核对后再换牌');
        setCloud((c) => ({ ...c, [key]: hits[0] || null }));
      })
      .catch((e) => { if (generation !== searchGeneration.current) return; setCloud((c) => ({ ...c, [key]: undefined })); setErr(e instanceof Error ? e.message : '人防查询失败，不能当成无授权，请重新查询'); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query?.status, expanded, checkCloudOnly, exactPlate]);

  return (
    <>
      <div className="ph">
        <div>
          <div className="h1row"><ToneIcon kind="vehicles" /><h1>车辆管理</h1></div>
          <p>按车牌管理车辆：授权车库、有效期、续期收费与车辆档案</p>
        </div>
        <div className="act">
          <button className="btn p" onClick={() => { setNewHouse(queryHouse); setNewShop(null); setNewOpen(true); }}><Icon name="plus" size={16} />新车登记</button>
        </div>
      </div>

      {err ? <ErrorNote>{err}</ErrorNote> : null}

      <div className="hsearch" style={{ display: 'flex', gap: 10, marginBottom: 16 }}>
        <AddressSearch communities={communities} value={term} width={520} live={false}
          placeholder="198/20/601、一期20号601、姓名、电话、车牌，回车查询"
          renderSubmit={submit => <Btn kind="p" size="lg" disabled={polling} onClick={submit}>{polling ? '现场库查询中…' : '查询'}</Btn>}
          onTextChange={setTerm}
          onChange={(text) => { setTerm(text); if (text) void search(text); }} />
      </div>

          {!query && !polling ? (
            <Card style={{ padding: '52px 20px' }}>
              <div className="empty">输入房号或车牌，从现场停车库读出这个房号的车辆档案</div>
            </Card>
          ) : null}

          {(polling || (checkCloudOnly && !err && cloudOnly !== null && !groups.length)) && !rows.length ? (
            <Card><SearchLoading /></Card>
          ) : null}

          {groups.length ? (
            <div style={{ marginBottom: 16 }}>
              <div className="muted" style={{ margin: '0 0 10px', fontSize: 14 }}>
                查询「{query?.term}」· {groups.length} 张车牌 · 完成于 {query?.completedAt ? new Date(query.completedAt).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '—'}
              </div>
              {groups.map((g) => (
                <VehicleCard key={normPlate(g.plate) || g.plate} plate={g.plate} rows={g.rows} expanded={expanded === g.plate} onToggle={() => setExpanded(value => value === g.plate ? null : g.plate)}
                  onReceipts={()=>{setTerm(g.plate);void search(g.plate,true)}} cloud={cloud[normPlate(g.plate)]} onChanged={(t) => void search(t || query?.term || term)} />
              ))}
            </div>
          ) : null}

          {query?.status === 'completed' && query.term === term.trim() && !polling && !err && !groups.length && (!checkCloudOnly || cloudOnly === null) ? (
            <Card style={{ padding: 36 }}><div className="empty">停车库里没有查到「{query.term}」的记录</div></Card>
          ) : null}
      {newOpen ? (
        <Sheet open onClose={() => { if (!creating.current && !newBusy) { setNewOpen(false); setExistingRenewal(''); setNewQr(null); setNewErr(''); } }} width={newQr ? 960 : 640} title={existingRenewal ? `续期收费 · ${existingRenewal}` : "新车登记"}>
          <div className="registration-sheet">
            {existingRenewal ? <>
              <div className="note2" role="status">车牌 {existingRenewal} 已存在，已转到停车续期收费。请核对原有效期、车库和金额后再收款。</div>
              <Cashier key={existingRenewal} embeddedRenewalPlate={existingRenewal} onBusyChange={setNewBusy} />
            </> : !newQr ? (
              <>
                <header className="registration-start"><span className="permit-sign" aria-hidden="true">P</span><h3>选择住户或商铺</h3></header>
                <HousePicker communities={communities} value={newHouse} shopValue={newShop} disabled={newBusy}
                  placeholder="输入房号、业主姓名、商铺号或商铺名称"
                  onPick={picked => { setNewHouse(picked); setNewShop(null); setNewErr(''); }}
                  onShopPick={picked => { setNewShop(picked); setNewHouse(null); setNewKind('paid'); setNewErr(''); }}
                  onClear={() => { setNewHouse(null); setNewShop(null); }}
                  onIncomplete={() => { setNewHouse(null); setNewShop(null); }} />
                {newHouse?.houseId ? <p className="muted">业主：{newHouse.ownerName || '未登记'}</p> : null}
                <h3 className="registration-label">登记类型</h3>
                <div className="registration-types">
                  <button className={`chip ${newKind === 'paid' ? 'on' : ''}`} aria-pressed={newKind === 'paid'} disabled={newBusy} onClick={() => setNewKind('paid')}>新办车牌（按月收费）</button>
                  {!newShop && <button className={`chip ${newKind === 'family' ? 'on' : ''}`} aria-pressed={newKind === 'family'} disabled={newBusy} onClick={() => setNewKind('family')}>亲情车（免费）</button>}
                </div>
                {newErr ? <div className="note" style={{ background: 'var(--dang-w)', color: 'var(--dang)', margin: '12px 0' }}>{newErr}</div> : null}
                <div style={{ marginTop: 16 }}>
                  <button className="btn p" style={{ width: '100%' }} disabled={newBusy || (!newHouse?.houseId && !newShop?.buildingId)} onClick={() => void createIntakeNow()}>
                    <Icon name="plus" size={16} />{newBusy ? '正在创建登记…' : '工作人员直接登记'}
                  </button>
                  <p className="muted">{newShop ? '也可在下一步请商铺联系人扫码填写。' : '也可在下一步邀请住户扫码填写。'}</p>
                </div>
              </>
            ) : (
              <>
                <Cashier key={newQr.id} embeddedIntakeId={newQr.id} onExistingPlate={setExistingRenewal} onBusyChange={setNewBusy} />
                {newErr && <p role="alert">{newErr}</p>}
                <button className="btn" style={{marginTop:16}} disabled={newBusy} onClick={()=>void createIntakeNow(true)}>为同户另办一辆车</button>
                <button className="btn" style={{ marginTop: 16 }} disabled={newBusy} onClick={() => { setNewQr(null); setNewHouse(null); setNewShop(null); setNewErr(''); }}>重新选房号</button>
              </>
            )}
          </div>
        </Sheet>
      ) : null}

    </>
  );
}

function DeviceReceipts({rows,refresh,retry}: {rows:ParkingQueryRow[];refresh:()=>void;retry:()=>void}) {
  const databases=(['parking1','parking2'] as const).filter(db=>rows.some(row=>row.database===db));
  const retryable=databases.some(db=>{
    const matches=rows.filter(row=>row.database===db);
    return matches.length===1 && matches[0].fields.PmsMeta__DeviceRead==='v1' &&
      parkingChannelResults(db,matches[0].fields).some(item=>!item.done);
  });
  return <>{databases.map(db=>{
    const matches=rows.filter(row=>row.database===db);
    if(!matches.length) return null;
    const fields=matches[0].fields, phase=db==='parking1'?'一期':'二期';
    const channels=parkingChannelResults(db,fields);
    const ready=fields.PmsMeta__DeviceRead==='v1';
    const remaining=channels.filter(item=>!item.done);
    const title=phase+'设备下发回执';
    return <section key={db} className="veh-receipts" aria-label={title}>
      <header><b><Icon name="cpu" size={17}/>{title}</b>
        {db===databases[0] && <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
          <button className="btn sm" onClick={refresh}><Icon name="refresh" size={15}/>只查回执</button>
          {retryable && can('business','edit') && <button className="btn sm" onClick={retry}>重试未完成通道</button>}
        </div>}
      </header>
      {matches.length!==1 ? <p>{phase}有多条同车牌登记，请先核对车辆档案。</p>
        : !ready ? <p>{fields.PmsMeta__DeviceRead==='configuration'?'通道配置有变化，请联系现场人员核对。':
          '未取得各通道回执。请点“只查回执”按完整车牌查询。'}</p>
        : !channels.length ? <p>未查到现行授权通道。</p>
        : <><p>当前档案有效期至 {field(fields,'expiry').slice(0,10)||'待核对'} · 已确认 {channels.length-remaining.length}/{channels.length} · 查询不会下发设备</p>
          <ul>{channels.map(item=><li key={item.n}><span>{item.name}</span>
            <span className={'tag '+(item.done?'ok':item.offline||item.state==='failed'?'dang':'warn')}>{item.label}</span>
          </li>)}</ul>
          {remaining.some(item=>item.offline) && <p>连接失败或超时的通道需要人工检查电源和网络，恢复后再重试。已完成的通道不受影响。</p>}
        </>}
    </section>;
  })}</>;
}

/** 单张车牌的完整档案卡：车库授权清单 + 旧库 vs PMS 信息 + 写操作入口 */
function VehicleCard({ plate, rows, cloud, onChanged, expanded, onToggle, onReceipts }: { onReceipts:()=>void; expanded: boolean; onToggle: () => void; plate: string; rows: ParkingQueryRow[]; cloud: CloudState; onChanged: (requeryTerm?: string) => void }) {
  const [op, setOp] = useState<'renew' | 'download' | 'retryDownload' | 'pmsOwner' | null>(null);  const first = rows[0];
  const identity = vehicleIdentity(field(first?.fields, 'identity'));
  const family = identity === '亲情车' && rows.every(r => vehicleIdentity(field(r.fields, 'identity')) === '亲情车');
  const note = rows.map((r) => field(r.fields, 'note', true)).find(Boolean) || '';
  const expiry = rows.map((r) => field(r.fields, 'expiry')).find(Boolean) || '';
  const shop = rows.find(row => row.matchedShop)?.matchedShop;
  const pms = rows.find((r) => r.pmsMatch)?.pmsMatch || null;
  const cloudKnown = cloud !== undefined && cloud !== 'loading';
  const civilAuthorized = cloudKnown && cloud ? (cloud as DeliyunVehicle).civilDefenseAuthorized : false;
  const plateQ = encodeURIComponent(plate);
  const expireDays = expiry ? daysLeft(expiry) : null;

  return (
    <Card className="veh-card">
      <button type="button" className="veh-head" aria-expanded={expanded} onClick={onToggle} style={{ width: '100%', background: 'transparent', border: 0, cursor: 'pointer', textAlign: 'left' }}>
        <span className="veh-plate">{plate}</span>
        <span className={`tag ${identityTone(identity)}`}>{identity}</span>
        {rows.map((r) => <span key={r.database} className="veh-db">{dbLabel(r.database)}
          {family && (field(r.fields, 'expiry') ? ' · 授权至 ' + field(r.fields, 'expiry').slice(0,10) : ' · 授权日期待核对')}
        </span>)}
        {!family && expireDays !== null ? (
          <span className={`pill ${expireDays < 0 ? 's-dang' : expireDays <= 30 ? 's-pend' : 's-done'}`} style={{ marginLeft: 'auto' }}>
            {expireDays < 0 ? `已过期 ${-expireDays} 天` : `剩 ${expireDays} 天到期`}
          </span>
        ) : null}
        <span>{expanded ? '收起' : '展开'}</span>
      </button>
      {expanded && <>
      <div className="veh-section-t">车库授权清单</div>
      <div className="veh-garages">
        {GARAGES.map((gdef) => {
          const st = garageState(rows, gdef);
          const isCivil = gdef.key === 'civil';
          const authed = isCivil ? civilAuthorized : st.authorized;
          let tag: { text: string; cls: string };
          if (isCivil) {
            tag = !cloudKnown ? { text: '人防状态查询中', cls: 's-warn' }
              : civilAuthorized ? { text: '德立云已授权', cls: 's-done' }
                : { text: '德立云未授权', cls: '' };
          } else if (!st.present) {
            tag = { text: '该库无此车牌', cls: '' };
          } else if (family && st.authorized) {
            tag = { text: '已授权', cls: 's-done' };
          } else if (st.authorized && gdef.db==='parking2' && rows.some(r=>r.database==='parking2' && r.fields.PmsMeta__DeviceRead)) {
            tag = { text: '已授权 · 见下方设备回执', cls: 's-pend' };
          } else if (st.authorized && st.legacyDownloadStatus === 'normal') {
            tag = { text: '已授权 · 旧库下载正常', cls: 's-done' };
          } else if (st.authorized && st.legacyDownloadStatus === 'pending') {
            tag = st.downloaded ? { text: '已授权 · 通道已标记下载', cls: 's-done' } : { text: '已授权 · 旧库待下载', cls: 's-warn' };
          } else if (st.authorized && st.downloaded) {
            tag = { text: '已授权 · 旧库标记已下载', cls: 's-done' };
          } else if (st.authorized) {
            tag = { text: '已授权 · 旧库下载状态未知', cls: 's-warn' };
          } else {
            tag = { text: '未授权', cls: '' };
          }
          return (
            <div key={gdef.key} className={`veh-garage ${authed ? 'on' : ''}`}>
              <Icon name={authed ? 'ok-fill' : 'car'} size={16} />
              <b>{gdef.label}</b>
              <span className={`pill ${tag.cls}`}>{tag.text}</span>
            </div>
          );
        })}
      </div>

      {family ? <details><summary>设备诊断</summary><DeviceReceipts rows={rows} refresh={onReceipts} retry={()=>setOp('retryDownload')}/></details> : <DeviceReceipts rows={rows} refresh={onReceipts} retry={()=>setOp('retryDownload')}/>}
      <div className="veh-panels">
        <div className="veh-panel">
          <div className="veh-panel-t">旧停车系统信息</div>
          {rows.map((r) => (
            <dl key={r.database} className="veh-dl">
              <dt>{dbLabel(r.database)} 车主姓名</dt><dd>{field(r.fields, 'ownerName', true) || '—'}</dd>
              <dt>房号</dt><dd>{field(r.fields, 'room', true) || '—'}</dd>
              <dt>电话</dt><dd>{field(r.fields, 'phone', true) || '缺电话'}</dd>
              <dt>旧库车型</dt><dd>{field(r.fields, 'vehicleModel') || '未读取'}</dd>
              <dt>车位</dt><dd>{field(r.fields, 'space') || '—'}</dd>
              <dt>有效期</dt><dd>{(field(r.fields, 'begin') || '—')} ~ {(field(r.fields, 'expiry') || '—')}</dd>
            </dl>
          ))}
          {note ? <div className="veh-note">备注：{note}</div> : null}
        </div>
        <section className="veh-panel" aria-label="德立云系统信息">
          <div className="veh-panel-t">德立云系统信息</div>
          {cloud && cloud !== 'loading' ? (
            <dl className="veh-dl">
              <dt>车主（所属人员）</dt><dd>{cloud.ownerName?.trim() || '未登记'}</dd>
              <dt>手机号</dt><dd>{cloud.ownerPhone?.trim() || '未登记'}</dd>
              <dt>住址</dt><dd>{cloud.address?.trim() || (/^\d+[/－-]\d+[/－-]\d+$/.test(cloud.ownerName?.trim() || '') ? '未登记；所属人员房号 ' + cloud.ownerName : '未登记')}</dd>
              <dt>有效期</dt><dd>{cloud.beginDate || '未提供起始日'} ~ {cloud.endDate || '未提供截止日'}</dd>
              <dt>德立云计费类型</dt><dd>{cloud.cardType?.trim() || '未读取'}</dd>
              <dt>对应PMS身份</dt><dd>{deliyunVehicleIdentity(cloud) || '待确认'}</dd>
              <dt>德立云车型</dt><dd>{cloud.carType?.trim() || '未读取'}</dd>
            </dl>
          ) : <div className="muted">{cloud === 'loading' ? '正在读取德立云车辆资料…' : cloud === null ? '德立云未查到该车牌' : '尚未取得德立云资料'}</div>}
        </section>
        <div className="veh-panel">
          <div className="veh-panel-t">PMS 系统业主信息</div>
          {pms ? (
            <dl className="veh-dl">
              <dt>业主</dt><dd>{pms.name || '—'}{pms.status === 'disabled' ? <span className="pill s-dang" style={{ marginLeft: 6 }}>已停用</span> : null}</dd>
              <dt>电话</dt><dd>{pms.phone || '—'}</dd>
              <dt>房号</dt><dd>{shop && shop.houseId === pms.houseId ? shop.address : pms.house ? `${pms.house.communityName || ''} ${pms.house.buildingNo}/${pms.house.roomNo}` : '—'}</dd>
              <dt>匹配方式</dt><dd className="muted">按{pms.matchedBy === 'phone' ? '电话' : pms.matchedBy === 'name' ? '姓名' : '房号'}匹配{pms.contactNote ? ` · ${pms.contactNote}` : ''}</dd>
            </dl>
          ) : (
            shop ? <dl className="veh-dl"><dt>匹配商铺</dt><dd>{shop.address}</dd><dt>业主</dt><dd>该商铺尚未关联业主档案</dd></dl> :
            <div className="empty" style={{ padding: '14px 0' }}>未匹配到 PMS 房号 / 业主</div>
          )}
        </div>
      </div>

      {pms?.houseId ? <OwnerBusinessContact key={pms.houseId} houseId={pms.houseId} preferredOwnerId={pms.userId} source="parking" onSaved={() => onChanged()} /> : null}
      <div className="veh-ops">
        <button className="btn p sm" onClick={() => setOp('renew')}><Icon name="cash" size={15} />续期收费</button>
        <VehicleActions plate={plate} rows={rows} cloud={cloud} onChanged={onChanged}>
          <button className="btn sm" onClick={() => setOp('pmsOwner')}><Icon name="plus" size={15} />补建PMS业主</button>
          <button className="btn sm" disabled={!can('business','edit')} onClick={() => setOp('download')}><Icon name="download" size={15} />下发设备</button>
        </VehicleActions>
      </div>
      {!family && <div className="veh-hint">核对设备同步状态请用“只查回执”。“下发设备”会写入现场下载队列。</div>}

      {op === 'renew' ? (
        <RenewalCheckout plate={plate} rows={rows} cloud={cloud}
          onClose={() => setOp(null)} onDone={() => { setOp(null); onChanged(); }} />
      ) : null}
      {op === 'pmsOwner' ? (
        <CreatePmsOwnerSheet plate={plate} rows={rows} onClose={() => setOp(null)} onDone={() => { setOp(null); onChanged(); }} />
      ) : null}
      {op === 'download' || op === 'retryDownload' ? (
        <DownloadSheet retryOnly={op==='retryDownload'} plate={plate} rows={rows} cloud={cloud}
          onClose={() => setOp(null)} onDone={(term) => { setOp(null); if (term) onReceipts(); else onChanged(); }} />
      ) : null}
      </>}
    </Card>
  );
}
