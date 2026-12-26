import { legacyParkingRoomField } from '@pms/shared-types';
import { useContext, useId } from 'react';
import { parkingRoomAddress } from '@pms/shared-types';
import { ChargeAttempted } from './charge-validation';
import { moneyInputProps } from '@/lib/money-input';
import RegistrationPermit from './RegistrationPermit';
import LegacyStartDate from '@/components/LegacyStartDate';
import DateInput from '@/components/DateInput';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { accessCardIssuance, request } from '@pms/api-client';
import VehicleActions from '../vehicle-ops/VehicleActions';
import type { DeliyunVehicle, ParkingQuery } from '@pms/api-client/src/endpoints/access-card-issuance';
import Icon from '@/components/Icon';
import { dayjs, money } from '@/lib/format';
import { field as fieldOf, vehicleIdentity, identityTone, deliyunVehicleIdentity as deliyunIdentity } from '@/lib/parking-fields';
import NewPlateCard, { canEnterVehicleDetails, type Intake } from './NewPlateCard';
import { PAID_GARAGE_KEYS, propertySpaceLabels } from '@/lib/garage-selection';
import VehicleClassChoices, { vehicleClassCaption } from './VehicleClassChoices';
import RenewalMonths from './RenewalMonths';
import { Sheet } from '@/components/ui';
import { vehicleIntakeOperation } from '@/lib/vehicle-intake-operation';



/** 旧库车辆身份：列名有 Car_Brand / Car_Beand / CarLei / 车辆类型 多种写法，走别名组读 */
const identityOf = (f: Record<string, unknown>): string | null => {
  const raw = fieldOf(f as never, 'identity');
  return raw ? vehicleIdentity(raw) : null;
};

/* ───── 类型 ───── */
export interface ParkRule { id: number; serviceType: string; name: string; communityId: number | null; unitPriceCents: number; enabled: boolean; config?: { parkingTarget?: string; parkingTargets?: string[]; vehicleClass?: string; isDefault?: boolean; priceMode?: 'table' | 'monthly'; tiers?: Array<{ months: number; amountCents: number }> } | null }
export interface ParkTarget { key: string; label: string; short?: string; system: 'deliyun' | 'local'; billing: 'vehicle' | 'space'; deliyunPark?: string; database?: string }
export interface ParkHouse { id: number | null; shopBuildingId?: number; communityId: number | null; lane?: string | null; buildingNo: string; roomNo: string; communityName?: string | null; owner?: { id: number | null; name?: string | null; phone?: string | null } | null }
export type SystemRef =
  | { kind: 'local'; database: 'parking1' | 'parking2'; sourceRecordId: string; previousEndDate: string | null; label: string; queryId?: number; targetKey?: string }
  | { kind: 'deliyun'; park: string; label: string; queryId?: number };
interface RecordedPayment {
  txnNo: string; paidAt: string; amountCents: number; startDate: string | null; endDate: string | null;
}
interface Estimate { unitPriceCents: number; quantity: number; startDate: string | null; endDate: string | null; amountCents: number; standardAmountCents?: number | null; requiresReview?: boolean; summary: string; breakdown?: string; vehicleClass?: string | null; recordedPaymentsToday?: RecordedPayment[] | null }

/** 一辆车在某套停车系统里的一条登记 */
interface Lot {
  key: string; system: 'local' | 'deliyun'; label: string; targetKey: string | null;
  spaceChoices?: string[]; propertySpace?: string | null; space: string | null; spaceFromNote: boolean; endDate: string | null; garages: string[];
  ref: SystemRef;
}
function parkingDisplayLines(lots: Lot[]) {
  return lots.flatMap(lot => {
    const labels = lot.system === 'local' && lot.garages.length ? lot.garages : [lot.label];
    return labels.map(label => ({ key: `${lot.key}:${label}`, lot, label,
      hasSpace: lot.system === 'deliyun' || label === '二期大车库' }));
  });
}

export interface Car { rows?: ParkingQuery['rows']; plate: string; identity: string | null; lots: Lot[]; mismatch?: { dates: string[]; latest: string } | null }
export type { Lot };

export interface ParkingCart {
  plate: string; rule: ParkRule; months: number; currentEndDate: string | null;
  collectionDate?: string;
  mainSpaceNo?: string; civilSpaceNo?: string; legacyStartDate?: string; estimate: Estimate; systems: SystemRef[]; systemsLabel: string;
  /** 新办车牌：扫码登记单编号（车牌由业主填，可能还没填） */
  intakeId?: number;
  /** 非标准续期：自定起止日期 + 手填实收金额，提交后等物业经理审核 */
  custom?: { startDate: string; endDate: string; manualAmountCents: number; reason: string; standardAmountCents: number | null } | null;
}

interface DeliyunRow { id: string; plate: string; parkingSpace?: string | null; cardNo: string | null; cardType: string | null; endDate: string | null; garageNames: string[]; civilDefenseAuthorized: boolean; cardPoolId: string | null }
interface Household {
  boundPlates?: string[];
  supersededPlates?: string[];
  propertySpaces?: Array<{plate:string; garage:string; spaceNo:string}>;
  room: string; roomTerm: string | null; targets: ParkTarget[]; localDatabases: string[];
  deliyun: Array<{ targetKey: string; label: string; park: string; ok: boolean; error: string | null; rows: DeliyunRow[] }>;
}

/* ───── 工具 ───── */
/** 业主手机填写页的地址（和当前前端同源，部署在哪个子路径都对） */
export const formBase = () => `${window.location.origin}${import.meta.env.BASE_URL.replace(/\/+$/, '')}/m/plate`;
const normPlate = (p: string) => (p || '').replace(/[\s·.．・]/g, '').toUpperCase();
const day = (v: unknown) => { const s = String(v ?? '').trim(); return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null; };
const roomKey = (v: string) => {
  const parts = (v || '').trim().split(/[/\-－—\s]+/).filter(Boolean).map((p) => p.replace(/^0+(?=\d)/, ''));
  return parts.length >= 2 ? parts.slice(-3).join('/') : '';
};
const sameRoom = (a: string, b: string) => {
  const x = roomKey(a); const y = roomKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const xs = x.split('/'); const ys = y.split('/');
  return xs.length !== ys.length && xs.slice(-2).join('/') === ys.slice(-2).join('/');
};
const field = (f: Record<string, unknown>, re: RegExp) => {
  const k = Object.keys(f).find((x) => re.test(x));
  const v = k ? f[k] : null;
  return v === null || v === undefined || String(v).trim() === '' ? null : String(v).trim();
};
/** 旧库 P_Effective：256 位，第 n 位为 1 = 通道 n 已授权（与旧停车页同一套映射） */
const channels = (bits: string | null) => (bits ? Array.from(bits).flatMap((b, i) => (b === '1' ? [i + 1] : [])) : []);
function localGarages(database: string, effective: string | null): Array<{ label: string; targetKey: string }> {
  const on = channels(effective);
  const has = (cs: number[]) => cs.some((c) => on.includes(c));
  if (database === 'parking1') return has([5, 7]) ? [{ label: '一期地面车库', targetKey: 'local:phase1_parking' }] : [];
  const out: Array<{ label: string; targetKey: string }> = [];
  if (has([9, 11, 13])) out.push({ label: '二期地面车库', targetKey: 'local:phase2_parking' });
  if (has([15, 17, 19, 21])) out.push({ label: '二期大车库', targetKey: 'local:phase2_main_garage' });
  return out;
}
const spaceFromNote = (note: string | null) => {
  const m = (note || '').match(/(?:民防|人防|地库|大车库)?\s*([A-Za-z]?\d{1,4}[A-Za-z]?)\s*号?\s*车位/);
  return m ? m[1] : null;
};
const expired = (d: string | null) => !d || dayjs(d).isBefore(dayjs(), 'day');
const PAY_EN: Record<string, string> = { 现金: 'cash', 微信: 'wechat', 支付宝: 'alipay', 银行转账: 'bank', 转账: 'bank' };
export const payCode = (label: string) => PAY_EN[label] || (/微信|wechat/i.test(label) ? 'wechat' : /支付宝|alipay/i.test(label) ? 'alipay' : /现金|cash/i.test(label) ? 'cash' : /银行|转账|bank/i.test(label) ? 'bank' : 'other');

/**
 * 停车缴费：选中住户即查出这一户在各停车系统登记的车（车牌、车库、车位号、有效期），
 * 前台点一辆车、选月数，按收费标准算钱；收款后执行层把同一辆车在各系统的有效期一起续上。
 */
/** Deep-link integration: Cashier passes focusedIntake={linkedIntake}; keep ordinary household checkout unchanged. */
export default function ParkingTab({ house, rules, onCart, initialPlate, selectedVehicle, focusedIntake, staffRegistration = false, renewalOnly = false, onIntakeChange, collectionDate, onHousePlates }: { onHousePlates?: (houseId:number, plates:{plateNo:string;validUntil:string|null}[])=>void; house: ParkHouse; rules: ParkRule[]; onCart: (items: ParkingCart[], ready: boolean) => void; initialPlate?: string | null; selectedVehicle?: { plateNo: string; houseId: number | null }; focusedIntake?: Intake; staffRegistration?: boolean; renewalOnly?: boolean; onIntakeChange?: (intake: Intake) => void; collectionDate?: string }) {
  const plateOnly = house.id == null && !house.shopBuildingId;
  const [hh, setHh] = useState<Household | null>(null);
  const [hhErr, setHhErr] = useState('');
  const [local, setLocal] = useState<{ state: 'idle' | 'loading' | 'done' | 'partial' | 'failed'; rows: ParkingQuery['rows']; error?: string }>({ state: 'idle', rows: [] });
  const selectionMade = useRef(false);
  const [picked, setPicked] = useState<string[]>([]);
  // 按车牌查到的旧库记录：房号写错（如 198-36-401朋友）也能带出来，旧页就是这么查的
  const [plateRows, setPlateRows] = useState<ParkingQuery['rows']>([]);
  // 房号文本（弄/号/室），hh 没回来也能直接查旧库
  const roomTermOf = (h: ParkHouse) => [h.lane?.replace(/弄$/, ''), h.buildingNo, h.roomNo].filter(Boolean).join('/');
  const [carts, setCarts] = useState<Record<string, ParkingCart | null>>({});
  const [lookupDone, setLookupDone] = useState(false);
  const [reload, setReload] = useState(0);
  // 新办车牌 / 亲情车：这一户还没办完的扫码登记
  const [intakes, setIntakes] = useState<Intake[]>([]);
  const [newBusy, setNewBusy] = useState(false);
  const [newErr, setNewErr] = useState('');
  const [entryKind, setEntryKind] = useState<'paid' | 'family' | null>(null);
  const creatingIntake = useRef(false);
  useEffect(() => {
    let alive = true;
    setIntakes([]); setNewErr('');
    // A deep link is one registration, not every unpaid registration in the house.
    // The parent already resolved this exact ID against the authorized address tree.
    if (focusedIntake) {
      if (focusedIntake.houseId !== house.id || (focusedIntake.shopBuildingId ?? null) !== (house.shopBuildingId ?? null)) setNewErr('本次登记与所选房产不一致，不能收费');
      else setIntakes([focusedIntake]);
    } else if (house.id != null || house.shopBuildingId) {
      request<Intake[]>({ url: '/vehicle-intakes', query: { houseId: house.id ?? undefined, shopBuildingId: house.shopBuildingId, open: '1' } })
        .then((r) => { if (alive) setIntakes(current => [...current, ...r.filter(row => !current.some(i => i.id === row.id))]); })
        .catch((e) => { if (alive) setNewErr(e instanceof Error ? e.message : '读取新办登记失败，请重试'); });
    }
    return () => { alive = false; };
  }, [house.id, house.shopBuildingId, focusedIntake]);
  // 车牌分类（业主车 / 租客车 …）：决定续期按哪套收费标准
  const [tags, setTags] = useState<Record<string, string>>({});
  const [draftClasses, setDraftClasses] = useState<Record<string,string>>({});
  useEffect(() => { setDraftClasses({}); }, [house.id, reload]);
  useEffect(() => { setDraftClasses(t => Object.fromEntries(Object.entries(t).filter(([plate]) => picked.includes(plate)))); }, [picked]);
  const [selectedEntry, setSelectedEntry] = useState<{ id: number; staff: boolean } | null>(null);
  const createIntake = async (kind: 'paid' | 'family', anotherVehicle = false, staff = true) => {
    if (creatingIntake.current || (house.id == null && !house.shopBuildingId)) return;
    creatingIntake.current = true; setNewBusy(true); setNewErr('');
    const operation = vehicleIntakeOperation(house.shopBuildingId ? `shop:${house.shopBuildingId}` : house.id!, kind, anotherVehicle);
    try {
      const address = house.shopBuildingId ? { shopBuildingId: house.shopBuildingId } : { houseId: house.id };
      const r = await request<Intake>({ method: 'POST', url: '/vehicle-intakes', data: { ...address, kind, formBase: formBase(), operationKey: operation.operationKey, anotherVehicle: operation.anotherVehicle } });
      operation.resolve();
      setIntakes((l) => [r, ...l.filter(i => i.id !== r.id)]);
      setSelectedEntry({ id: r.id, staff });
      setEntryKind(null);
    } catch (e) { operation.onFailure(e); setNewErr(e instanceof Error ? e.message : '生成失败，重试将继续原操作'); }
    finally { creatingIntake.current = false; setNewBusy(false); }
  };

  // 选中住户 → 查德立云（服务端）+ 发起本地旧库查询（现场助手）
  useEffect(() => {
    let alive = true;
    selectionMade.current = false;
    setLookupDone(false);
    setHh(null); setHhErr(''); setLocal({ state: 'idle', rows: [] }); setPlateRows([]); setPicked([]); setCarts({}); onCart([], false);
    // 德立云（household-parking）可能十几秒；本地旧库查询不依赖它，先发出去，谁先回谁先显示
    const household = (async () => {
      const data = house.id == null ? undefined : await request<Household>({ url: '/business/household-parking', query: { houseId: house.id }, timeout: 40000 });
      if (!alive) return;
      const civilTarget = data?.targets.find(t => t.key === PAID_GARAGE_KEYS.civil);
      if (renewalOnly && initialPlate && (plateOnly || civilTarget)) {
        const found = await accessCardIssuance.deliyunVehiclesByPlate(initialPlate);
        if (!alive) return;
        const exact = found.rows.filter(row => normPlate(row.plate) === normPlate(initialPlate));
        if (exact.length > 1) throw new Error('人防同牌记录不唯一，请核对后再续期');
        const base = data ?? {room:'', roomTerm:null, targets:[], localDatabases:['parking1','parking2'], deliyun:[]};
        const combined = { ...base, deliyun: [...base.deliyun.filter(d => d.targetKey !== PAID_GARAGE_KEYS.civil),
          {targetKey:PAID_GARAGE_KEYS.civil, label:'二期人防车库', park:'枫桦景苑', ok:true, error:null,
            rows:exact.filter(row => row.civilDefenseAuthorized)}] };
        setHh(combined);
        return combined;
      }
      if (data) setHh(data);
      return data;
    })().catch(e => { if (alive) setHhErr(e instanceof Error ? e.message : '查询失败'); });
    void (async () => {
      {
        setLocal({ state: 'loading', rows: [] });
        try {
          // 房号查询和按车牌查询并发发起、轮询间隔 500ms（旧页一圈就出结果，慢在等和串行）
          const poll = async (term: string) => {
            let q = await accessCardIssuance.createParkingQuery(term);
            for (let i = 0; i < 80 && alive && (q.status === 'pending' || q.status === 'running'); i += 1) {
              await new Promise((ok) => { window.setTimeout(ok, 500); });
              if (!alive) return q;
              q = await accessCardIssuance.parkingQuery(q.id);
            }
            return q;
          };
          // 两路各回各显示：按车牌那条先回来就先出这辆车，房号那条回来再补本户其它车
          let completed = 0;
          const failures: string[] = [];
          async function track(label: string, lookup: () => Promise<void>) {
            try { await lookup(); completed++; }
            catch (error) { failures.push(label + '：' + (error instanceof Error ? error.message : '查询失败')); }
          }
          const queried = new Set<string>();
          async function queryPlate(value: string, label: string) {
            const plate = normPlate(value);
            if (!plate || queried.has(plate) || !alive) return;
            queried.add(plate);
            await track(label + ' ' + plate, async () => {
              const result = await poll(plate);
              if (!alive) return;
              if (result.status !== 'completed') throw new Error(result.error || '车牌查询未完成，请重查');
              const exact = result.rows.filter(row => normPlate(field(row.fields, /^p_plate$/i) || '') === plate);
              setPlateRows(rows => [...rows, ...exact.map(row => ({ ...row, queryId: result.id }))]);
            });
          }
          const room = roomTermOf(house);
          const singlePlateRenewal = !!(renewalOnly && initialPlate);
          const roomJob = !singlePlateRenewal && /^\d+(?:\/\d+){1,2}$/.test(room) ? track('房号 ' + room, async () => {
            const result = await poll(room);
            if (!alive) return;
            if (result.status !== 'completed') throw new Error(result.error || '现场停车库查询未完成，请重查');
            setLocal({ state: 'loading', rows: result.rows.map(row => ({ ...row, queryId: result.id })) });
          }) : Promise.resolve();
          const boundJob = household.then(async data => {
            if (singlePlateRenewal || !data?.localDatabases.length) return;
            for (const plate of data.boundPlates || []) await queryPlate(plate, '绑定车牌');
          });
          await Promise.all([roomJob, boundJob, initialPlate ? queryPlate(initialPlate, '所选车牌') : Promise.resolve()]);
          if (!alive) return;
          if (failures.length) setLocal(prev => ({ ...prev, state: completed ? 'partial' : 'failed', error: failures.join('；') }));
          else { setLocal(prev => ({ ...prev, state: 'done' })); setLookupDone(true); }
        } catch (e) { if (alive) setLocal({ state: 'failed', rows: [], error: e instanceof Error ? e.message : '现场库查询失败' }); }
      }
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [house.id, initialPlate, renewalOnly, reload]);

  const lookupPlates = [...new Set([
    ...[...local.rows,...plateRows].map(row => normPlate(field(row.fields, /^p_plate$/i) || '')),
    ...(hh?.deliyun ?? []).flatMap(d => d.rows.map(r => normPlate(r.plate))),
  ].filter(Boolean))].sort().join(',');
  const spaceKey = JSON.stringify([house.id,lookupPlates,reload]);
  const [cardSpaces,setCardSpaces] = useState<{key:string;rows:NonNullable<Household['propertySpaces']>}>();
  useEffect(() => {
    if (house.id == null || !lookupPlates) return;
    let active = true;
    request<NonNullable<Household['propertySpaces']>>({url:'/business/household-plate-spaces',query:{houseId:house.id,plates:lookupPlates}})
      .then(rows => { if (active) setCardSpaces({key:spaceKey,rows}); }).catch(() => undefined);
    return () => { active = false; };
  }, [spaceKey]);

  const ambiguousDatabases = useMemo(() => new Set(plateOnly ? ['parking1', 'parking2'].filter(database =>
    plateRows.filter(row => row.database === database).length > 1) : []), [plateOnly, plateRows]);
  // 合并成「一辆车 → 多套系统里的登记」
  const cars = useMemo<Car[]>(() => {

    const map = new Map<string, Car>();
    const car = (p: string, identity: string | null) => {
      const k = normPlate(p);
      if (!map.has(k)) map.set(k, { plate: k, identity, lots: [] });
      const c = map.get(k)!;
      if (!c.identity && identity) c.identity = identity;
      return c;
    };
    const bound = new Set((hh?.boundPlates || []).map(normPlate));
    const superseded = new Set((hh?.supersededPlates || []).map(normPlate));
    const selectedPlate = normPlate(selectedVehicle?.plateNo || '');
    if ((local.state === 'loading' || local.state === 'idle') && selectedPlate && selectedVehicle?.houseId === house.id &&
        selectedPlate === normPlate(initialPlate || '') && !superseded.has(selectedPlate)) car(selectedPlate, null);
    for (const plate of bound) {
      if (!superseded.has(plate)) car(plate, null);
    }
    const boundSpace = (plate:string, garage:string) => {
      const rows = (cardSpaces?.key === spaceKey ? cardSpaces.rows : hh?.propertySpaces ?? []).filter(row => normPlate(row.plate) === normPlate(plate) && row.garage === garage);
      return [...new Set(rows.map(row => row.spaceNo).filter(Boolean))].sort();
    };
    const seenRecord = new Set<string>();
    for (const row of [...local.rows, ...plateRows]) {
      const db = String(row.database || '').toLowerCase();
      // 房号那路和车牌那路会各带回同一条旧库记录 → 按 库+主键 去重，否则「一期地面车库」显示两遍
      const recordId = field(row.fields, /^p_id$/i) ?? '';
      const recKey = `${db}:${recordId}`;
      if (seenRecord.has(recKey)) continue;
      if (hh && !hh.localDatabases.includes(db)) continue;
      if (plateOnly && (ambiguousDatabases.has(db) || !['parking1', 'parking2'].includes(db) || !/^[1-9]\d*$/.test(recordId))) continue;
      const f = row.fields as Record<string, unknown>;
      const owner = legacyParkingRoomField(f)?.value || '';
      const p = field(f, /^p_plate$/i) || field(f, /plate|carno/i);
      if (!p) continue;
      const exactSelection = (plateOnly || hh?.localDatabases.includes(db)) && selectedVehicle?.houseId === house.id && !!initialPlate &&
        normPlate(selectedVehicle.plateNo) === normPlate(initialPlate) && normPlate(p) === normPlate(initialPlate) && plateRows.includes(row);
      const parkingRoom = parkingRoomAddress(owner, row.database);
      const selectedRoom = roomTermOf(house);
      const matchesRoom = parkingRoom ? parkingRoom.key === parkingRoomAddress(selectedRoom, row.database)?.key
        : sameRoom(owner, selectedRoom);
      if (!exactSelection && !(bound.has(normPlate(p)) && plateRows.includes(row)) && !matchesRoom) continue;
      seenRecord.add(recKey);
      const note = field(f, /^p_note$/i);
      const spaceCol = field(f, /^p_spaces?$/i) || field(f, /parkno|spaceno|berth/i);
      const garages = localGarages(db, field(f, /^p_effective$/i));
      const main = garages.find((g) => g.targetKey === 'local:phase2_main_garage');
      const target = main ?? garages[0] ?? null;
      const targetKey = target?.targetKey ?? (db === 'parking1' ? 'local:phase1_parking' : 'local:phase2_parking');
      const end = day(field(f, /^end_time$/i) || field(f, /end|expire/i));
      const label = garages.length ? garages.map((g) => g.label).join('、') : db === 'parking1' ? '一期停车库（未授权车库）' : '二期停车库（未授权车库）';
      const spaceChoices = main && !spaceCol ? boundSpace(p,'main') : [];
      const cardSpace = spaceChoices.length === 1 ? spaceChoices[0] : null;
      const confirmedSpace = main ? spaceCol || cardSpace : null;
      const noteSpace = main && !confirmedSpace ? spaceFromNote(note) : null;
      const record = car(p, identityOf(f));
      (record.rows ??= []).push(row);
      record.lots.push({
        key: `local:${db}:${field(f, /^p_id$/i)}`, system: 'local', label, targetKey,
        spaceChoices, propertySpace: confirmedSpace, space: confirmedSpace || noteSpace, spaceFromNote: !!noteSpace, endDate: end, garages: garages.map((g) => g.label),
        ref: { kind: 'local', targetKey, database: db as 'parking1' | 'parking2', sourceRecordId: String(field(f, /^p_id$/i) || ''), queryId: (row as typeof row & { queryId?: number }).queryId, previousEndDate: end, label },
      });
    }
    for (const d of hh?.deliyun ?? []) {
      for (const r of d.rows) {
        const civil = d.targetKey === PAID_GARAGE_KEYS.civil;
        const spaceChoices = civil && !r.parkingSpace && !r.cardNo ? boundSpace(r.plate,'civil') : [];
        const space = r.parkingSpace || r.cardNo || (spaceChoices.length === 1 ? spaceChoices[0] : null);
        car(r.plate, deliyunIdentity(r)).lots.push({
          key: `deliyun:${d.park}:${r.id}`, system: 'deliyun', label: d.label, targetKey: d.targetKey,
          // 枫桦景苑人防接口将车位号保存在 cardNo，新办回读也校验此字段。
          spaceChoices, propertySpace: civil ? space : null, space, spaceFromNote: false, endDate: day(r.endDate), garages: r.garageNames || [],
          ref: { kind: 'deliyun', park: d.park, label: d.label, ...(plateOnly ? {queryId: (plateRows.find(row => normPlate(field(row.fields, /^p_plate$/i) || '') === normPlate(r.plate)) as {queryId?:number} | undefined)?.queryId} : {}) },
        });
      }
    }
    return [...map.values()].filter(car => !renewalOnly || normPlate(car.plate) === normPlate(initialPlate || '')).sort((a, b) =>
      Number(normPlate(b.plate) === normPlate(initialPlate || '')) - Number(normPlate(a.plate) === normPlate(initialPlate || '')) ||
      a.plate.localeCompare(b.plate));
  }, [hh, local.state, local.rows, plateRows, house, initialPlate, selectedVehicle, cardSpaces, spaceKey, renewalOnly, plateOnly, ambiguousDatabases]);

  useEffect(() => {
    if (house.id == null || !onHousePlates) return;
    onHousePlates(house.id, cars.map(car => ({
      plateNo:car.plate,
      validUntil:Array.from(new Set(car.lots.map(lot => lot.endDate).filter(Boolean))).join(' / ') || null,
    })));
  }, [house.id, cars, onHousePlates]);

  useEffect(() => {
    if (!cars.length) return;
    let active = true;
    request<Array<{ plate: string; vehicleClass: string }>>({ url: '/business/plate-tags', query: { plates: cars.map((c) => c.plate).join(',') } })
      .then((r) => { if (active) setTags(Object.fromEntries(r.map(x => [x.plate, x.vehicleClass]))); }).catch(() => undefined);
    return () => { active = false; };
  }, [cars.map((c) => c.plate).join(',')]); // eslint-disable-line react-hooks/exhaustive-deps

  const missPlate = initialPlate && lookupDone && !hhErr && !cars.some(c => normPlate(c.plate) === normPlate(initialPlate)) ? initialPlate : '';
  useEffect(() => {
    if (selectionMade.current || !initialPlate || focusedIntake) return;
    const match = cars.find(car => normPlate(car.plate) === normPlate(initialPlate));
    if (match) { selectionMade.current = true; setPicked([match.plate]); }
  }, [cars, initialPlate, focusedIntake]);
  const toggle = (pl: string) => {
    selectionMade.current = true;
    setPicked(p => p.includes(pl) ? p.filter(x => x !== pl) : [...p, pl]);
  };
  const setCart = useCallback((pl: string, c: ParkingCart | null) => setCarts((m) => (m[pl] === c ? m : { ...m, [pl]: c })), []);
  // 要一起收款的新办车牌（付费、还没收过款、没作废）
  const activeId = focusedIntake?.id ?? selectedEntry?.id;
  const visibleIntakes = intakes.filter(i => i.id === activeId);
  const hasUnsubmitted = intakes.some(i => i.kind === entryKind && i.status === 'waiting' && !i.transaction && !i.submittedAt);
  const chargeKeys = visibleIntakes.filter((i) => i.kind === 'paid' && !i.transaction && i.status !== 'void').map((i) => `新办#${i.id}`);
  useEffect(() => {
    const keys = [...(focusedIntake ? [] : picked), ...chargeKeys];
    const items = keys.map((pl) => carts[pl]).filter((c): c is ParkingCart => !!c);
    onCart(items, (!renewalOnly || !!hh && !hhErr) && keys.length > 0 && items.length === keys.length && (!picked.length || local.state === 'done' || local.state === 'partial'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picked, carts, chargeKeys.join(','), focusedIntake?.id, local.state, renewalOnly, hh, hhErr]);
  const updateIntake = useCallback((x: Intake) => { setIntakes((l) => l.map((i) => (i.id === x.id ? x : i))); onIntakeChange?.(x); }, [onIntakeChange]);
  const dropIntake = useCallback((id: number) => { setIntakes((l) => l.filter((i) => i.id !== id)); setCart(`新办#${id}`, null); }, [setCart]);
  const pickedCars = cars.filter((c) => c.lots.length && picked.includes(c.plate));
  const selectableCars = cars.filter(c => c.lots.length);
  const allOn = selectableCars.length > 0 && selectableCars.every((c) => picked.includes(c.plate));

  /* ───── 渲染 ───── */
  const deliyunFails = hh?.deliyun.filter((d) => !d.ok) ?? [];
  const loadingAny = (!plateOnly && !hh) || local.state === 'loading';
  const noSystem = !plateOnly && hh && !hh.targets.length;

  return (
    <div className="parking-household" style={{ marginTop: 16 }}>
      {focusedIntake ? staffRegistration ? null : <div className="note2">{house.shopBuildingId
        ? `本次收款对应商铺新办登记 #${focusedIntake.id}`
        : `仅处理本次新办登记 #${focusedIntake.id}，同户其他登记及续费车辆不参与本次收款。`}</div> : house.shopBuildingId ? null : <>
      <div className="panelHd">
        <b className="counter-vehicle-label"><Icon name="car" size={20}/>{plateOnly ? '本次续费车辆' : '这一户的车'}</b>
      {missPlate ? (
        <div className="note2" style={{ background: 'var(--warn-w)', color: 'var(--warn)', marginBottom: 8 }}>
          <Icon name="alert" />{missPlate} 尚未匹配到可续费的停车记录。
        </div>
      ) : null}
        <span className="tag mute">{plateOnly
          ? local.state === 'done' ? '现场查询完成' : local.state === 'partial' ? '现场查询部分完成' : local.state === 'failed' ? '现场查询失败' : '查询中'
          : hh ? (hh.targets.length ? hh.targets.map((t) => t.label).join(' · ') : '本小区未接停车系统') : '查询中'}</span>
        <button className="btn g sm" style={{ marginLeft: 'auto' }} disabled={loadingAny} onClick={() => setReload((n) => n + 1)}><Icon name="refresh" size={14} />重查</button>
      </div>

      {hhErr ? <div className="note2" style={{ color: 'var(--dang)' }}><Icon name="alert" />车辆查询失败：{hhErr}</div> : null}
      {deliyunFails.map((d) => <div key={d.park} className="note2" style={{ color: 'var(--dang)', marginBottom: 6 }}><Icon name="alert" />{d.label}（德立云）没查成：{d.error}。不代表没有车，请点「重查」。</div>)}
      {local.state === 'partial' && <div className="note2" role="status"><Icon name="alert" />本地停车库已返回部分结果。未完成的查询：{local.error}。可点「重查」补全清单。</div>}
      {local.state === 'failed' ? <div className="note2" style={{ color: 'var(--dang)', marginBottom: 6 }}><Icon name="alert" />本地停车库没查成：{local.error}。不代表没有车。</div> : null}

      <div className="card parking-table-scroll" role="region" aria-label={plateOnly ? '本次车辆列表，可左右滚动查看' : '这一户的车辆列表，可左右滚动查看'} tabIndex={0}>
        <table className={cars.length ? "tbl park-tbl" : "tbl park-tbl counter-no-vehicles"}>
          <thead><tr><th style={{ width: 40 }}>{cars.length > 1 ? <input type="checkbox" className="ck-lg" checked={allOn} onChange={() => { selectionMade.current = true; setPicked(allOn ? [] : selectableCars.map((c) => c.plate)); }} title="全选" /> : null}</th><th>车牌</th><th>车辆类别</th><th>停车场 / 车库</th><th>车位号</th><th>有效期至</th><th>状态</th></tr></thead>
          <tbody>
            {cars.map((c) => {
              const on = picked.includes(c.plate);
              const lines = parkingDisplayLines(c.lots);
              const minEnd = c.lots.map((l) => l.endDate).filter(Boolean).sort()[0] ?? null;
              return (
                <tr key={c.plate} className={on ? 'sel' : ''} onClick={() => c.lots.length && toggle(c.plate)}>
                  <td><input type="checkbox" className="ck-lg" checked={on} disabled={!c.lots.length} readOnly /></td>
                  <td>
                    <b className="plate">{c.plate}</b>
                    {c.mismatch ? (
                      <span className="tag warn" style={{ marginLeft: 6 }} title={`各系统到期日：${c.mismatch.dates.join(' / ')}`}>到期日不一致</span>
                    ) : null}
                  </td>
                  <td><span className={`tag ${identityTone(tags[c.plate] || c.identity)}`}>{vehicleClassCaption(tags[c.plate] || c.identity || '未标注', propertySpaceLabels(c.lots))}</span></td>
                  <td>{lines.map(({ key, lot, label }) => <div key={key} className="lot-line">{label}<small className="muted"> · {lot.system === 'deliyun' ? '德立云' : '本地库'}</small></div>)}</td>
                  <td>{lines.map(({ key, lot, hasSpace }) => <div key={key} className="lot-line">{hasSpace && lot.space ? <><b>{lot.space}</b>{lot.spaceFromNote && <small className="muted">（取自备注）</small>}</> : '\u00a0'}</div>)}</td>
                  <td>{lines.map(({ key, lot }) => <div key={key} className="lot-line" style={{ color: expired(lot.endDate) ? 'var(--dang)' : undefined }}>{lot.endDate || '—'}</div>)}</td>
                  <td>{!c.lots.length ? <span className="tag">已绑定 · 待核对授权</span> : expired(minEnd) ? <span className="tag dang"><Icon name="alert" />已过期</span> : dayjs(minEnd).diff(dayjs(), 'day') <= 30 ? <span className="tag warn"><Icon name="clock" />快到期</span> : <span className="tag ok"><Icon name="check" />有效</span>}</td>
                </tr>
              );
            })}
            {!cars.length ? (
              <tr style={{ cursor: 'default' }}><td colSpan={7} className="muted" style={{ textAlign: 'center', padding: 26 }}>
                {loadingAny ? (local.state === 'loading' ? '正在读现场停车库（约 5–20 秒）…' : '正在查询停车系统…')
                  : noSystem ? '这个小区没有接入停车系统（或停车费在别处收）'
                    : deliyunFails.length || local.state === 'failed' ? '部分系统没查成，见上方提示' : plateOnly ? '现场停车库未返回可续费档案' : '各停车系统里都没有这一户登记的车'}
              </td></tr>
            ) : null}
            {cars.length && local.state === 'loading' ? <tr style={{ cursor: 'default' }}><td colSpan={7} className="muted" style={{ fontSize: 13.5 }}><div className="spin" style={{ width: 14, height: 14, display: 'inline-block', verticalAlign: -2, marginRight: 6 }} />{initialPlate && picked.some(p => normPlate(p) === normPlate(initialPlate)) ? '已匹配所选车牌，正在补充停车库资料' : '正在补充本地停车库资料'}</td></tr> : null}
          </tbody>
        </table>
      </div>

      {pickedCars.length ? (
        <div style={{ marginTop: 12, display: 'grid', gap: 10 }}>
          {pickedCars.map((c) => <div key={c.plate}>
            <CarRenewal car={c} allowCart={!renewalOnly || (!!hh && !hhErr && lookupDone)} rules={rules} house={house} onCart={setCart} collectionDate={collectionDate} onRemove={() => toggle(c.plate)} vehicleClass={draftClasses[c.plate] ?? tags[c.plate] ?? ''} onClass={async v => setDraftClasses(t => ({ ...t, [c.plate]: v }))} />
            {((!renewalOnly && hh) || plateOnly) && local.state === 'done' && <CashierVehicleActions car={c} onChanged={() => {
              onCart([], false);
              setCarts({});
              setPicked([]);
              setTags({});
              setReload(value => value + 1);
            }} />}
          </div>)}
        </div>
      ) : cars.length ? <div className="muted" style={{ marginTop: 10 }}>勾选要缴费的车（可多选）</div> : null}

      </>}
      {!renewalOnly && !focusedIntake && <div className="newplate-bar">
        <button className="btn" disabled={newBusy || (!house.shopBuildingId && !hh?.targets.length)} onClick={() => { setNewErr(''); setEntryKind('paid'); }}><Icon name="plus" size={16} />新办车牌（付费）</button>
        {!house.shopBuildingId && <button className="btn" disabled={newBusy} onClick={() => { setNewErr(''); setEntryKind('family'); }}><Icon name="plus" size={16} />亲情车（免费）</button>}
        <span className="muted" style={{ fontSize: 13.5 }}>工作人员可直接登记，{house.shopBuildingId ? '也可扫码填写。' : '也可由住户扫码填写。'}</span>
      </div>}
      {entryKind ? <Sheet open title="新车登记" width={520} onClose={() => { if (!creatingIntake.current) setEntryKind(null); }}>
        <div className="registration-sheet" style={{ display: 'grid', gap: 14 }}>
          <RegistrationPermit house={house} />
          <div className="note">{entryKind === 'paid' ? '付费新车' : '亲情车'}；继续本户同类型未办结的登记。二维码过期可在原单换码；创建满 24 小时仍未提交资料的未收款申请会自动删除。</div>
          {newErr ? <div role="alert" style={{ color: 'var(--dang)' }}>{newErr}</div> : null}
          {canEnterVehicleDetails() && <button className="btn p" disabled={newBusy} onClick={() => void createIntake(entryKind)}>工作人员直接登记</button>}
          <button className="btn" disabled={newBusy} onClick={() => void createIntake(entryKind, false, false)}><Icon name="qr" size={16} />{newBusy ? '正在读取原登记…' : '生成/继续登记二维码'}</button>
          {!hasUnsubmitted && intakes.some(i => i.kind === entryKind) && <button className="btn" disabled={newBusy} onClick={() => void createIntake(entryKind, true)}>再登记一辆（另建办理单）</button>}
        </div>
      </Sheet> : null}
      {!entryKind && newErr ? <div className="note2" role="alert" style={{ color: 'var(--dang)' }}>{newErr}</div> : null}
      {!renewalOnly && !focusedIntake && intakes.length > 0 && <label className="registration-draft-picker">未完成登记
        <select className="in" value={selectedEntry?.id ?? ''} onChange={e => setSelectedEntry(e.target.value ? {id:Number(e.target.value),staff:true} : null)}>
          <option value="">选择要办理的登记（{intakes.length} 笔）</option>
          {intakes.map(i => <option key={i.id} value={i.id}>#{i.id} · {i.kind === 'paid' ? '付费车' : '亲情车'} · {i.plate || '待填车牌'}</option>)}
        </select>
      </label>}
      {!renewalOnly && visibleIntakes.length ? (
        <div style={{ marginTop: 10, display: 'grid', gap: 10 }}>
          {visibleIntakes.map((i) => (
            <section className="registration-workspace" key={i.id}>
            {!staffRegistration && <RegistrationPermit house={house} intakeId={i.id} kind={i.kind} />}
            <NewPlateCard intake={i} house={house} rules={rules} targets={hh?.targets ?? []} defaultStaffMode entryMode={selectedEntry?.id === i.id ? selectedEntry : undefined}
              onChange={updateIntake} onDrop={dropIntake} onCart={setCart}
              renewal={(car, label, cls, onCls, ready, garages) => <CarRenewal car={car} rules={rules} house={house} onCart={setCart} intakeId={i.id} collectionDate={collectionDate} allowCart={ready} garages={garages} title="新办" label={label} vehicleClass={cls} onClass={onCls} />} />
            </section>
          ))}
        </div>
      ) : null}
      {!!ambiguousDatabases.size && <p role="alert">同一车牌在{[...ambiguousDatabases].map(db => db === 'parking1' ? '一期库' : '二期库').join('、')}有多条档案，请先核对这些车辆档案。</p>}

      <div className="note2" style={{ marginTop: 14 }}>
        <Icon name="alert" />车位号：大车库取旧库车位字段，人防车库和其他小区取德立云登记的车位号；没登记的显示「—」。没到期的车接着原到期日往后续。新办车牌从收款当天起算。
      </div>
    </div>
  );
}

/** 一辆车的续期设置：续哪几套系统、按哪条收费标准、续几个月；服务端试算后报给上层 */
function CashierVehicleActions({ car, onChanged }: { car: Car; onChanged: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const [cloud, setCloud] = useState<DeliyunVehicle | 'loading' | null>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!expanded) return;
    let active = true;
    setCloud('loading'); setError('');
    accessCardIssuance.deliyunVehiclesByPlate(car.plate).then(result => {
      const hits = result.rows.filter(row => normPlate(row.plate) === normPlate(car.plate));
      if (hits.length > 1) throw new Error('人防同牌记录不唯一，请核对');
      if (active) setCloud(hits[0] ?? null);
    }).catch(reason => {
      if (active) { setError(reason instanceof Error ? reason.message : '人防状态查询失败'); setCloud(undefined); }
    });
    return () => { active = false; };
  }, [expanded, car.plate]);
  return <details className="cashier-vehicle-actions" onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary>车辆管理 · {car.plate}</summary>
    {expanded && <div className="veh-actions" style={{display:'flex', flexWrap:'wrap', gap:8, padding:'8px 0'}}>
      {error && <span role="alert">{error}</span>}
      <VehicleActions plate={car.plate} rows={car.rows ?? []} cloud={cloud} onChanged={onChanged} />
    </div>}
  </details>;
}

export function CarRenewal({ car: sel, rules, house, onCart, onRemove, intakeId, allowCart = true, garages, title = '续期', label, vehicleClass = '', onClass, collectionDate }: { car: Car; rules: ParkRule[]; house: ParkHouse; onCart: (plate: string, c: ParkingCart | null) => void; onRemove?: () => void; intakeId?: number; allowCart?: boolean; garages?: React.ReactNode; title?: string; label?: string; vehicleClass?: string; onClass?: (v: string) => Promise<void> | void; collectionDate?: string }) {
  const [months, setMonths] = useState(12);
  const [ruleId, setRuleId] = useState<number | null>(null);
  const [off, setOff] = useState<string[]>([]);
  const [quotedEst, setEst] = useState<Estimate | null>(null);
  const [estimateKey, setEstimateKey] = useState('');
  const [monthsValid, setMonthsValid] = useState(true);
  const [estErr, setEstErr] = useState('');
  const quoteGeneration = useRef(0);
  const [quoteRevision, setQuoteRevision] = useState(0);
  const invalidateQuote = () => { quoteGeneration.current++; setQuoteRevision(value => value + 1); setEst(null); setEstErr(''); onCart(sel.plate, null); };
  // 非标准续期
  const [customRequested, setCustom] = useState(false);
  const [ce, setCe] = useState('');
  const [amt, setAmt] = useState('');
  const [reason, setReason] = useState('');
  useEffect(() => () => onCart(sel.plate, null), []); // eslint-disable-line react-hooks/exhaustive-deps

  const berth = vehicleClass === '置业泊位';
  const lots = sel ? sel.lots.filter(l => berth
    ? (l.ref.kind === 'local' ? l.ref.database === 'parking2' : l.targetKey === PAID_GARAGE_KEYS.civil)
    : !off.includes(l.key)) : [];
  // 车辆类别：本小区、适用车库与这辆车所在车库有交集的分组（没勾车库 = 全部车库）
  // 车牌归在哪个分组就按哪张价格表收；没归组的按默认分组
  const own = useMemo(() => {
    const keys = new Set(lots.map((l) => l.targetKey).filter(Boolean));
    const tg = (r: ParkRule) => r.config?.parkingTargets ?? (r.config?.parkingTarget ? [r.config.parkingTarget] : []);
    return rules.filter((r) => r.serviceType === 'parking_monthly' && r.enabled && r.communityId === house.communityId && (r.config?.vehicleClass === '置业泊位' || !keys.size || !tg(r).length || tg(r).some((k) => keys.has(k))));
  }, [sel, lots, rules, house.communityId]); // eslint-disable-line react-hooks/exhaustive-deps
  const classOptions = useMemo(() => [...new Set(own.map((r) => r.config?.vehicleClass || '').filter(Boolean))], [own]);
  const residentGroup = classOptions.find(c => c.replace(/[-－\s]/g, '') === '住户车1');
  const defaultGroup = residentGroup || own.find((r) => r.config?.isDefault)?.config?.vehicleClass || '';
  const group = vehicleClass ? (classOptions.includes(vehicleClass) ? vehicleClass : '') : house.id == null && !intakeId ? '' : defaultGroup;
  const [clsBusy, setClsBusy] = useState(false);
  const [clsErr, setClsErr] = useState('');
  const [selectedStart, setSelectedStart] = useState<string | null>(null);
  const hasLocal = lots.some(l => l.ref.kind === 'local');
  const legacyStart = hasLocal ? selectedStart : null;
  const needClass = classOptions.length > 0 && !group;
  const candidates = useMemo(() => {
    const pool = classOptions.length ? (needClass ? [] : own.filter((r) => (r.config?.vehicleClass || '') === group)) : own;
    const rank = (r: ParkRule) => (r.config?.parkingTarget === 'local:phase2_main_garage' ? 0 : r.config?.parkingTarget?.startsWith('local:') ? 1 : 2);
    return [...pool].sort((a, b) => rank(a) - rank(b));
  }, [own, classOptions, group, needClass]);
  const pickClass = async (v: string) => {
    if (!onClass) return;
    invalidateQuote(); setClsBusy(true); setClsErr('');
    try { await onClass(v); } catch (e) { setClsErr(e instanceof Error ? e.message : '分类保存失败'); } finally { setClsBusy(false); }
  };
  const fallback = rules.filter((r) => r.serviceType === 'parking_monthly' && r.enabled && (r.communityId == null || r.communityId === house.communityId) && !r.config?.parkingTarget && !r.config?.parkingTargets?.length);
  const usable = candidates.length ? candidates : needClass ? [] : fallback;
  useEffect(() => { setRuleId(usable[0]?.id ?? null); }, [usable.map((r) => r.id).join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  const rule = usable.find((r) => r.id === ruleId) ?? null;

  const fixedMonthly = berth || rule?.config?.vehicleClass === '置业泊位';
  const custom = customRequested && !fixedMonthly;
  const ends = lots.map((l) => l.endDate).filter((d): d is string => !!d).sort();
  const currentEnd = ends[ends.length - 1] ?? null;
  const mismatch = new Set(ends).size > 1;
  const defaultStart = intakeId && collectionDate ? collectionDate : currentEnd && !expired(currentEnd) ? dayjs(currentEnd).add(1, 'day').format('YYYY-MM-DD') : dayjs().format('YYYY-MM-DD');
  const cs = selectedStart ?? (ce && ce < defaultStart ? ce : defaultStart);
  useEffect(() => { if (custom && !ce) setCe(dayjs(defaultStart).add(1, 'month').subtract(1, 'day').format('YYYY-MM-DD')); }, [custom]); // eslint-disable-line react-hooks/exhaustive-deps
  const attempted = useContext(ChargeAttempted);
  const errorId = useId();
  const reasonMissing = attempted && !reason.trim();
  const customOk = custom && /^\d{4}-\d{2}-\d{2}$/.test(cs) && /^\d{4}-\d{2}-\d{2}$/.test(ce) && ce >= cs;
  const days = customOk ? dayjs(ce).diff(dayjs(cs), 'day') + 1 : 0;
  const enteredCents = /^\d+(?:\.\d{1,2})?$/.test(amt.trim()) ? Math.round(Number(amt) * 100) : null;
  const manualCents = enteredCents != null && Number.isSafeInteger(enteredCents) && enteredCents >= 0 ? enteredCents : null;
  const amountMissing = attempted && manualCents == null;
  // 绑定完整报价上下文（同 id 规则改价、系统引用或身份变化也必须重新试算）。
  const [chosenSpaces, setChosenSpaces] = useState<Record<string, string>>({});
  const propertyRate = !intakeId && /^产权车(?:位)?$/.test(group);
  const selectableSpaces = propertyRate || fixedMonthly ? lots.filter(lot => (!fixedMonthly || lot.targetKey === PAID_GARAGE_KEYS.civil) && (lot.spaceChoices?.length ?? 0) > 1) : [];
  const confirmedChoice = (lot: Lot) => lot.spaceChoices?.includes(chosenSpaces[lot.key]) ? chosenSpaces[lot.key] : undefined;
  const selectedMainSpace = selectableSpaces.find(lot => lot.targetKey === PAID_GARAGE_KEYS.main);
  const selectedCivilSpace = selectableSpaces.find(lot => lot.targetKey === PAID_GARAGE_KEYS.civil);
  const civilLot = lots.find(lot => lot.targetKey === PAID_GARAGE_KEYS.civil);
  const civilNumber = civilLot && (confirmedChoice(civilLot) || civilLot.propertySpace?.trim());
  const berthIssue = !fixedMonthly ? '' : !civilLot || lots.length !== 2 ||
    !lots.some(lot => lot.ref.kind === 'local' && lot.ref.database === 'parking2')
    ? '置业泊位须同时开通二期地面和德立云人防车库，请核对车库授权。'
    : !civilNumber ? '置业泊位须确认人防车位号，请选择或补录后再收款。' : '';
  const quoteKey = JSON.stringify([allowCart, berthIssue, civilNumber, chosenSpaces, quoteRevision, legacyStart, sel.plate, house.id, house.communityId, house.owner?.id, rule, lots, vehicleClass, months, monthsValid, custom, cs, ce, amt, reason, label, clsBusy, collectionDate]);
  const currentQuoteKey = useRef(quoteKey);
  if (currentQuoteKey.current !== quoteKey) { currentQuoteKey.current = quoteKey; quoteGeneration.current++; }
  const est = estimateKey === quoteKey && (custom || monthsValid) && !clsBusy ? quotedEst : null;

  useEffect(() => {
    const generation = ++quoteGeneration.current;
    if (berthIssue || !rule || !lots.length || clsBusy || (!custom && !monthsValid) || (custom && !customOk)) { setEst(null); onCart(sel.plate, null); if (custom && cs && ce && !customOk) setEstErr('结束日期不能早于开始日期'); return; }
    if (custom && (manualCents == null || !reason.trim())) { setEst(null); onCart(sel.plate, null); setEstErr(manualCents == null ? '请输入实收金额（0元请填0）' : '请选择或填写自定日期的原因'); return; }
    let alive = true;
    setEstErr('');
    setEst(null);
    onCart(sel.plate, null);
    const data = custom
      ? { serviceType: 'parking_monthly', ruleId: rule.id, houseId: house.id ?? undefined, ownerId: house.owner?.id, plateNo: sel.plate, startDate: cs, endDate: ce, manualAmountCents: manualCents!, customReason: reason.trim() }
      : { serviceType: 'parking_monthly', ruleId: rule.id, houseId: house.id ?? undefined, ownerId: house.owner?.id, plateNo: sel.plate, months, currentEndDate: currentEnd || undefined };
    request<Estimate>({ method: 'POST', url: '/business/estimate', data: { ...data, ...(intakeId ? {intakeId} : {}), ...(collectionDate ? { collectionDate } : {}) } })
      .then((e) => {
        if (!alive || generation !== quoteGeneration.current) return;
        if ((!custom && e.quantity !== months) || (custom && (e.startDate !== cs || e.endDate !== ce || e.amountCents !== manualCents)) || !Number.isSafeInteger(e.amountCents) || e.amountCents < 0 || !e.startDate || !e.endDate) {
          setEst(null); onCart(sel.plate, null); setEstErr('试算结果与当前续期不一致，请重新选择月份重试'); return;
        }
        setEst(e); setEstimateKey(quoteKey);
        if (!allowCart) { onCart(sel.plate, null); return; }
        if (legacyStart !== null && (!legacyStart || legacyStart > e.endDate)) { onCart(sel.plate, null); return; }
        const base = { mainSpaceNo: selectedMainSpace && confirmedChoice(selectedMainSpace), civilSpaceNo: fixedMonthly ? civilNumber : selectedCivilSpace && confirmedChoice(selectedCivilSpace), ...(legacyStart ? { legacyStartDate: legacyStart } : {}), plate: label ?? sel.plate, rule, months: e.quantity, currentEndDate: currentEnd, systems: lots.map((l) => l.ref), systemsLabel: lots.map((l) => l.label).join(' + '), ...(intakeId ? { intakeId } : {}), ...(collectionDate ? { collectionDate } : {}) };
        if (!custom) { onCart(sel.plate, { ...base, months, estimate: e, custom: null }); return; }
        if (manualCents == null || !reason.trim()) { onCart(sel.plate, null); return; }
        onCart(sel.plate, { ...base, estimate: e, custom: { startDate: cs, endDate: ce, manualAmountCents: manualCents, reason: reason.trim(), standardAmountCents: e.standardAmountCents ?? null } });
      })
      .catch((e) => { if (alive && generation === quoteGeneration.current) { setEst(null); onCart(sel.plate, null); setEstErr(e instanceof Error ? e.message : '试算失败'); } });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteKey]);


  return (
        <div className="card" style={{ padding: '14px 16px' }}>
          <div className="side-h" style={{ marginBottom: 10 }}><Icon name="car" size={18} />{title} <b className="plate" style={{ marginLeft: 6 }}>{label ?? sel.plate}</b>
            {est ? <b className="money" style={{ marginLeft: 'auto' }}>{money(est.amountCents / 100)}</b> : <span style={{ marginLeft: 'auto' }} />}
            {onRemove ? <button className="btn g sm" style={{ marginLeft: 8 }} onClick={onRemove} title="这辆不缴">✕</button> : null}</div>
          {sel.lots.length > 1 && !intakeId ? (
            <div style={{ marginBottom: 10 }}>
              <div className="muted" style={{ fontSize: 13.5, marginBottom: 6 }}>{intakeId ? '一笔款同时开通以下车库（不开的取消勾选）：' : '一笔款同时续这辆车在以下系统的有效期（不续的取消勾选）：'}</div>
              {sel.lots.map((l) => (
                <label key={l.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginRight: 16, fontSize: 15 }}>
                  <input type="checkbox" checked={lots.includes(l)} disabled={fixedMonthly} onChange={(e) => { invalidateQuote(); setOff((p) => (e.target.checked ? p.filter((x) => x !== l.key) : [...p, l.key])); }} />
                  {l.label}{l.endDate ? <span className="muted">（至 {l.endDate}）</span> : null}
                </label>
              ))}
              {mismatch ? <div className="note2" style={{ marginTop: 8 }}><Icon name="alert" />各系统到期日不一致，按最晚的 {currentEnd} 往后续；一期、二期旧停车库将按本次提交的到期日更新。</div> : null}
            </div>
          ) : null}
          {classOptions.length || intakeId ? (
            <div style={{ marginBottom: 16 }}>
              <VehicleClassChoices spaces={propertySpaceLabels(lots)} options={intakeId ? [...classOptions, '亲情车'] : classOptions} value={group} defaultValue={defaultGroup} disabled={clsBusy} onChange={c => { void pickClass(c); }} />
              {needClass ? <span style={{ color: 'var(--warn, #b7791f)', fontSize: 14 }}>先选这辆车属于哪个类别（收款后保存）</span>
                : group && group !== vehicleClass ? <span className="muted" style={{ fontSize: 13.5 }}>未分类，按默认类别收</span> : null}
              {clsErr ? <span style={{ color: 'var(--dang)', fontSize: 14 }}>{clsErr}</span> : null}
            </div>
          ) : null}
          {berthIssue && <p role="alert" className="note">{berthIssue}</p>}
          {fixedMonthly && civilNumber && <p>人防车位号 <b>{civilNumber}</b></p>}
          {selectableSpaces.map(lot => <label key={lot.key} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
            {lot.targetKey === PAID_GARAGE_KEYS.main ? '大车库车位' : '人防车位'}
            <select className="in" value={confirmedChoice(lot) ?? ''} onChange={e => {
              invalidateQuote();
              setChosenSpaces(values => ({ ...values, [lot.key]: e.target.value }));
            }}>
              <option value="">{fixedMonthly ? '请选择人防车位号' : '可选车位（可稍后补录）'}</option>
              {lot.spaceChoices?.map(space => <option key={space} value={space}>{space}</option>)}
            </select>
          </label>)}
          {propertyRate && lots.some(lot => !lot.propertySpace && lot.spaceChoices?.length) && <p className="muted">车位可稍后补录，本次可直接续费。</p>}
          {garages}
          {usable.length > 1 ? (
            <div className="quickMonths" style={{ marginTop: 0, marginBottom: 10 }}>
              <span style={{ fontSize: 14, color: 'var(--ink2)', marginRight: 4 }}>收费标准：</span>
              {usable.map((r) => <button key={r.id} className={`chip ${ruleId === r.id ? 'on' : ''}`} onClick={() => { invalidateQuote(); setRuleId(r.id); }}>{r.name} · {money(r.unitPriceCents / 100)}/月</button>)}
            </div>
          ) : null}
          {needClass ? null : !usable.length ? (
            <div className="note2" style={{ color: 'var(--dang)' }}><Icon name="alert" />本小区还没有配置车辆类别，无法计算应收。请到「收费标准」新增车辆类别并设价格表。</div>
          ) : !candidates.length ? (
            <div className="note2" style={{ marginBottom: 10 }}><Icon name="alert" />本小区还没有给「{lots.map((l) => l.label).join('、') || '该停车场'}」建车辆类别，暂按通用规则「{rule?.name}」计价。</div>
          ) : null}
          {!lots.length && !intakeId ? <div className="muted">至少勾选一个要续期的系统</div> : (
            <div className={intakeId ? "intake-card" : undefined}>
              {!custom && hasLocal && <LegacyStartDate value={selectedStart} end={est?.endDate ?? undefined} onChange={v => { invalidateQuote(); setSelectedStart(v); }} />}
              <div className="quickMonths" style={{ marginTop: 0 }}>
                <span style={{ fontSize: 14, color: 'var(--ink2)', marginRight: 4 }}>{intakeId ? '车牌授权期限' : '续：'}</span>
                <RenewalMonths value={months} active={!custom} onValidityChange={valid => { if (!valid) invalidateQuote(); setMonthsValid(valid); }} onChange={m => { invalidateQuote(); setCustom(false); setMonthsValid(true); setMonths(m); }} />
                {!fixedMonthly && <button className={`chip ${custom ? 'on' : ''}`} onClick={() => { invalidateQuote(); setCustom(true); }}><Icon name="clock" size={14} />自定日期</button>}
                {!custom ? (
                  <span style={{ marginLeft: 'auto', fontSize: 14 }}>
                    {est ? <>{est.startDate} → <b>{est.endDate}</b> · <b className="money">{money(est.amountCents / 100)}</b>{est.breakdown && /套餐/.test(est.breakdown) ? <small className="muted">（{est.breakdown}）</small> : null}</> : estErr ? <span style={{ color: 'var(--dang)' }}>{estErr}</span> : !monthsValid ? <span style={{ color: 'var(--dang)' }}>月份未填写正确，不能试算或收款</span> : !lots.length ? <span className="muted">选好车库后试算</span> : usable.length ? <span className="muted">计算中…</span> : null}
                  </span>
                ) : null}
              </div>
              {custom ? (
                <div className="custom-renew">
                  <div className={`cr-grid${selectedStart !== null ? ' cr-grid-start' : ''}`}>
                    <label className="cr-enable-start">启用开始日期
                      <span><input type="checkbox" checked={selectedStart !== null} onChange={e => {
                        invalidateQuote();
                        setSelectedStart(e.target.checked ? new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10) : null);
                      }} /></span>
                    </label>
                    {selectedStart !== null && <label>计费开始日期<DateInput className="in" required aria-invalid={attempted && (!cs)} aria-describedby={attempted && (!cs) ? errorId+"-cs" : undefined} type="date" value={cs} onChange={(e) => { invalidateQuote(); setSelectedStart(e.target.value); }} />{attempted && (!cs) && <small id={errorId+"-cs"} role="alert">请选择开始日期</small>}</label>}
                    <label>结束日期<DateInput className="in" required aria-invalid={attempted && (!ce || (!!cs && ce < cs))} aria-describedby={attempted && (!ce || (!!cs && ce < cs)) ? errorId+"-ce" : undefined} type="date" value={ce} min={selectedStart || undefined} onChange={(e) => { invalidateQuote(); setCe(e.target.value); }} />{attempted && (!ce || (!!cs && ce < cs)) && <small id={errorId+"-ce"} role="alert">请选择有效的结束日期</small>}</label>
                    <label>实收金额（元）<input className="in" type="number" {...moneyInputProps} min={0} step="0.01" value={amt} aria-required="true" aria-invalid={amountMissing} aria-describedby={amountMissing ? errorId+"-amount" : undefined} aria-label="自定日期实收金额" placeholder="请输入金额，0元请填0" onChange={(e) => { invalidateQuote(); setAmt(e.target.value); }} />{amountMissing && <small id={errorId+"-amount"} role="alert">请输入实收金额，零元请填 0</small>}</label>
                  </div>
                  <div className="muted" style={{ fontSize: 13.5, margin: '6px 0' }}>
                    {days ? `共 ${days} 天` : ''}{est?.standardAmountCents != null ? ` · 标准参考 ${money(est.standardAmountCents / 100)}（${est.quantity} 个月）` : est ? ' · 该区间未配置标准价，按明确实收提交审核' : ''}
                    {estErr ? <span style={{ color: 'var(--dang)', marginLeft: 8 }}>{estErr}</span> : null}
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    <span style={{ fontSize: 14, color: 'var(--ink2)' }}>原因：</span>
                    {['对齐到月底', '补缴差额', '按天计费', '优惠减免'].map((t) => <button key={t} className={`chip ${reason === t ? 'on' : ''}`} onClick={() => { invalidateQuote(); setReason(t); }}>{t}</button>)}
                    <input className="in" style={{ height: 36, flex: 1, minWidth: 180 }} aria-label="自定日期原因" aria-required="true" aria-invalid={reasonMissing} aria-describedby={reasonMissing ? errorId+"-reason" : undefined} value={reason} onChange={(e) => { invalidateQuote(); setReason(e.target.value); }} placeholder="写明为什么不按整月续（必填，经理审核看这句）" />{reasonMissing && <small id={errorId+"-reason"} role="alert">请选择或填写原因</small>}
                  </div>
                  <div className="note2" style={{ marginTop: 8 }}><Icon name="alert" />非标准续期先登记收款，提交物业经理审核；审核通过后系统才续期，驳回则不续期、由前台按原因退款或重办。</div>
                </div>
              ) : null}
            </div>
          )}
        </div>
        );
}
