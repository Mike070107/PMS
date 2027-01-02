import {billingMonth,currentOrFuture} from '@/components/cashier/bill-period-review';
import {CardMark, CardQuantity} from '@/components/access/IssuanceFields';
import {CardWriteDialog} from '@/components/cashier/CardWriteDialog';
import { ReaderPicker, CardIssuanceProgress } from '@/components/cashier/CardIssuance';
import type { CardWorkstation } from '@/components/access/card-workstations';
import CashierInvoice, {pendingInvoice} from '@/components/cashier/CashierInvoice';
import ReceivedAmount from '@/components/cashier/ReceivedAmount';
import PropertyMonthInventory from '@/components/cashier/PropertyMonthInventory';
import { can } from '@/lib/perm';
import ParkingMonthInventory from '@/components/cashier/ParkingMonthInventory';
import { RegistrationRenewal, checkRegistration } from '@/components/cashier/registrationCheck';
import { normPlate } from '@/lib/parking-fields';
import { flushSync } from 'react-dom';
import { ChargeAttempted, focusChargeIssue } from '@/components/cashier/charge-validation';
import RegistrationPermit from '@/components/cashier/RegistrationPermit';
import { HouseholdCardHistory } from './AccessCards';
import { useContext, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import OwnerBusinessContact from '@/components/OwnerBusinessContact';
import {useHmpay,useHmpayChoice} from '@/components/cashier/useHmpay';
import ParkingTab, { payCode, type ParkHouse, type ParkingCart } from '@/components/cashier/ParkingTab';
import {ReceiptDialog,paymentSteps,type Step,type PaymentProof} from '@/components/cashier/ReceiptProgress';
import PaidHistory, { invalidatePaid } from '@/components/cashier/PaidHistory';
import { accessCardIssuance, address, request } from '@pms/api-client';
import { formatShopLabel, legacyParkingRoomField, parkingRoomAddress, type AddressCommunity } from '@pms/shared-types';
import HousePicker, { type PickedHouse } from '@/components/HousePicker';
import type { PickedAddress } from '@/components/HouseAddressPicker';
import UniSearch, { type UniPick, type UniVehicle, type RegistrationMatch } from '@/components/cashier/UniSearch';
import PayMethods from '@/components/PayMethods';
import DateInput from '@/components/DateInput';
import MisCollectionPanel from '@/components/cashier/MisCollectionPanel';
import Icon from '@/components/Icon';
import type { IconName } from '@/components/Icon';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { intakeStatus, TXN_STATUS, type Intake } from '@/components/cashier/NewPlateCard';
import { ErrorNote, Loading, toast } from '@/components/ui';
import { useSession } from '@/lib/auth';
import { dayjs, formatBeijingDateTime, money, maskPhone } from '@/lib/format';
import './cashier-bills.css';
import CounterGlyph from '@/components/cashier/CounterGlyph';
import './counter-workspace.css';
import NewOrderSheet, { type RepairPrefill } from '@/components/NewOrderSheet';
import FeeIcon from '@/components/FeeIcon';
import ToneIcon from '@/components/ToneIcon';
import '@/components/cashier/mis-remarks.css';

type ServiceType = 'parking_monthly' | 'access_card';
const billLabels = { wy: '物业费', bw: '泊位费', garage: '停车管理费' } as const;
type BillTab = keyof typeof billLabels;
type Tab = BillTab | 'pk' | 'ac';
function billTab(feeName: string, feeCode?: string): BillTab {
  if (feeCode === '14' || /^(停车|车位|车辆)管理费$/.test(feeName.trim())) return 'garage';
  return feeCode === '04' || /泊位/.test(feeName) ? 'bw' : 'wy';
}

interface BusinessRule {
  id: number; serviceType: ServiceType; name: string; communityId: number | null;
  billingUnit: 'month' | 'card'; unitPriceCents: number; enabled: boolean;
  config?: { parkingTarget?: string } | null;
}
interface HouseHit {
  id: number; roomNo: string; lane: string | null; buildingNo: string;
  communityId: number | null; communityName: string;
  owner: { id: number; name: string | null; phone: string | null } | null;
}
interface Vehicle extends UniVehicle { ownerId: number | null; validUntil: string | null }
interface AccessCard { id: number; cardNo: string; houseId: number; ownerId: number | null; status: string }
interface SearchResult { onsitePending?: boolean; registrationMatches?: RegistrationMatch[]; onsitePhones?: Record<number, string>; addressMatches?: number[]; matchedPhones?: Record<number, string>; plateMatches?: boolean; searchWarning?: string; houses: HouseHit[]; vehicles: Vehicle[]; accessCards: AccessCard[] }
interface Estimate { unitPriceCents: number; quantity: number; startDate: string | null; endDate: string | null; amountCents: number; summary: string }
/** 物业费/泊位费应收：实时读 MIS（/fees/mis/bills），id 是 MIS 侧单据号 */
interface Bill { id: string; feeCode: string; feeName: string; period: string; amountCents: number; status: string; remark?: string | null }
interface MisRow { id: string; feeName: string | null; feeCode: string; period: string; amountCents: number; status: string; remark?: string | null }

interface ResultTask { txnId?:number; at?:string; icon: IconName; title: string; note: string; state: 'done' | 'queued' | 'review' | 'awaiting_docs' | 'running' | 'attention' }
const taskLabels: Record<ResultTask['state'], string> = {
  done: '已完成', queued: '已排队', review: '待经理审核', awaiting_docs: '待补资料', running: '执行中', attention: '待核对',
};
function resultState(status: string): ResultTask['state'] {
  if (status === 'synced') return 'done';
  if (status === 'review' || status === 'awaiting_docs' || status === 'running') return status;
  return ['manual', 'failed', 'mocked', 'dry_run'].includes(status) ? 'attention' : 'queued';
}
interface ChargeResult { card?:{ id:number; station:string; txnNo:string; pending?:boolean; invoice?:{id:number;scope:string} }; title: string; amountCents: number; receiptNo: string; tasks: ResultTask[] }

/** 执行层状态 → 收银结果页提示 */
const syncNote = (st: string, err?: string | null) => ({
  // 文案不要一律写德立云：只续一期/二期停车库时根本没有德立云这一步
  queued: '已排队，等待现场助手写停车库…', running: '正在写入停车库并回读核对…',
  retry: `停车库写入暂时不可用，稍后自动重试${err ? `（${err}）` : ''}`,
  synced: '停车库到期日已更新并回读核对一致',
  dry_run: '演练模式：已核对并记下将要写入的到期日，未实际写入（在「待处理」查看）',
  manual: `需人工处理：${err || '停车库数据对不上'}（在「待处理」查看）`,
  failed: `多次失败：${err || '请稍后在「待处理」重试'}`,
  mocked: '未开启自动同步，请在德立云手动续期',
} as Record<string, string>)[st] || '已提交，在「待处理」查看进展';

const PAYMENTS: Array<{ k: string; icon: IconName }> = [
  { k: '现金', icon: 'cash' }, { k: '微信', icon: 'wechat' }, { k: '支付宝', icon: 'alipay' },
];


/**
 * 社区收银台（新版）：找住户 → 一屏看清欠费/车/卡 → 按项目独立办理 → 一次确认 → 结果与后续任务。
 * 物业费、停车、门禁按 Tab 独立收款，不合并；只汇总当前 Tab 所选。
 * 金额一律服务端试算；收款只登记，后续 MIS/停车/写卡在「待处理」跟踪，不在这里谎称已核验。
 */
type CashierProps = { onExistingPlate?: (plate: string) => void; embeddedIntakeId?: number; embeddedRenewalPlate?: string; onBusyChange?: (busy: boolean) => void };

export default function Cashier(props: CashierProps = {}) {
  const [renew, setRenew] = useState('');
  const switchToRenewal = useCallback((plate: string) => {
    if (props.onExistingPlate) props.onExistingPlate(normPlate(plate));
    else setRenew(normPlate(plate));
  }, [props.onExistingPlate]);
  if (renew) return <>
    <div className="note2" role="status">车牌 {renew} 已存在，已转到停车续期收费。请核对原有效期、车库和金额后再收款。
      <a className="btn" href="/cashier">返回收银台</a>
    </div>
    <CashierForm key={renew} embeddedRenewalPlate={renew} onBusyChange={props.onBusyChange} />
  </>;
  return <RegistrationRenewal.Provider value={switchToRenewal}><CashierForm {...props} /></RegistrationRenewal.Provider>;
}

function CashierForm({ embeddedIntakeId, embeddedRenewalPlate, onBusyChange }: CashierProps) {
  const navigate = useNavigate();
  const session = useSession();
  const invoiceScope=JSON.stringify([session.actingTenant?.id??session.user?.tenantId,session.user?.id,session.actingOffice?.id]);
  const [proof,setProof]=useState<{scope:string;id:number;title:string;summary:string;steps:Step[];invoice:Step[]}|null>(null);
  const [parkingOpen,setParkingOpen]=useState(false);
  const cancelOffer=useRef<(()=>void)|undefined>(undefined);
  useEffect(()=>()=>cancelOffer.current?.(),[invoiceScope]);
  const activeProof=proof?.scope===invoiceScope?proof:null;
  const [invoiceOrder,setInvoiceOrder]=useState<{id:number;scope:string}|null>(null);
  useEffect(()=>{const id=pendingInvoice(invoiceScope);setInvoiceOrder(id?{id,scope:invoiceScope}:null)},[invoiceScope]);
  const [offer,setOffer]=useState<{id:number;scope:string;state:'checking'|'enabled'|'disabled'|'failed'}|null>(null);
  const offerInvoice=useCallback((id:number,onChecked?:()=>void)=>{
    let active=true;
    setOffer({id,scope:invoiceScope,state:'checking'});
    void request<{enabled:boolean}>({url:'/fees/baiwang/availability',timeout:10000}).then(r=>{
      if(!active)return;
      setOffer({id,scope:invoiceScope,state:r.enabled?'enabled':'disabled'});
      if(r.enabled)setInvoiceOrder({id,scope:invoiceScope});
    }).catch(()=>{if(active){setOffer({id,scope:invoiceScope,state:'failed'});if(onChecked)toast('收款已登记，开票服务状态暂未取得');}})
      .finally(()=>{if(active)onChecked?.();});
    return ()=>{active=false;};
  },[invoiceScope]);
  const [params] = useSearchParams();
  const renewalSearch = params.get('renewPlate');
  const embedded = embeddedIntakeId !== undefined;
  const intakeParam = embedded ? String(embeddedIntakeId) : embeddedRenewalPlate ? null : params.get('intakeId');
  const validIntakeId = intakeParam !== null && /^[1-9]\d*$/.test(intakeParam) && Number.isSafeInteger(Number(intakeParam));
  const [deep, setDeep] = useState<{ query: string; row?: Intake; error?: string } | null>(null);
  const navigationRevision = useRef(0);
  const [treeError, setTreeError] = useState('');
  const [tree, setTree] = useState<AddressCommunity[] | null>(null);
  const [rules, setRules] = useState<BusinessRule[]>([]);
  const [err, setErr] = useState('');

  const [picked, setPicked] = useState<PickedHouse | null>(null);
  const [pickedShop, setPickedShop] = useState<PickedAddress | null>(null);
  const [house, setHouse] = useState<HouseHit | null>(null);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [bills, setBills] = useState<Bill[] | null>(null);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [remoteQ, setRemoteQ] = useState('');
  const [searching, setSearching] = useState(false);

  const [tab, setTab] = useState<Tab>('wy');
  const [parkingBillPlates,setParkingBillPlates]=useState<Record<string,string>>({});
  const [housePlates,setHousePlates] = useState<{houseId:number;plates:{plateNo:string;validUntil:string|null}[]}>();
  const receiveHousePlates = useCallback((houseId:number, plates:{plateNo:string;validUntil:string|null}[]) => {
    setHousePlates(current => current?.houseId === houseId && JSON.stringify(current.plates) === JSON.stringify(plates)
      ? current : {houseId,plates});
  },[]);
  const [parkPlate, setParkPlate] = useState<string | null>(null);
  const [repairOpen, setRepairOpen] = useState(false);
  const [selBills, setSelBills] = useState<string[]>([]);
  const [billErr, setBillErr] = useState('');
  const [station,setStation] = useState<CardWorkstation | null>(null);
  const [giftReason,setGiftReason] = useState('');
  const cardIntentStorage = 'pms.card-payment.'+invoiceScope;
  const [cardQty, setCardQty] = useState(1);
  const [cardFree, setCardFree] = useState(false);
  const [parkCarts, setParkCarts] = useState<ParkingCart[]>([]);
  const collectionDateInputId = useId();
  const today = formatBeijingDateTime(new Date(), 'YYYY-MM-DD');
  const [selectedCollectionDate, setSelectedCollectionDate] = useState('');
  const collectionDate = selectedCollectionDate || today;
  useEffect(() => setSelectedCollectionDate(''), [house?.id, parkPlate, intakeParam]);
  const parkingForm = useRef<HTMLDivElement>(null);
  const [chargeAttempted, setChargeAttempted] = useState(false);
  useEffect(() => setChargeAttempted(false), [house?.id, intakeParam]);
  const showChargeErrors = () => {
    flushSync(() => setChargeAttempted(true));
    focusChargeIssue(parkingForm.current);
  };
  const [parkReady, setParkReady] = useState(false);
  const onParkCart = useCallback((items: ParkingCart[], ready: boolean) => { setParkCarts(items); setParkReady(ready); }, []);
  const [cardEst, setCardEst] = useState<Estimate | null>(null);

  const [chosenPay, setPay] = useState('现金');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const charging = useRef(false);
  useEffect(() => { onBusyChange?.(busy); }, [busy, onBusyChange]);
  const [done, setDone] = useState<ChargeResult | null>(null);
  const [writeOpen,setWriteOpen]=useState(false);
  const writeAddress=house ? [house.lane,house.buildingNo,house.roomNo].filter(Boolean).join('/') : '';
  const [writtenBatch,setWrittenBatch]=useState<{id:number;receipt:string}|null>(null);
  const cardReady=!done?.card || done.card.id===writtenBatch?.id;
  const [checkedInvoice,setCheckedInvoice]=useState<number|null>(null);
  const cardInvoice=done?.card?.invoice;
  const [deliveredCard,setDeliveredCard]=useState<number|null>(null);
  const pendingCard=done?.card?.pending && done.card.id!==deliveredCard;
  const readyInvoiceId=!pendingCard && cardReady && !writeOpen && cardInvoice?.scope===invoiceScope ? cardInvoice.id : undefined;
  useEffect(()=>{
    if(readyInvoiceId && checkedInvoice!==readyInvoiceId)
      return offerInvoice(readyInvoiceId,()=>setCheckedInvoice(readyInvoiceId));
  },[readyInvoiceId,checkedInvoice,offerInvoice]);
  const invoiceDialog=invoiceOrder?.scope===invoiceScope?<CashierInvoice key={invoiceScope+invoiceOrder.id} id={invoiceOrder.id} scope={invoiceScope} writeReceipt={done?.card && cardReady ? writtenBatch?.receipt : undefined} steps={activeProof?.id===invoiceOrder.id?activeProof.steps:[]}
    onSteps={invoice=>setProof(p=>p?.id===invoiceOrder.id?{...p,invoice}:p)}
    onClose={()=>setInvoiceOrder(null)} onContinue={()=>{setInvoiceOrder(null);setProof(null)}}/>:null;

  useEffect(() => {
    request<BusinessRule[]>({ url: '/business/rules' }).then((r) => setRules(r.filter((x) => x.enabled))).catch(() => undefined);
    address.tree().then(setTree).catch((e) => setTreeError(e instanceof Error ? e.message : '地址加载失败'));
  }, []);

  const allowedIds = useMemo(() => {
    const a = session.access;
    if (!a || a.scopeAll) return null;
    return new Set(a.communityIds ?? []);
  }, [session.access]);
  const communities = useMemo(() => {
    const list = (tree ?? []).filter((c) => !c.isGroup);
    return allowedIds ? list.filter((c) => allowedIds.has(c.id)) : list;
  }, [tree, allowedIds]);
  const scopeLabel = useMemo(() => {
    const a = session.access;
    if (!a) return '按当前账号权限';
    if (a.scopeAll) return '全部管理处';
    if (session.actingOffice?.name) return session.actingOffice.name;
    if (a.communityIds?.length) return `${a.communityIds.length} 个小区`;
    return '未配置数据范围';
  }, [session.access, session.actingOffice]);

  // Only a scope-checked intake may supply the stable house ID. Never GET a query houseId
  // globally, parse houseLabel, or search a room string to guess an owner.
  useEffect(() => {
    const revision = ++navigationRevision.current;
    setWriteOpen(false); setDeep(null); setHouse(null); setPicked(null); setPickedShop(null); setResult(null); setDone(null); setErr('');
    setParkPlate(null); setParkCarts([]); setParkReady(false); setConfirmed(false); setBills(null);
    if (intakeParam === null || !validIntakeId) return;
    if (!tree || !session.access) return;
    let alive = true;
    request<Intake>({ url: `/vehicle-intakes/${intakeParam}` }).then(row => {
      if (!alive || revision !== navigationRevision.current) return;
      if (row.id !== Number(intakeParam)) throw new Error('登记返回的编号或房屋编号无效');
      if (row.shopBuildingId != null) {
        const community = communities.find(c => c.id === row.communityId);
        const shop = community?.buildings.find(b => b.id === row.shopBuildingId && b.buildingType === 'shop');
        if (row.houseId !== null || !shop) throw new Error('本次登记所属商铺不在当前授权地址范围，无法收费');
        setTab('pk'); setDeep({ query: intakeParam, row });
        return;
      }
      if (!row.houseId || !Number.isSafeInteger(row.houseId) || row.houseId <= 0) throw new Error('登记返回的编号或房屋编号无效');
      for (const community of communities) {
        for (const building of community.buildings) {
          const own = building.houses.find(h => h.id === row.houseId);
          if (!own) continue;
          const hit: HouseHit = { id: own.id, roomNo: own.roomNo, lane: building.lane, buildingNo: building.buildingNo, communityId: community.id, communityName: community.name,
            owner: own.ownerId ? { id: own.ownerId, name: own.ownerName ?? null, phone: own.ownerPhone ?? null } : null };
          setHouse(hit); setResult({ houses: [hit], vehicles: [], accessCards: [] });
          setTab('pk'); setDeep({ query: intakeParam, row });
          return;
        }
      }
      throw new Error('本次登记所属房屋不在当前授权地址范围，无法收费');
    }).catch(e => {
      if (alive && revision === navigationRevision.current) setDeep({ query: intakeParam, error: e instanceof Error ? e.message : '读取本次登记失败' });
    });
    return () => { alive = false; };
  }, [intakeParam, validIntakeId, renewalSearch, communities, tree, session.access]);
  const updateLinkedIntake = useCallback((row: Intake) => {
    setDeep(current => current?.query === intakeParam && current.row?.id === row.id ? { ...current, row } : current);
  }, [intakeParam]);
  const linkedIntake = deep?.query === intakeParam ? deep.row : undefined;
  const shopCommunity = linkedIntake?.shopBuildingId != null ? communities.find(c => c.id === linkedIntake.communityId) : undefined;
  const shopBuilding = shopCommunity?.buildings.find(b => b.id === linkedIntake?.shopBuildingId && b.buildingType === 'shop');
  const registeredShop: ParkHouse | null = shopBuilding && shopCommunity && linkedIntake
    ? { id: null, shopBuildingId: shopBuilding.id, communityId: shopCommunity.id, communityName: shopCommunity.name,
      buildingNo: formatShopLabel(shopBuilding), roomNo: '', owner: { id: null, name: linkedIntake.ownerName, phone: linkedIntake.ownerPhone } } : null;
  const deepReady = intakeParam === null || !!linkedIntake;
  const linkedBlocked = !!linkedIntake && (linkedIntake.kind !== 'paid' || linkedIntake.status === 'void' || !!linkedIntake.transaction || !!linkedIntake.familyCarId);

  // 生产 API 有的版本 /business/search 直接返回数组（旧形状），有的返回 {houses,vehicles,accessCards}。
  // 两种都吃下来，绝不让 r.houses 是 undefined 时把页面抛成「T is not iterable」。
  const normSearch = (r: unknown): SearchResult => {
    if (Array.isArray(r)) {
      const rows = r as Array<Record<string, unknown>>;
      const pick = (k: string) => rows.filter((x) => String(x.kind ?? x.type ?? '') === k) as never[];
      return { houses: pick('house'), vehicles: pick('vehicle'), accessCards: pick('card') };
    }
    const o = (r ?? {}) as Partial<SearchResult>;
    return { registrationMatches: o.registrationMatches ?? [], houses: o.houses ?? [], vehicles: o.vehicles ?? [], accessCards: o.accessCards ?? [] };
  };

  const searchByQ = useCallback(async (kw: string, preview?: (result: SearchResult) => void): Promise<SearchResult> => {
    const term = kw.trim().toUpperCase();
    const fullPlate = /^[\u4e00-\u9fff][A-Z][A-Z0-9]{5,6}$/.test(term);
    const plateFragment = /^[A-Z0-9]{4,7}$/.test(term);
    const readOnsite = async () => {
      try {
        let q = await accessCardIssuance.createParkingQuery(kw.trim());
        for (let i = 0; i < 10 && (q.status === 'pending' || q.status === 'running'); i += 1) {
          await new Promise((r) => setTimeout(r, 800));
          q = await accessCardIssuance.parkingQuery(q.id);
        }
        if (q.status === 'failed') throw new Error(q.error || '现场停车查询失败，请重试或检查现场助手');
        if (q.status !== 'completed') throw new Error(`现场停车查询仍未完成（查询 ${q.id}），请稍后重试；当前不能判定没有车辆`);
        return { query: q };
      } catch (error) {
        return { error };
      }
    };
    // A suffix always needs the field gateway. Start its queue wait alongside PMS.
    const earlyOnsite = plateFragment ? readOnsite() : null;
    const [parkRaw, cardRaw] = await Promise.all([
      request<unknown>({ url: '/business/search', query: { q: kw, serviceType: 'parking_monthly' } }),
      embeddedRenewalPlate && fullPlate && term === embeddedRenewalPlate.trim().toUpperCase() ? [] :
        request<unknown>({ url: '/business/search', query: { q: kw, serviceType: 'access_card' } }),
    ]);
    const park = normSearch(parkRaw);
    const card = normSearch(cardRaw);
    const uniq = <T extends { id: number }>(a: T[], b: T[]) => [...a, ...b].filter((x, i, arr) => arr.findIndex((y) => y.id === x.id) === i);
    const merged: SearchResult = { houses: uniq(park.houses, card.houses), vehicles: uniq(park.vehicles, card.vehicles), accessCards: uniq(park.accessCards, card.accessCards) };
    const matches = (plate: string) => fullPlate ? plate.toUpperCase() === term : plate.toUpperCase().includes(term);
    const onsitePhones: Record<number, string> = {};
    const matchedPhones: Record<number, string> = {};
    if (/^\d{4,}$/.test(term)) {
      for (const h of merged.houses) {
        if (h.owner?.phone?.includes(term)) matchedPhones[h.id] = h.owner.phone;
      }
    }
    if (fullPlate || plateFragment) {
      merged.vehicles = merged.vehicles.filter(v => matches(v.plateNo));
    }
    const registrations = embeddedRenewalPlate ? [] : park.registrationMatches ?? [];
    const queryOnsite = (!!embeddedRenewalPlate && !!park.registrationMatches?.length) || plateFragment || (fullPlate && !merged.vehicles.some(v => merged.houses.some(h => h.id === v.houseId)));
    const directory: HouseHit[] = [];
    if (queryOnsite || registrations.length) {
      for (const c of communities) for (const b of c.buildings) for (const h of b.houses) {
        directory.push({ id: h.id, roomNo: h.roomNo, lane: b.lane, buildingNo: b.buildingNo,
          communityId: c.id, communityName: c.name,
          owner: h.ownerId ? { id: h.ownerId, name: h.ownerName ?? null, phone: h.ownerPhone ?? null } : null });
      }
    }
    if (queryOnsite) {
      preview?.({ ...merged, houses: [...merged.houses], vehicles: [...merged.vehicles],
        accessCards: [...merged.accessCards], matchedPhones, onsitePending: true });
      try {
        const q = await (earlyOnsite ?? readOnsite()).then(result => {
          if ('error' in result) throw result.error;
          return result.query;
        });
        const rows = q.rows ?? [];
        const plateHouses = new Map<string, Set<number>>();
        const parkingRooms = new Map<string, Set<string>>();
        const onsiteDatabases = new Map<string, Set<string>>();
        const multipleRooms = new Set<string>();
        for (const vehicle of merged.vehicles) {
          const key = vehicle.plateNo.toUpperCase();
          const ids = plateHouses.get(key) ?? new Set<number>();
          if (vehicle.houseId) ids.add(vehicle.houseId);
          plateHouses.set(key, ids);
        }
        const roomRequests = new Map<string, Promise<HouseHit[]>>();
        const mergeRow = async (row: typeof rows[number]) => {
          const f = row.fields || {};
          // SQL providers preserve different identifier casing. Prefer the dedicated
          // room snapshot; older gateways used owner_Name or the vehicle note.
          const fields = new Map(Object.entries(f).map(([key, value]) => [key.toLowerCase(), value]));
          const textField = (...keys: string[]) => keys.map(key => String(fields.get(key) ?? '').trim()).find(Boolean) || '';
          const plate = textField('p_plate', 'car_no').toUpperCase();
          const legacyRoom = legacyParkingRoomField(f)?.value || (parkingRoomAddress(textField('p_note'), row.database) ? textField('p_note') : '');
          const rawRoom = parkingRoomAddress(legacyRoom, row.database)?.key
            ?? legacyRoom.replace(/^(\d+)-(\d+)-(\d+)$/, '$1/$2/$3');
          // Legacy parking uses zero-padded building numbers (198/03/301),
          // while the address book stores 3. Normalize only numeric address paths,
          // never the plate/suffix (03212 must retain its leading zero).
          const room = /^\d+\/\d+\/\d+$/.test(rawRoom)
            ? rawRoom.split('/').map(part => part.replace(/^0+(?=\d)/, '')).join('/') : rawRoom;
          const plateHit = !!plate && matches(plate);
          const phoneHit = /^\d+$/.test(term) && [...fields].find(([key, value]) =>
            /(?:tel|phone|mobile)/.test(key) && String(value ?? '').includes(term));
          if (!plateHit && !phoneHit) return;
          if (plateHit) {
            if (!plateHouses.has(plate)) plateHouses.set(plate, new Set());
            if (row.database === 'parking1' || row.database === 'parking2') {
              const databases = onsiteDatabases.get(plate) ?? new Set<string>();
              databases.add(row.database);
              onsiteDatabases.set(plate, databases);
            }
            // 未能解析的门牌可能带有人名后缀，仅保留原文供按车牌续费核对。
            const displayRoom = legacyRoom || [textField('owner__owner_name'), textField('owner__owner_add')]
              .find(value => /^(?:198|228)[/-]\d{1,2}[/-]\d{2,4}/.test(value));
            if (displayRoom) {
              const labels = parkingRooms.get(plate) ?? new Set<string>();
              labels.add(displayRoom);
              parkingRooms.set(plate, labels);
            }
          }
          const match = row.pmsMatch;
          let hit: HouseHit | undefined;
          if (match?.houseId) {
            if (match.status !== 'disabled' && (!match.house || match.house.id === match.houseId)) {
              hit = directory.find(h => h.id === match.houseId);
            }
          } else if (/^\d+\/\d+$/.test(room)) {
            const [building, unit] = room.split('/').map(Number);
            const candidates = directory.filter(h => /^\d+$/.test(h.buildingNo) && Number(h.buildingNo) === building &&
              /^\d+$/.test(h.roomNo) && Number(h.roomNo) === unit);
            if (candidates.length === 1) hit = candidates[0];
            else if (candidates.length > 1 && plateHit) multipleRooms.add(plate);
          } else if (/^\d+\/\d+\/\d+$/.test(room)) {
            const parts = room.split('/');
            const exactRoom = (h: HouseHit) => [h.lane, h.buildingNo, h.roomNo]
              .every((part, index) => String(part ?? '').replace(/^0+(?=\d)/, '') === parts[index]);
            const local = directory.filter(exactRoom);
            if (!local.length && !roomRequests.has(room)) roomRequests.set(room, request<unknown>({ url: '/business/search', query: { q: room } })
              .then(value => normSearch(value).houses.filter(exactRoom))
              .catch(() => {
                merged.searchWarning = '停车系统已返回车辆，部分 PMS 房号查询未完成';
                return [];
              }));
            const candidates = local.length ? local : await roomRequests.get(room)!;
            if (candidates.length === 1) hit = candidates[0];
            else if (candidates.length > 1 && plateHit) multipleRooms.add(plate);
          }
          if (hit) {
            if (phoneHit && !onsitePhones[hit.id]) onsitePhones[hit.id] = String(phoneHit[1]);
            if (!merged.houses.some(h => h.id === hit.id)) merged.houses.push(hit);
          }
          if (plateHit && hit) plateHouses.get(plate)?.add(hit.id);
        };
        for (let offset = 0; offset < rows.length; offset += 6) {
          await Promise.all(rows.slice(offset, offset + 6).map(mergeRow));
        }
        merged.vehicles = Array.from(plateHouses, ([plateNo, ids], index) => {
          const existing = merged.vehicles.find(v => v.plateNo.toUpperCase() === plateNo);
          const houseId = ids.size === 1 ? [...ids][0] : null;
          return { id: existing?.id ?? -(index + 1), plateNo, houseId,
            parkingRooms: [...(parkingRooms.get(plateNo) ?? [])], multipleRooms: ids.size > 1 || multipleRooms.has(plateNo),
            onsiteDatabases: [...(onsiteDatabases.get(plateNo) ?? [])],
            ownerId: merged.houses.find(h => h.id === houseId)?.owner?.id ?? null, validUntil: existing?.validUntil ?? null };
        });
      } catch (error) {
        if (park.registrationMatches?.length || merged.vehicles.length || merged.houses.some(h => h.owner?.phone?.includes(term))) merged.searchWarning = '现场车牌查询未完成，当前仅显示 PMS 记录';
        else throw new Error(`车牌查询未完成：${error instanceof Error ? error.message : '现场停车库暂不可用'}。不能据此判断车辆不存在。`);
      }
    }
    const addressMatches = merged.houses.filter(h =>
      [h.communityName, h.lane, h.buildingNo, h.roomNo].some(value => value?.toUpperCase().includes(term)),
    ).map(h => h.id);
    merged.onsitePhones = onsitePhones;
    merged.matchedPhones = matchedPhones;
    merged.addressMatches = addressMatches;
    if (fullPlate || plateFragment || registrations.length || Object.keys(matchedPhones).length) {
      merged.vehicles = merged.vehicles.filter(v => matches(v.plateNo));
      merged.accessCards = merged.accessCards.filter(c => c.cardNo.includes(term));
      const ids = new Set([...addressMatches, ...registrations.map(r => r.houseId), ...merged.vehicles.map(v => v.houseId), ...merged.accessCards.map(c => c.houseId)]);
      merged.houses = merged.houses.filter(h => ids.has(h.id) || !!matchedPhones[h.id] || !!onsitePhones[h.id] || h.owner?.name?.includes(kw));
      merged.plateMatches = merged.vehicles.length > 0;
    }
    for (const match of registrations) {
      if (!merged.houses.some(h => h.id === match.houseId)) {
        const room = directory.find(h => h.id === match.houseId);
        if (room) merged.houses.push(room);
      }
      const existing = merged.vehicles.find(v => v.plateNo === match.plateNo && v.houseId === match.houseId);
      if (existing) Object.assign(existing, { contactPhone: match.contactPhone, openIntakeId: match.openIntakeId });
      else merged.vehicles.push({ id: -match.id, plateNo: match.plateNo, houseId: match.houseId,
        contactPhone: match.contactPhone, openIntakeId: match.openIntakeId, ownerId: null, validUntil: null });
      merged.plateMatches = true;
    }
    return merged;
  }, [communities, embeddedRenewalPlate]);

  const billRequest = useRef(0);
  const [paidRevision,setPaidRevision] = useState(0);
  const loadBills = (h: HouseHit, selectedIds?:string[], generated=false, preserveSelection=false) => {
    const revision = navigationRevision.current;
    const requestId = ++billRequest.current;
    setBills(null); setBillErr('');
    // 按具体房屋 id 实时查 MIS 未收账单（不再按房号模糊查本地导入表：那张表是一次性导入的历史数据，
    // 且同号房会把别的小区也带出来）
    const read=()=>request<{ rows: MisRow[] }>({ url: '/fees/mis/bills', query: { houseId: h.id, status: 'unpaid', page: 1, pageSize: 300 }, timeout: 25000 });
    const reread=async()=>{
      let result=await read();
      if(generated&&selectedIds?.length){
        for(const wait of [500,1500,3000]){
          if(selectedIds.every(id=>result.rows.some(b=>b.id===id)))return result;
          await new Promise(resolve=>setTimeout(resolve,wait));
          if(revision!==navigationRevision.current||requestId!==billRequest.current)return result;
          result=await read();
        }
        if(!selectedIds.every(id=>result.rows.some(b=>b.id===id)))throw new Error('应收已生成，但未查齐对应未缴账单。请刷新核对，不要重复生成或收款。');
      }
      return result;
    };
    reread()
      .then((r) => {
        if (revision !== navigationRevision.current) return;
        if (requestId !== billRequest.current) return;
        const own: Bill[] = r.rows
          .map((m) => ({ id: m.id, feeCode: m.feeCode, feeName: m.feeName || m.feeCode, period: m.period, amountCents: m.amountCents, status: m.status, remark: m.remark }))
          .sort((a, b) => a.period.localeCompare(b.period));
        const month=billingMonth();
        setBills(own);
        setSelBills(own.filter(b=>(!selectedIds||selectedIds.includes(b.id)) &&
          (preserveSelection||currentOrFuture(b.period,month))).map(b=>b.id));
      })
      .catch((e) => { if (revision === navigationRevision.current && requestId === billRequest.current) { setBills([]); setBillErr(e instanceof Error ? e.message : 'MIS 查询失败'); } });
  };

  const applyHouse = (h: HouseHit | null, from: SearchResult | null) => {
    navigationRevision.current += 1;
    setHouse(h); setPickedShop(null); setResult(from); setDone(null); setConfirmed(false);
    setParkPlate(null); setParkCarts([]); setParkReady(false); setCardEst(null); setCardQty(1); setCardFree(false); setGiftReason(''); setStation(null); setTab('wy');
    if (h && !embeddedRenewalPlate) loadBills(h); else setBills(null);
  };

  const parkingRequestId=params.get('parkingRequest');
  useEffect(()=>{
    if(!parkingRequestId||!/^\d+$/.test(parkingRequestId)||!tree||!session.access||embedded)return;
    let active=true;
    const revision=navigationRevision.current;
    request<Array<{id:string;house_id:number;plate:string;state:string;fee_code:string;bills:{billId:string;action:string}[]}>>({
      url:'/fees/mis/parking/requests',query:{id:parkingRequestId}
    }).then(rows=>{
      if(!active||revision!==navigationRevision.current)return;
      const row=rows.find(r=>String(r.id)===parkingRequestId);
      if(!row||row.state!=='ready')throw new Error('该申请当前无法收款，请查看办理记录');
      for(const c of communities)for(const b of c.buildings){
        const h=b.houses.find(item=>item.id===row.house_id);if(!h)continue;
        const hit:HouseHit={id:h.id,roomNo:h.roomNo,lane:b.lane,buildingNo:b.buildingNo,communityId:c.id,communityName:c.name,
          owner:h.ownerId?{id:h.ownerId,name:h.ownerName??null,phone:h.ownerPhone??null}:null};
        setHouse(hit);setResult({houses:[hit],vehicles:[],accessCards:[]});setTab(row.fee_code==='14'?'garage':'bw');
        setParkingBillPlates(Object.fromEntries(row.bills.map(b=>[b.billId,row.plate])));
        loadBills(hit,row.bills.filter(bill=>bill.action==='reuse').map(bill=>bill.billId));return;
      }
      throw new Error('本申请房号不在当前授权地址范围');
    }).catch(e=>{if(active)setErr(e.message)});
    return ()=>{active=false;};
  },[parkingRequestId,tree,session.generation,embedded]);

  const chooseHouse = async (p: PickedHouse) => {
    setPicked(p);
    const hit: HouseHit = {
      id: p.houseId, roomNo: p.roomNo, lane: p.lane, buildingNo: p.buildingNo,
      communityId: p.communityId, communityName: p.communityName,
      owner: p.ownerId ? { id: p.ownerId, name: p.ownerName, phone: p.ownerPhone } : null,
    };
    applyHouse(hit, { houses: [hit], vehicles: [], accessCards: [] });
    const revision = navigationRevision.current;
    try {
      const r = await searchByQ(`${p.buildingNo}/${p.roomNo}`);
      if (revision !== navigationRevision.current) return;
      const exact = r.houses.find((x) => x.id === p.houseId) ?? hit;
      applyHouse(exact, { houses: [exact], vehicles: r.vehicles.filter((v) => v.houseId === p.houseId), accessCards: r.accessCards.filter((x) => x.houseId === p.houseId) });
    } catch { /* 车辆/门禁查不到不影响已选房号 */ }
  };

  const remoteSearch = async () => {
    const kw = remoteQ.trim();
    if (!kw) return;
    setSearching(true); setErr('');
    try {
      const r = await searchByQ(kw);
      const first = (r.vehicles[0]?.houseId && r.houses.find((h) => h.id === r.vehicles[0].houseId)) || r.houses[0] || null;
      if (first) {
        applyHouse(first, { houses: [first], vehicles: r.vehicles.filter((v) => v.houseId === first.id), accessCards: r.accessCards.filter((x) => x.houseId === first.id) });
        setRemoteOpen(false);
      } else setErr('没查到匹配的住户/车辆，换个关键词试试');
    } catch (e) { setErr(e instanceof Error ? e.message : '查询失败'); }
    finally { setSearching(false); }
  };

  /** 统一查询框的结果：房号→物业费；车牌→停车续期并选中该车；门禁卡→门禁 */
  const onUniPick = (p: UniPick) => {
    setErr('');
    if (embeddedRenewalPlate && (p.kind !== 'vehicle' || p.vehicle.plateNo !== embeddedRenewalPlate || p.vehicle.openIntakeId)) {
      setErr(`请选择已登记的车牌 ${embeddedRenewalPlate}`);
      return;
    }
    const all = p.all;
    const byHouse = (houseId: number | null) => (houseId == null ? null : all.houses.find((h) => h.id === houseId) ?? null);
    if (p.kind === 'house') {
      applyHouse(p.hit as HouseHit, { houses: [p.hit as HouseHit], vehicles: all.vehicles.filter((v) => v.houseId === p.hit.id), accessCards: all.accessCards.filter((c) => c.houseId === p.hit.id) } as never);
      setTab('wy');
      return;
    }
    const h = byHouse(p.kind === 'vehicle' ? p.vehicle.houseId : p.card.houseId);
    if (p.kind === 'vehicle' && p.vehicle.openIntakeId) {
      navigate('/cashier?intakeId=' + p.vehicle.openIntakeId);
      return;
    }
    if (!h && p.kind === 'vehicle') {
      if (p.vehicle.onsiteDatabases?.length) {
        applyHouse(null, { houses: [], vehicles: [p.vehicle as Vehicle], accessCards: [] });
        setPicked(null);
        setParkPlate(p.vehicle.plateNo);
        setTab('pk');
        return;
      }
      applyHouse(null, null);
      setPicked(null);
      const rooms = p.vehicle.parkingRooms;
      const onsite = rooms?.length ? `停车系统登记房号为「${rooms.join('」「')}」。` : '';
      const reason = p.vehicle.multipleRooms ? '有多个房号候选'
        : p.all.searchWarning?.includes('房号查询未完成') ? 'PMS 房号查询未完成' : 'PMS 未匹配到对应房号';
      setErr(`已查到车牌 ${p.vehicle.plateNo}。${onsite}${reason}，请搜索并核对房号后办理。`);
      return;
    }
    if (!h) { setErr('这条记录没有关联房号，无法办理'); return; }
    applyHouse(h as HouseHit, {
      houses: [h as HouseHit],
      vehicles: all.vehicles.filter((v) => v.houseId === h.id),
      accessCards: all.accessCards.filter((c) => c.houseId === h.id),
    } as never);
    if (p.kind === 'vehicle') { setParkPlate(p.vehicle.plateNo); setTab('pk'); }
    else setTab('ac');
  };

  const selectedVehicle = result?.vehicles.find(v => v.plateNo === parkPlate && v.houseId === (house?.id ?? null));
  const plateOnly = !house && tab === 'pk' && !!selectedVehicle?.onsiteDatabases?.length;
  const site = selectedVehicle?.onsiteDatabases?.includes('parking1') ? '枫桦景苑一期' : '枫桦景苑二期';
  const parkingCommunity = plateOnly ? communities.find(c => c.name === site)
    ?? communities.find(c => c.name === '枫桦景苑一期' || c.name === '枫桦景苑二期') : undefined;
  const selectedShop: ParkHouse | null = pickedShop?.buildingId ? {
    id: null, shopBuildingId: pickedShop.buildingId, communityId: pickedShop.communityId, communityName: pickedShop.communityName,
    buildingNo: pickedShop.buildingText ?? '', roomNo: '',
  } : null;
  const businessShop = registeredShop ?? selectedShop;
  const parkingSubject = house ?? businessShop ?? (plateOnly
    ? { id: null, communityId: parkingCommunity?.id ?? null, communityName: parkingCommunity?.name, buildingNo: '', roomNo: '' } : null);
  const vehiclePhone = linkedIntake?.contactPhone || selectedVehicle?.contactPhone;
  useEffect(()=>{setStation(null)},[house?.communityId]);
  const cardRules = rules.filter(r => r.serviceType === 'access_card' && (r.communityId == null || r.communityId === house?.communityId));
  const giftRule = cardRules.find(r => r.unitPriceCents === 0);
  const standardRule = cardRules.find(r => r.unitPriceCents > 0);
  const cardRule = cardFree ? giftRule : standardRule;
  const zeroCard = tab === 'ac' && cardFree;
  const historyHouse = useMemo(() => house?.communityId ? {
    houseId: house.id, communityId: house.communityId, communityName: house.communityName,
    lane: house.lane, buildingNo: house.buildingNo, roomNo: house.roomNo,
  } : null, [house]);
  const groups = useMemo(() => {
    const result: Record<BillTab, Bill[]> = { wy: [], bw: [], garage: [] };
    for (const bill of bills ?? []) result[billTab(bill.feeName, bill.feeCode)].push(bill);
    return result;
  }, [bills]);
  const isBillTab = tab === 'wy' || tab === 'bw' || tab === 'garage';
  const tabBills = isBillTab ? groups[tab] : [];
  const billLabel = isBillTab ? billLabels[tab] : '';
  const monthNow=billingMonth();
  const tabArrears = tabBills.reduce((sum, bill) => sum + bill.amountCents, 0);
  const selBillRows = useMemo(() => tabBills.filter((b) => selBills.includes(b.id)), [tabBills, selBills]);
  const selBillTotal = useMemo(() => selBillRows.reduce((s, b) => s + b.amountCents, 0), [selBillRows]);



  function toggleProjectBills() {
    const ids = new Set(tabBills.map(b => b.id));
    setSelBills(previous => {
      const keep = previous.filter(id => !ids.has(id));
      const selected = new Set(previous);
      return tabBills.every(row => selected.has(row.id)) ? keep : [...keep, ...ids];
    });
  }
  // 服务端试算（金额不在端上乘）
  useEffect(() => {
    if (tab !== 'ac' || !house || !cardRule || cardFree) { setCardEst(null); return; }
    let alive = true;
    request<Estimate>({ method: 'POST', url: '/business/estimate', data: { serviceType: 'access_card', ruleId: cardRule.id, houseId: house.id, ownerId: house.owner?.id, quantity: cardQty } })
      .then((e) => { if (alive) setCardEst(e); }).catch(() => { if (alive) setCardEst(null); });
    return () => { alive = false; };
  }, [tab, house, cardRule, cardQty, cardFree]);

  const cartTotal = isBillTab ? selBillTotal : tab === 'pk' ? parkCarts.reduce((t, x) => t + x.estimate.amountCents, 0) : (cardFree ? 0 : (cardEst?.amountCents ?? 0));
  const hmChoice=useHmpayChoice(JSON.stringify([invoiceScope,session.generation,tab,house?.id,cartTotal,tab==='pk'?parkCarts.map(x=>[x.plate,x.months]):cardQty]));
  const pay=hmChoice.method==='wechat'?'微信':hmChoice.method==='alipay'?'支付宝':chosenPay;
  const cashPayment = payCode(pay) === 'cash';

  // MIS 月账单由 MisCollectionPanel 独立确认实收。
  const canCharge = deepReady && !(tab === 'pk' && linkedBlocked) && (isBillTab ? false : tab === 'pk'
    ? parkReady && parkCarts.every(item => item.collectionDate === collectionDate) : (!!station && !!cardRule && (cardFree || !!cardEst)));

  const hmpay=useHmpay(JSON.stringify([invoiceScope,session.generation,tab,house?.id]),canCharge&&!done&&!isBillTab&&cartTotal>0&&!busy,{houseId:house?.id,due:cartTotal,suggest:hmChoice.suggest});
  const paymentReady = zeroCard || (!!pay.trim() && (!cashPayment || cartTotal === 0 || confirmed));
  const switchToRenewal = useContext(RegistrationRenewal);
  const charge = async () => {
    if ((!house && !plateOnly && !businessShop) || !canCharge || charging.current || !paymentReady) return;
    charging.current = true;
    const revision = navigationRevision.current;
    setBusy(true); setErr('');
    try {
      if (tab === 'pk' && parkCarts.length) {
        // 一辆车一笔流水（各自续期、各自重试）；中途失败时已登记的照常保留，没登记的提示重办
        const okList: Array<{ c: ParkingCart; txn: { id: number; txnNo: string; externalSyncStatus: string } }> = [];
        let failMsg = '';
        // 所有新办先查重，避免同一购物车中先收了其他车辆的款才发现重牌。
        const checks = new Map<number, number>();
        for (const c of parkCarts) {
          if (!c.intakeId || !c.systems.some(s => s.kind === 'local')) continue;
          const current = await request<Intake>({ url: `/vehicle-intakes/${c.intakeId}` });
          if (revision !== navigationRevision.current) return;
          if (!current.plate || current.transaction || current.status === 'void') continue;
          const result = await checkRegistration(current.plate, () => revision !== navigationRevision.current);
          if (!result || revision !== navigationRevision.current) return;
          if (result.exists) {
            switchToRenewal?.(current.plate);
            return;
          }
          checks.set(c.intakeId, result.id);
        }
        for (const c of parkCarts) {
          try {
            if (revision !== navigationRevision.current) return;
            if (c.intakeId) {
              const current = await request<Intake>({ url: `/vehicle-intakes/${c.intakeId}` });
              if (revision !== navigationRevision.current) return;
              if (intakeParam === String(current.id)) setDeep({ query: intakeParam, row: current });
              if (current.id !== c.intakeId || current.houseId !== (house?.id ?? null)
                  || (current.shopBuildingId ?? null) !== (businessShop?.shopBuildingId ?? null)
                  || current.kind !== 'paid' || current.transaction || current.status === 'void' || current.familyCarId) {
                setConfirmed(false); throw new Error('本次登记状态已变化（已收款 / 已撤销 / 已转亲情车或房屋不匹配），请查看登记详情，不要重复收费');
              }
            }
            const storageKey = house && !c.intakeId ? 'pms.parking-payment.' + JSON.stringify([invoiceScope, house.id, c.plate]) : null;
            const parkingPaymentKey = storageKey ? sessionStorage.getItem(storageKey) || crypto.randomUUID() : undefined;
            if (storageKey && parkingPaymentKey) sessionStorage.setItem(storageKey, parkingPaymentKey);
            const txn = await request<{ id: number; txnNo: string; externalSyncStatus: string }>({ method: 'POST', url: '/business/complete', data: {
               serviceType: 'parking_monthly', ruleId: c.rule.id, houseId: house?.id, ownerId: house?.owner?.id, plateNo: c.plate,
              ...(businessShop ? { shopBuildingId: businessShop.shopBuildingId } : {}),
              ...(c.custom
                ? { startDate: c.custom.startDate, endDate: c.custom.endDate, manualAmountCents: c.custom.manualAmountCents, customReason: c.custom.reason }
                : { months: c.months, currentEndDate: c.currentEndDate || undefined }),
              parkingSystems: c.systems, mainSpaceNo: c.mainSpaceNo, civilSpaceNo: c.civilSpaceNo, confirmedVehicleClass: c.rule.config?.vehicleClass || undefined, ...(c.legacyStartDate ? { legacyStartDate: c.legacyStartDate } : {}), ...(c.intakeId ? { intakeId: c.intakeId, duplicateCheckQueryId: checks.get(c.intakeId) } : {}), expectedAmountCents: c.estimate.amountCents, parkingPaymentKey, paymentMethod: payCode(pay), remark: payCode(pay) === 'other' ? `收款方式：${pay}` : undefined,
              collectionDate: c.collectionDate,
            } }).catch(error => {
              if (error?.httpStatus === 400 && storageKey) sessionStorage.removeItem(storageKey);
              throw error;
            });
            if (storageKey) sessionStorage.removeItem(storageKey);
            if (revision !== navigationRevision.current) return;
            okList.push({ c, txn });
            if (c.intakeId && intakeParam === String(c.intakeId)) {
              void request<Intake>({ url: `/vehicle-intakes/${c.intakeId}` }).then(row => {
                if (revision === navigationRevision.current) setDeep({ query: intakeParam, row });
              }).catch(() => undefined); // Payment succeeded; refresh failure must never invite a second charge.
            }
          } catch (e) {
            if (revision !== navigationRevision.current) return;
            const reason = e instanceof Error ? e.message : '提交结果未知';
            failMsg = /已有(?:泊位费|停车管理费)申请 #/.test(reason)
              ? `${c.plate} ${reason}`
              : `${c.plate} 收款未取得成功回执，请先核对办理记录，勿重复收款或续期。${reason}`;
            break;
          }
        }
        if (!okList.length) throw new Error(failMsg || '收款失败');
        const amt = okList.reduce((t, x) => t + x.c.estimate.amountCents, 0);
        setParkingOpen(true);
        setDone({ title: `停车续期 ${okList.map((x) => x.c.plate).join('、')}`, amountCents: amt, receiptNo: okList.map((x) => x.txn.txnNo).filter(Boolean).join('、') || '—', tasks:
          okList.map((x) => ({ txnId:x.txn.id, icon: 'car' as const, title: `续期 ${x.c.systemsLabel} · ${x.c.plate} 至 ${x.c.estimate.endDate}`,
            note: x.txn.externalSyncStatus === 'review' ? '已登记，待经理审核通过后续期，勿重复收款'
              : x.txn.externalSyncStatus === 'awaiting_docs' ? '新办车牌：款已收，等业主扫码填车牌、上传资料并审核通过后自动办理，进度在「车牌登记审核」'
              : syncNote(x.txn.externalSyncStatus), state: resultState(x.txn.externalSyncStatus) })) });
        okList.filter((x) => !['review', 'awaiting_docs'].includes(x.txn.externalSyncStatus)).forEach((x) => watchSync(x.txn.id, `续期 ${x.c.systemsLabel} · ${x.c.plate} 至 ${x.c.estimate.endDate}`));
        if (failMsg) toast(`${failMsg}；已登记 ${okList.length} 辆，请按车牌核对其余记录`);
      } else if (tab === 'ac' && cardRule && house && station) {
        const data = {serviceType:'access_card', ruleId:cardRule.id, houseId:house.id, ownerId:house.owner?.id,
          quantity:cardQty, free:cardFree, paymentMethod:cardFree ? undefined : payCode(pay), workstationId:station.id, standardResourceId:station.resourceId,expectedAmountCents:cartTotal,remark:cardFree ? giftReason.trim() || '零元发卡' : undefined};
        const signature = JSON.stringify(data);
        const stored = sessionStorage.getItem(cardIntentStorage);
        const intent: {signature:string;key:string} = stored ? JSON.parse(stored) : {signature,key:crypto.randomUUID()};
        if (intent.signature !== signature) throw new Error('上次收款结果待核对，请先按原资料查询或查看办理记录');
        sessionStorage.setItem(cardIntentStorage,JSON.stringify(intent));
        setWrittenBatch(null);
        setWriteOpen(true);
        const payment = await request<{id:number;txnNo:string;amountCents:number;status:string;snapshot?:{cardIssue?:{batchId?:number;error?:string}}}>({
          method:'POST',url:'/business/complete',data:{...data,cardPaymentKey:intent.key},
        }).catch(error=>{
          if (error instanceof Error && 'httpStatus' in error && error.httpStatus === 400) sessionStorage.removeItem(cardIntentStorage);
          throw error;
        });
        sessionStorage.removeItem(cardIntentStorage);
        if(revision!==navigationRevision.current)return;
        const invoice=!cardFree && ['pending_card','paid'].includes(payment.status) && payment.amountCents>0
          ? {id:payment.id,scope:invoiceScope} : undefined;
        const issue = payment.snapshot?.cardIssue;
        if(!issue?.batchId)setWriteOpen(false);
        setDone({title:cardFree ? `零元发卡 ${cardQty} 张` : `门禁卡 ${cardQty} 张`,amountCents:payment.amountCents,receiptNo:'—',
          card:issue?.batchId ? {id:issue.batchId,station:station.name,txnNo:payment.txnNo,pending:payment.status==='pending_card',invoice} : undefined,
          tasks:issue?.batchId ? [] : [{icon:'key',title:'发卡',note:issue?.error || '未取得发卡回执，请核对办理记录',state:'attention'}]});
      }
      setConfirmed(false);
    } catch (e) { if (revision === navigationRevision.current) { setWriteOpen(false); const message = e instanceof Error ? e.message : '收款失败'; setErr(message); toast(message); } }
    finally { charging.current = false; setBusy(false); }
  };

  /** 停车收款后跟踪现场执行：3 秒一轮、最多 3 分钟，并把已等待秒数写在状态里，别让前台干等 */
  const watchSync = (id: number, title: string) => {
    const started = Date.now();
    type TaskState = ChargeResult['tasks'][number]['state'];
    const setTaskNote = (patch: { state?: TaskState; note?: string; at?:string }) => {
      setDone((d) => (d ? { ...d, tasks: d.tasks.map((k) => (k.txnId === id && k.title === title ? { ...k, ...patch } : k)) } : d));
    };
    const tick = () => {
      const waited = Math.round((Date.now() - started) / 1000);
      request<Array<{ id: number; externalSyncStatus: string; snapshot?: { execution?: { finishedAt?:string; manualDone?:unknown; lastError?: string | null; steps?: Array<{ label: string; status: string; verifiedFamilyEnd?: string }> } } }>>({ url: '/business/transactions' })
        .then((list) => {
          const t = list.find((x) => x.id === id);
          if (!t) throw Error('未读取到本次停车办理单');
          const st = t.snapshot?.execution?.manualDone?'manual':t.externalSyncStatus;
          const steps = t.snapshot?.execution?.steps ?? [];
          const familyEnd = steps[0]?.verifiedFamilyEnd;
          if (familyEnd && steps.every(x => x.verifiedFamilyEnd === familyEnd) && ['queued','running','synced'].includes(st)) {
            setTaskNote({ state:'done', at:t.snapshot?.execution?.finishedAt,
              note:'授权已核对，有效至 '+familyEnd+(st === 'synced' ? '。' : '，后台继续同步。') });
            return;
          }
          const doing = steps.find((x) => x.status === 'pending' || x.status === 'waiting');
          const final = ['review', 'awaiting_docs', 'synced', 'manual', 'failed', 'dry_run', 'mocked'].includes(st);
          if (final) {
            setTaskNote({ state: resultState(st), at:t.snapshot?.execution?.finishedAt, note: syncNote(st, t.snapshot?.execution?.lastError) });
            return;
          }
          setTaskNote({
            state: resultState(st),
            note: `已等待 ${waited} 秒${doing ? ` · 正在写 ${doing.label}` : ' · 等待现场助手取任务'}（约 10–40 秒，现场电脑不在线会更久）`,
          });
          if (waited < 180) setTimeout(tick, 3000);
          else setTaskNote({ state: 'attention', note: '现场助手 3 分钟内没有回执，任务已保留：到「待处理」可查看/重试，钱已收、不要重复收款' });
        })
        .catch(() => {
          if(waited>=180){setTaskNote({state:'attention',note:'尚未取得停车回执，请到办理记录核对原单。'});return}
          setTaskNote({ state: 'queued', note: `已等待 ${waited} 秒 · 正在取回执…` });
          if (waited < 180) setTimeout(tick, 3000);
        });
    };
    setTimeout(tick, 1500);
  };

  const reset = () => { navigationRevision.current += 1; setPicked(null); setPickedShop(null); setHouse(null); setResult(null); setBills(null); setDone(null); setErr(''); if (intakeParam !== null) navigate('/cashier'); };

  // ---------- 结果页 ----------
  if (done && deepReady) {
    return (
      <div className="resultWrap counter-result">
        {cardReady && !writeOpen && invoiceDialog}
        {parkingOpen&&!done.card&&<ReceiptDialog title="停车收款已登记" summary={done.receiptNo}
          steps={done.tasks.map(t=>({label:t.state==='done'?'停车系统续期已完成':t.state==='queued'||t.state==='running'?'等待停车系统续期回执':taskLabels[t.state],
            state:t.state==='done'?'done':t.state==='queued'||t.state==='running'?'waiting':'attention',at:t.at,note:t.title+' · '+t.note}))}
          onClose={()=>setParkingOpen(false)}/>}
        <div className="card">
            {done.card && <><CardIssuanceProgress key={done.card.id} id={done.card.id} station={done.card.station}
              writeWindow={{open:writeOpen,address:writeAddress,quantity:cardQty,onClose:()=>setWriteOpen(false),onOpen:()=>setWriteOpen(true)}}
              onDelivered={batch=>setDeliveredCard(batch.id)}
              onWritten={batch=>setWrittenBatch({
              id:batch.id,receipt:`写卡成功 · 用户 ${batch.addressSnapshot} · IC ${batch.items.map(card=>card.icCardNo||'待核对').join('、')}`
            })}/>
              <button className="btn" style={{margin:'0 20px 12px'}} onClick={()=>navigate('/records?q='+encodeURIComponent(done.card!.txnNo))}>查看本笔办理记录</button></>}
          <div className={done.card?'issue-receipt':'resultHero'}>
            {!done.card && <div className="ring"><Icon name="check" /></div>}
            <h2>{pendingCard?(done.amountCents===0?'零元发卡办理中':'发卡未办结，暂未计入实收'):done.card && done.amountCents===0 ? '零元发卡已登记' : '收款已登记'}</h2>
            <div className="amt money">{pendingCard && done.amountCents>0?'待确认 ':''}{money(done.amountCents / 100)}</div>
            <p>{businessShop ? `${businessShop.communityName} ${businessShop.buildingNo}` : house ? `${house.communityName} ${house.buildingNo}/${house.roomNo}` : ''} · {done.title}{done.card && done.amountCents===0 ? '' : ' · '+pay}{done.receiptNo !== '—' ? ` · 收据号 ${done.receiptNo}` : ''}</p>
            {readyInvoiceId && checkedInvoice!==readyInvoiceId
              ? <p role="status" className="counter-result-actions">写卡成功，正在查询开票服务…</p>
              : cardReady && <div className="counter-result-actions">
              {done.receiptNo !== '—' ? <button className="btn" onClick={() => navigate(`/fees?receipt=${encodeURIComponent(done.receiptNo)}`)}><Icon name="print" size={18} />打印收据</button> : null}
              {!embeddedRenewalPlate && <button className="btn p" onClick={() => { setDone(null); setCardFree(false); setGiftReason(''); setCardQty(1); setSelectedCollectionDate(''); if (house) loadBills(house); }}><Icon name="receipt" size={18} />继续给本户办理</button>}
              {!embedded && !embeddedRenewalPlate ? <button className="btn" onClick={reset}><Icon name="search" size={18} />换一户</button> : null}
            </div>}
          </div>
          {!done.card && <><hr className="hr" />
          <div style={{ padding: '18px 20px 8px' }}>
            <div className="taskHd"><Icon name="flow" size={16} />后续自动任务（收款已完成，与下列执行相互独立）</div>
          </div>
          <div style={{ paddingBottom: 10 }}>
            {done.tasks.map((t, i) => (
              <div className="taskRow" key={i}>
                <div className={`ti ic ${t.state === 'done' ? 'green' : 'amber'}`}>{t.state === 'running' || t.state === 'queued' ? <div className="spin" /> : <Icon name={t.state === 'done' ? 'check' : 'alert'} />}</div>
                <div className="tt"><b>{t.title}</b><small>{t.note}</small></div>
                <span className={`tag ${t.state === 'done' ? 'ok' : 'warn'}`}>{taskLabels[t.state]}</span>
              </div>
            ))}
          </div>
          <div className="note2" style={{ margin: '0 20px 20px' }}><Icon name="alert" />收款已登记。后续任务异常请核对原单，无需再次收款。</div></>}
        </div>
      </div>
    );
  }

  const initial = house?.owner?.name?.slice(0, 1) || house?.roomNo?.slice(0, 1) || '房';

  return (
    <>
      {activeProof&&!invoiceDialog&&<ReceiptDialog title={activeProof.title} summary={activeProof.summary}
        onProgress={row=>setProof(p=>p?.id===row.id&&p.scope===invoiceScope?{...p,steps:paymentSteps(row)}:p)} steps={[...activeProof.steps,...activeProof.invoice]} onClose={()=>{cancelOffer.current?.();setProof(null)}}>
        {offer?.scope===invoiceScope&&offer.id===activeProof.id&&!activeProof.invoice.length&&<div role="status">
          {offer.state==='checking'?'正在查询开票服务…关闭后可在办理记录中继续开票。':
           offer.state==='enabled'?<button className="btn" onClick={()=>setInvoiceOrder({id:offer.id,scope:invoiceScope})}>继续开票</button>:
           <>{offer.state==='failed'?'未能查询开票服务，收款已登记。':'百旺开票未启用或配置不完整，请联系管理员。'}
             <button className="btn" onClick={()=>{cancelOffer.current?.();cancelOffer.current=offerInvoice(offer.id)}}>重新查询开票服务</button></>}
        </div>}
      </ReceiptDialog>}
      {writeOpen && busy && station
        ? <CardWriteDialog registering station={station.name} address={writeAddress} quantity={cardQty} onClose={()=>setWriteOpen(false)}/>
        : invoiceDialog}
      <div className="ph cashier-heading" style={{ marginBottom: 14, display: embedded || embeddedRenewalPlate ? 'none' : undefined }}>
        <div>
          <div className="h1row"><ToneIcon kind="cashier" /><h1 style={{ fontSize: 22 }}>收银台</h1></div>
          <p><span className="counter-scope"><Icon name="building" />数据范围：{scopeLabel}</span></p>
        </div>
        <div className="act"><button className="btn" onClick={() => navigate('/fees')}><Icon name="receipt" size={18} />今日流水 / 红冲</button></div>
      </div>

      {err ? <ErrorNote>{err} {err.match(/已有(?:泊位费|停车管理费)申请 #(\d+)/)?.[1]&&<a className="btn sm" href={'/records?parkingRequest='+err.match(/已有(?:泊位费|停车管理费)申请 #(\d+)/)?.[1]}>查看原申请</a>}</ErrorNote> : null}
      {treeError ? <ErrorNote>{treeError}</ErrorNote> : null}
      {intakeParam !== null && !(embedded && linkedIntake && deepReady && parkingSubject) ? <section role="region" aria-label={`本次登记 #${intakeParam}`} className="card" style={{ padding: 16, marginBottom: 16 }}>
        <h2 style={{ fontSize: 18, marginBottom: 10 }}>本次登记 #{intakeParam}</h2>
        {!validIntakeId ? <ErrorNote>登记编号必须是正整数</ErrorNote>
          : deep?.query === intakeParam && deep.error ? <ErrorNote>{deep.error}</ErrorNote>
            : !linkedIntake ? <Loading text={treeError ? '地址读取失败，无法定位本次登记' : '正在安全定位本次登记所属住户…'} />
              : <>
                <b>{linkedIntake.plate || '业主尚未填写车牌'}</b> · {linkedIntake.kind === 'family' ? '亲情车（免费）' : '付费新车'} · <span className={`tag ${intakeStatus(linkedIntake)[1]}`}>{intakeStatus(linkedIntake)[0]}</span>
                <p style={{ marginTop: 8 }}>{linkedIntake.transaction ? `已收款 · ${TXN_STATUS[linkedIntake.transaction.externalSyncStatus] || linkedIntake.transaction.externalSyncStatus}，请勿重复收款。` : linkedIntake.familyCarId ? '已转亲情车办理，不再按付费新车收款。' : linkedIntake.status === 'void' ? '本次登记已撤销，不能收费。' : linkedIntake.kind === 'family' ? '本次为免费亲情车，无需收费；按类型在登记详情转类 / 撤销。' : `已定位登记房产 ${linkedIntake.houseLabel}。请在下方选择本次收费标准。`}</p>
                {!linkedIntake.qrValid && linkedIntake.status !== 'void' ? <p className="muted">原二维码已失效；资料与收费状态以本次登记为准，需要填写时在登记详情处理二维码。</p> : null}
              </>}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 12 }}>
          {!embedded && validIntakeId ? <button className="btn" onClick={() => navigate(`/plates?intakeId=${intakeParam}`)}>查看/处理本次登记</button> : null}
          {!embedded ? <button className="btn" onClick={reset}>重新选择住户</button> : null}
        </div>
      </section> : null}

      {intakeParam === null ? <div className="findBar counter-find">
        <span className="counter-find-label"><Icon name="search" size={19}/>查找住户</span>
        <UniSearch
          key={embeddedRenewalPlate ?? renewalSearch ?? ''}
          communities={communities}
          initialSearch={embeddedRenewalPlate ?? renewalSearch ?? undefined}
          autoSelectInitialPlate={!!(embeddedRenewalPlate || renewalSearch)}
          onPick={onUniPick}
          onShopPick={embeddedRenewalPlate ? undefined : shop => {
            applyHouse(null, null);
            setPicked(null); setPickedShop(shop); setErr(''); setTab('pk');
          }}
          onShopClear={() => { if (pickedShop) applyHouse(null, null); }}
          search={searchByQ as (kw: string) => Promise<UniPick['all']>}
          placeholder="房号 / 商铺 / 姓名 / 手机尾号 / 车牌连续四位及以上，回车查询"
        />
      </div> : null}

      {!parkingSubject || !deepReady ? (
        <section className="card counter-start">
          <div className="counter-start-title"><Icon name={intakeParam===null?'search':'shield'} size={22}/>
            <h2>{intakeParam===null?'请先查找住户或车辆':'正在核对登记信息'}</h2></div>
          <p>{intakeParam===null?'输入房号、商铺、姓名、手机尾号或车牌，选择匹配结果后办理。':'登记及授权住户确认前不展示收费选择'}</p>
          {intakeParam===null&&<ul aria-label="可办理项目">
            {(['wy','bw','garage','pk','ac'] as const).map(kind=><li key={kind}><CounterGlyph kind={kind}/>
              {kind==='pk'?'停车缴费':kind==='ac'?'门禁卡':billLabels[kind]}</li>)}
          </ul>}
        </section>
      ) : (
        <div role={embedded ? "region" : undefined} aria-label={embedded ? `本次登记 #${intakeParam}` : undefined} className={embedded ? "registration-workspace" : "cash2"} style={{ marginTop: embedded ? 0 : 18 }}>
          <div className="cashier-mis-bills">
            {plateOnly ? <div className="card ownerHead">
              <div className="ownerMeta">
                <div className="nm">按车牌续费 · {parkPlate}</div>
                <div className="addr">{selectedVehicle?.parkingRooms?.length
                  ? `旧库房号 ${selectedVehicle.parkingRooms.join('、')} · 按现场车牌续费` : '按现场车牌续费'}</div>
              </div>
            </div> : businessShop || (linkedIntake && embedded) ? <RegistrationPermit house={parkingSubject} intakeId={linkedIntake?.id} kind={linkedIntake?.kind} /> : house && <div className="card">
              <div className="ownerHead">
                <div className="ownerAv">{house.owner?.name?initial:<Icon name="home" size={24}/>}</div>
                <div className="ownerMeta">
                  <div className="nm">{house.owner?.name || '未登记业主'}</div>
                  <div className="addr">
                    <span className="counter-address"><Icon name="home" />{house.communityName} {house.buildingNo}/{house.roomNo}</span>
                    <span className="counter-address"><Icon name="phone" />{house.owner?.phone ? 'PMS 业主电话 '+maskPhone(house.owner.phone) : '未登记业主电话'}</span>
                  </div>
                  {vehiclePhone && <div className="addr"><Icon name="phone" />本车联系手机 {maskPhone(vehiclePhone)}</div>}
                </div>
                <button className="btn" style={{ marginLeft: 'auto' }} onClick={() => setRepairOpen(true)}>
                  <Icon name="wrench" size={16} />报修
                </button>
              </div>
            </div>}

            {house && !embedded ? <OwnerBusinessContact key={house.id} houseId={house.id} preferredOwnerId={house.owner?.id} source="cashier" onSaved={owner => { setHouse(h => h && h.id === house.id && h.owner?.id === owner.id ? { ...h, owner: {id:owner.id,name:owner.name,phone:owner.phone} } : h); }} /> : null}
            {house && <div className="projTabs cashier-projects" style={{ marginTop: 18, display: embedded || embeddedRenewalPlate ? 'none' : undefined }}>
              {(Object.keys(billLabels) as BillTab[]).map(key => <button key={key} aria-pressed={tab === key} className={`projTab ${tab === key ? 'on' : ''}`} onClick={() => { setTab(key); if (tab !== key || bills === null) loadBills(house, bills === null ? undefined : selBills,false,bills !== null); }}>
                <CounterGlyph kind={key}/><b>{billLabels[key]}</b>
                <small>{bills === null ? '查询中' : billErr ? '查询失败' : groups[key].length ? `待缴 ${groups[key].length} 笔` : '无待缴'}</small>
              </button>)}
              <button aria-pressed={tab==='pk'} className={`projTab ${tab === 'pk' ? 'on' : ''}`} onClick={() => setTab('pk')}>
                <CounterGlyph kind="pk"/><b>停车缴费</b><small>{parkCarts.length ? `已选 ${parkCarts.length} 辆` : '车牌 · 车位 · 有效期'}</small>
              </button>
              <button aria-pressed={tab==='ac'} className={`projTab ${tab === 'ac' ? 'on' : ''}`} onClick={() => setTab('ac')}>
                <CounterGlyph kind="ac"/><b>门禁卡</b><small>办卡 · 查卡</small>
              </button>
            </div>}

            {isBillTab && house ? (
              <div key={house.id+':'+tab} className="cashier-bill-list" style={{ marginTop: 16 }}>
                {tab==='wy'&&can('fees','edit')&&<PropertyMonthInventory key={house.id} houseId={house.id} onGenerated={ids=>loadBills(house,ids,true)}/>}
                {(tab === 'bw' || tab === 'garage') && <ParkingMonthInventory onGenerated={(ids,plate)=>{setParkingBillPlates(Object.fromEntries(ids.map(id=>[id,plate])));loadBills(house,ids,true)}} key={house.id+'-'+tab} houseId={house.id} feeCode={tab === 'bw' ? '04' : '14'} vehicles={housePlates?.houseId === house.id ? housePlates.plates : []} />}
                <section className="counter-bills" aria-label={billLabel+'待缴账单'}>
                <div className="panelHd counter-bill-heading"><Icon name="receipt" size={20}/><b>未缴{billLabel}</b>{bills === null || billErr ? null : tabBills.length ? <span className="tag dang">待缴 {tabBills.length} 笔 · {money(tabArrears / 100)}</span> : <span className="tag ok"><Icon name="check" />无待缴</span>}
                  <button type="button" className="btn g sm" disabled={bills===null} onClick={()=>{invalidatePaid(house.id);setPaidRevision(v=>v+1);loadBills(house,selBills,false,true)}}>刷新 MIS 账单</button>
                </div>
                {bills&&!billErr&&tabBills.some(b=>!currentOrFuture(b.period,monthNow))&&<p className="muted">历史欠费或账期不明的账单默认不选。补缴请逐笔勾选，全选会包含历史欠费。</p>}
                {bills&&!billErr&&tabBills.length>0&&<div className="counter-selection">
                  <button type="button" onClick={toggleProjectBills} aria-label={selBillRows.length===tabBills.length?'清空本项选择':'全选本项账单'}>
                    <span className={'counter-checkbox '+(selBillRows.length?'active':'')}>{selBillRows.length===tabBills.length?<Icon name="check" size={13}/>:selBillRows.length>0?<i/>:null}</span>
                    {selBillRows.length===tabBills.length?'取消全选':'全选'}</button>
                  <span>已选 <b>{selBillRows.length}</b> / {tabBills.length} 笔</span><strong>{money(selBillTotal/100)}</strong>
                </div>}
                {bills === null ? <div role="status" className="empty"><Icon name="clock" size={19}/> 正在实时查询 MIS 应收…</div>
                  : billErr ? <div role="alert" className="counter-bill-empty"><Icon name="alert" size={24}/><span style={{ color: 'var(--dang)' }}>MIS 查询未完成：{billErr}</span><div className="muted" style={{ marginTop: 6, fontSize: 13 }}><button type="button" className="btn sm" onClick={() => loadBills(house)}>重新查询</button></div></div>
                  : tabBills.length === 0 ? <div className="counter-bill-empty"><Icon name="ok-fill" size={26}/><b>本户暂无待缴{billLabel}</b><span>展开下方「历史缴费记录」可查已缴明细</span></div>
                    : tabBills.map((b) => {
                      const on = selBills.includes(b.id);
                      return (
                        <button key={b.id} aria-pressed={on} className={`billRow cashier-bill ${on ? 'sel' : ''}`} onClick={() => setSelBills((s) => on ? s.filter((x) => x !== b.id) : [...s, b.id])}>
                          <div className="ck"><Icon name="check" /></div>
                          <b className="cashier-fee-name">{tab === 'garage' ? billLabel : b.feeName}</b>
                          <span className="cashier-period">{b.period?.replace(/^(\d{4})(\d{2})$/, '$1年$2月') || '账期未记录'}</span>
                          <span className="cashier-bill-note" aria-label="备注">{tab!=='wy'&&parkingBillPlates[b.id]?parkingBillPlates[b.id]+' · 当前截止 '+(housePlates?.plates.find(v=>v.plateNo===parkingBillPlates[b.id])?.validUntil||'待核对'):b.remark?.trim() ? b.remark : null}</span>
                          <div className="ba money">{money(b.amountCents / 100)}</div>
                        </button>
                      );
                    })}
                </section>
                <PaidHistory key={`${house.id}-${tab}-${paidRevision}`} houseId={house.id} label={billLabel} match={(name, code) => billTab(name, code) === tab} />
              </div>
            ) : null}

            {linkedBlocked && !embedded ? (tab === 'pk' ? <div className="note2" role="status">本次登记不可收费，真实状态见上方。需要转类 / 撤销请进入本次登记详情。</div> : null) : <div ref={parkingForm} style={{ display: tab === 'pk' ? undefined : 'none' }}>
              <ChargeAttempted.Provider value={embedded && chargeAttempted}><ParkingTab onHousePlates={receiveHousePlates} key={`${house?.id ?? (businessShop ? 'shop:' + businessShop.shopBuildingId : parkPlate)}-${intakeParam ?? ''}`} house={parkingSubject} rules={rules as never} onCart={onParkCart} initialPlate={parkPlate} selectedVehicle={selectedVehicle} renewalOnly={!!embeddedRenewalPlate || plateOnly} focusedIntake={linkedIntake} staffRegistration={embedded} onIntakeChange={embedded ? updateLinkedIntake : undefined} collectionDate={collectionDate} /></ChargeAttempted.Provider>
            </div>}

            {tab === 'ac' ? (
              <div className="issue-area">
                <section className="card issue-panel" aria-label="门禁卡办理">
                  <header className="issue-head">
                    <CardMark/><h3>门禁卡新办 / 补办</h3>
                    <div className="issue-total"><span>本次应收</span><strong>{cardRule && (cardFree||cardEst) ? money(cartTotal/100) : '—'}</strong></div>
                  </header>
                  <div className="issue-body">
                    <div className="issue-pricing">
                      <div role="group" aria-label="收费方式">
                        <span className="issue-caption">收费方式</span>
                        <div className="issue-switch">
                          <button type="button" aria-label="标准收费" aria-pressed={!cardFree} disabled={!standardRule||busy} onClick={()=>setCardFree(false)}>
                            标准收费{standardRule&&<small>{money(standardRule.unitPriceCents/100)}/张</small>}
                          </button>
                          <button type="button" aria-pressed={cardFree} disabled={!giftRule||busy} onClick={()=>setCardFree(true)}>零元发卡</button>
                        </div>
                        {(!standardRule||!giftRule)&&<div className="issue-hint">未配置{!standardRule&&!giftRule?'门禁卡':!giftRule?'零元发卡':'标准发卡'}收费标准</div>}
                      </div>
                      <CardQuantity value={cardQty} onChange={n=>{setCardEst(null);setCardQty(n)}} disabled={busy}/>
                    </div>
                    <div className={'issue-devices'+(cardFree?' with-note':'')}>
                      <ReaderPicker communityId={house?.communityId} selected={station} onSelect={setStation} disabled={busy}/>
                      {cardFree && <label className="issue-note"><span className="issue-caption">发卡备注<small>选填</small></span>
                        <input className="in" placeholder="可填写零元发卡原因" maxLength={500} disabled={busy} value={giftReason} onChange={e=>setGiftReason(e.target.value)}/></label>}
                    </div>
                  </div>
                  <footer className="issue-tip"><Icon name="flow" size={17}/><span>{cardFree&&<b>不收款、不开票、不打印。</b>}写卡回读成功后登记捷顺，二期按楼栋下发门禁权限。</span></footer>
                </section>
                {historyHouse ? <HouseholdCardHistory house={historyHouse} /> : <p role="status">缺少小区信息，无法查询捷顺卡清单</p>}
              </div>
            ) : null}
          </div>

          {embedded && linkedBlocked ? null : embedded && !parkCarts.length ? <div className="card cart2" style={{padding:16}}>
            <button type="button" className="btn p" onClick={showChargeErrors}>收费并办理</button>
            <small className="muted">{chargeAttempted ? '请补齐标红项；资料确认并试算完成后可收款' : '请核对本次登记'}</small>
          </div> : isBillTab && house?<MisCollectionPanel key={`${house.id}-${tab}`} houseId={house.id} label={billLabel} bills={selBillRows} loading={bills===null||!!billErr}
            onInvoice={id=>{cancelOffer.current?.();setInvoiceOrder({id,scope:invoiceScope})}}
            onSaved={posting=>{
            setSelBills([]);
            if(!posting)loadBills(house);
            else if(posting.status==='paid'){
              setProof({id:posting.id,scope:invoiceScope,title:billLabel+'收款成功',summary:money(posting.amountCents/100)+' · '+posting.txnNo,
                steps:paymentSteps(posting),invoice:[]});
              cancelOffer.current?.();
              if(posting.amountCents>0)cancelOffer.current=offerInvoice(posting.id);
            }
          }} onProgress={row=>setProof(p=>p?.id===row.id&&p.scope===invoiceScope?{...p,steps:paymentSteps(row)}:p)} onSynced={()=>{
            invalidatePaid(house.id);
            setPaidRevision(v=>v+1);
            setSelBills([]);
            loadBills(house,[]);
          }}/>:<div className="cart2 cashier-stack"><div className="card cart2">
            <div className="cartHd"><Icon name="receipt" /><b>本次办理</b><span className="cnt">{isBillTab ? billLabel : tab === 'pk' ? '停车缴费' : '门禁卡'}</span></div>
            <div className="cartBody">
              {isBillTab ? (
                selBillRows.length ? selBillRows.map((b) => (
                  <div className="cartItem" key={b.id}><FeeIcon name={b.feeName} size={34} /><div className="cx"><b>{b.feeName}</b><small>{b.period || billLabel}</small></div><div className="cv money">{money(b.amountCents / 100)}</div></div>
                )) : <div className="cartEmpty"><Icon name="receipt" /><div>勾选左侧要收的账单</div></div>
              ) : tab === 'pk' ? (
                parkCarts.length ? (<>
                  {parkCarts.map((pc) => (
                    <div className="cartItem parkingCartItem" key={pc.plate}>
                      <div className="xi ic green"><Icon name="car" size={18} /></div>
                      <div className="cx">
                        <b>{pc.plate} · {pc.custom ? '自定日期' : `${pc.months} 个月`}{pc.custom ? <span className="tag warn" style={{ marginLeft: 6, height: 20 }}>需经理审核</span> : null}</b>
                        <small className="parkingCartSummary"><span>{pc.systemsLabel}</span><span>{pc.estimate.startDate} → {pc.estimate.endDate}</span></small>
                      </div>
                      <div className="cv money">{money(pc.estimate.amountCents / 100)}</div>
                      {pc.estimate.recordedPaymentsToday === null ? (
                        <div className="parking-payment-note" role="status">暂时无法核对{pc.collectionDate ? '所选收费日' : '当天'}的收款记录</div>
                      ) : !!pc.estimate.recordedPaymentsToday?.length && (
                        <div className="parking-payment-note" role="status">
                          <strong>{pc.collectionDate || '当天'}已登记 {pc.estimate.recordedPaymentsToday.length} 笔停车收款，请核对后确认。</strong>
                          <ul>
                            {pc.estimate.recordedPaymentsToday.map(payment => (
                              <li key={payment.txnNo}>
                                {payment.paidAt} · {money(payment.amountCents / 100)}
                                <span>{payment.startDate && payment.endDate ? `${payment.startDate} 至 ${payment.endDate}` : '费用时段未记录'} · {payment.txnNo}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  ))}
                  {!parkReady ? <div className="muted" style={{ fontSize: 13, padding: '4px 2px' }}>还有勾选的车没算出金额（缺收费标准、没勾系统，或自定日期没填金额/原因），处理后才能收款</div> : null}
                </>) : <div className="cartEmpty"><Icon name="car" /><div>选择车辆和续期月份后核对金额</div></div>
              ) : (
                (cardFree || cardEst) ? (
                  <div className={`cartItem ${cardFree ? 'free' : ''}`}><div className="xi ic amber"><Icon name="key" size={18} /></div><div className="cx"><b>{cardFree ? '零元发卡' : '门禁卡'} × {cardQty}</b><small>{cardFree ? '不收款，不开票，不打印' : '新办 / 补办'}</small></div><div className="cv money">{money(cardFree ? 0 : (cardEst?.amountCents ?? 0) / 100)}</div></div>
                ) : <div className="cartEmpty"><Icon name="key" /><div>选择新办 / 补办数量</div></div>
              )}
            </div>
            <div className="cartFoot">
              <div className="cartTot"><span className="k">本次应收（{isBillTab ? billLabel : tab === 'pk' ? '停车' : '门禁卡'}）</span><span className="v money">{money(cartTotal / 100)}</span></div>
              {tab === 'pk' ? (
                <div className="payPick" style={{ display: 'grid', gap: 6, marginBottom: 10 }}>
                  <label htmlFor={collectionDateInputId}>收费日期</label>
                  <DateInput id={collectionDateInputId} aria-label="收费日期" value={collectionDate} max={today} required disabled={busy}
                    onChange={event => setSelectedCollectionDate(event.target.value)} />
                </div>
              ) : null}
              {!zeroCard && <div className="payPick">
                <PayMethods value={pay} onChange={v=>{hmChoice.keepManual();setPay(v)}} options={PAYMENTS.map((p) => ({ value: p.k, label: p.k }))} />
              </div>}
              {cashPayment && cartTotal > 0 ? (
                <ReceivedAmount key={JSON.stringify([house?.id,tab,pay,cartTotal,collectionDate])} due={cartTotal} onEdit={hmChoice.keepManual} onValid={setConfirmed}/>
              ) : null}
              <button className="btn p lg" style={{ width: '100%', minHeight:64, fontSize:23, justifyContent: 'center' }} disabled={busy || !canCharge || !paymentReady} onClick={() => void charge()}>
                <Icon name="check" size={20} />{busy ? '处理中…' : zeroCard ? `确认发卡 · 0 元 × ${cardQty} 张` : isBillTab ? `应收 ${money(cartTotal / 100)} · 请在物业系统收款` : `${cashPayment ? '确认实收' : '确认收款'} · ${money(cartTotal / 100)}`}
              </button>
              <div className="muted" style={{ fontSize: 12.5, textAlign: 'center', marginTop: 10 }}>{zeroCard ? '确认后打开写卡窗口，按提示放卡' : tab==='ac'?'收款后打开写卡窗口，写卡成功后可开票':'收款后自动办理停车续期，可在办理记录中核对'}</div>
            </div>
          </div>{hmpay}</div>}
        </div>
      )}

      <NewOrderSheet
        open={repairOpen}
        onClose={() => setRepairOpen(false)}
        initialHouse={house ? {
          draftHouseId: house.id,
          communityId: house.communityId,
          addressText: `${house.communityName} ${house.lane ? `${house.lane}弄` : ''}${house.buildingNo}号${house.roomNo}室`,
          contactName: house.owner?.name,
          contactPhone: house.owner?.phone,
        } satisfies RepairPrefill : null}
        onCreated={() => { setRepairOpen(false); toast('报修已登记，可在工单调度查看'); }}
      />
    </>
  );
}
