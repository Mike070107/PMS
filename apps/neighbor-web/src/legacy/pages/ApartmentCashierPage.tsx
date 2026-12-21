import PlateNumberField from '@/components/PlateNumberField';
import { formatBeijingDateTime } from '@pms/shared-types';
import HouseAddressPicker from '@/components/HouseAddressPicker';
import type { AddressCommunity } from '@pms/shared-types';
import { PaymentMethodIcon as LegacyPaymentIcon } from '../components/PaymentMethodIcon';
import {
  ApartmentOutlined,
  CarOutlined,
  CreditCardOutlined,
  DeleteOutlined,
  DownOutlined,
  EyeOutlined,
  HistoryOutlined,
  HomeOutlined,
  MobileOutlined,
  PhoneOutlined,
  PrinterOutlined,
  ReloadOutlined,
  RightOutlined,
  RollbackOutlined,
  ThunderboltOutlined,
  UserOutlined,
  WalletOutlined,
} from '@ant-design/icons';
import { App, AutoComplete, Button, Checkbox, DatePicker, Empty, Input, InputNumber, Modal, Pagination, Spin, Switch, Tag } from 'antd';
import {
  APARTMENT_FEE_TYPES,
  FEE_PAYMENT_METHOD_LABELS,
  cashierQuantityFromAmount,
  formatFeeMoney,
  placeLabel,
} from '@pms/shared-types';
import dayjs from 'dayjs';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAuth, usePagePerm } from '../lib/auth';
import { sortedHouses } from '@pms/shared-types';
import { request } from '../lib/api';
import RemoteReceiptPrint from './RemoteReceiptPrint';
import { printApartmentReceipt } from './printApartmentReceipt';
import './ApartmentCashierPage.css';

type Owner = { id: number; name: string | null; phone: string | null };
type Community = { id: number; name: string };
type Building = { id: number; communityId: number; communityName?: string; buildingNo: string; lane?: string | null };
type House = {
  id: number; communityId: number; communityName: string; buildingId: number; buildingNo: string;
  roomNo: string; fullAddress: string | null; owner: Owner | null; owners: Owner[];
};
type FeeItem = {
  refund: boolean;
  feeCode: string; feeName: string; unit: string; quantity: number; unitPriceCents: number;
  amountCents: number; serviceFrom?: string; serviceTo?: string; vehiclePlate?: string;
};
type ReceiptItem = {
  feeCode: string; feeName: string; quantity: number | null; unit: string | null;
  unitPriceCents: number | null; amountCents: number; serviceFrom?:string|null; serviceTo?:string|null; vehiclePlate?:string|null;
};
type ReceiptLinks = { originalReceiptNo?: string | null; reversalReceiptNo?: string | null };
type HistoryRow = ReceiptLinks & {
  receiptNo: string; paidAt: string; paymentMethod: string; cashier: string | null;
  remark: string | null; amountCents: number; status: string; items: Array<{ feeName: string }>;
};
type TodayRow = ReceiptLinks & {
  receiptNo: string; buildingNo: string; roomNo: string; ownerName: string | null;
  paidAt: string; paymentMethod: string; cashier: string | null;
  remark: string | null; amountCents: number; status: string; items: Array<{ feeName: string }>;
};
type ReceiptPaperData = ReceiptLinks & {
  receiptNo: string | null; communityName: string | null; place: string;
  ownerName: string | null; paidAt: string | null; paymentMethod: string | null;
  remark: string | null; amountCents: number; refunded: boolean;
  items: Array<{ feeCode: string; feeName: string; quantity: number | null; unit: string | null; amountCents: number; serviceFrom?:string|null; serviceTo?:string|null; vehiclePlate?:string|null }>;
};

/** 图标是各端自己的事；code / 名称 / 单位一律取 shared-types 的 APARTMENT_FEE_TYPES */
const FEE_ICONS: Record<string, { icon: JSX.Element; tone: string }> = {
  electricity: { icon: <ThunderboltOutlined />, tone: 'electricity' },
  cold_water: { icon: <WaterDropIcon />, tone: 'cold-water' },
  hot_water: { icon: <WaterDropIcon />, tone: 'hot-water' },
  network: { icon: <MobileOutlined />, tone: 'network' },
  parking: { icon: <CarOutlined />, tone: 'parking' },
  rent: { icon: <HomeOutlined />, tone: 'rent' },
  management: { icon: <ApartmentOutlined />, tone: 'management' },
  deposit: { icon: <CreditCardOutlined />, tone: 'deposit' },
};

const FEE_TYPES = APARTMENT_FEE_TYPES.map((item) => ({
  ...item,
  icon: FEE_ICONS[item.code]?.icon ?? <WalletOutlined />,
  tone: FEE_ICONS[item.code]?.tone ?? 'management',
}));

const PAYMENT_METHODS = [
  { value: 'wechat', label: '微信', type: 'wechat' as const },
  { value: 'alipay', label: '支付宝', type: 'alipay' as const },
  { value: 'cash', label: '现金', type: 'cash' as const },
];

export default function ApartmentCashierPage({ preview = false, permissionKey = 'apartment-cashier' }: { preview?: boolean; permissionKey?: string }) {
  const { message } = App.useApp();
  const permission = usePagePerm(permissionKey);
  const canEdit = preview || permission.canEdit;
  // 收费员多半只管自己那家店，默认就选他被授权的小区，省掉每次开工第一步
  const { access } = useAuth();
  // 用字符串做依赖：access 对象每次刷新都是新引用，直接依赖数组会把小区反复重拉
  const myCommunityKey = (access?.communityIds ?? []).join(',');
  const [communities, setCommunities] = useState<Community[]>([]);
  const [buildings, setBuildings] = useState<Building[]>([]);
  const [houses, setHouses] = useState<House[]>([]);
  const [communityId, setCommunityId] = useState<number>();
  const [buildingId, setBuildingId] = useState<number>();
  const [houseId, setHouseId] = useState<number>();
  const [ownerName, setOwnerName] = useState('');
  const [ownerPhone, setOwnerPhone] = useState('');
  const [savingContact, setSavingContact] = useState(false);
  const contactSaving = useRef(false);
  const savedContact = useRef({ name: '', phone: '' });
  const initializedHouseId = useRef<number>();
  const [contactError, setContactError] = useState<{ field: 'name' | 'phone'; message: string }>();
  const [items, setItems] = useState<FeeItem[]>([]);
  const [refundMode, setRefundMode] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<string>();
  const [methodOptions, setMethodOptions] = useState<string[]>([]);
  useEffect(() => {
    if (preview) return;
    request<string[]>({ url: '/fees/cashier/payment-methods' }).then(setMethodOptions)
      .catch((error) => message.error(error?.message || '收款方式加载失败'));
  }, [preview]);
  const [remark, setRemark] = useState('');
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyPage, setHistoryPage] = useState(1);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [loadingBuildings, setLoadingBuildings] = useState(false);
  const [loadingHouses, setLoadingHouses] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [receiptNo, setReceiptNo] = useState<string>();
  const [receiptPaidAt, setReceiptPaidAt] = useState<string>();
  const [backfillMode, setBackfillMode] = useState(false);
  const [backfillAt, setBackfillAt] = useState(() => dayjs().second(0).millisecond(0));
  const [backfillRows, setBackfillRows] = useState<TodayRow[]>([]);
  const [historyVersion, setHistoryVersion] = useState(0);
  const [rates, setRates] = useState<Record<string, number>>({});
  const [rateQuote, setRateQuote] = useState<string|null|undefined>();
  const [todayRows, setTodayRows] = useState<TodayRow[]>([]);
  const [todayTotal, setTodayTotal] = useState(0);
  const [todayCents, setTodayCents] = useState(0);
  const [todayPage, setTodayPage] = useState(1);
  const [loadingToday, setLoadingToday] = useState(false);
  const [openingReceipt, setOpeningReceipt] = useState<string>();
  const [receiptDetail, setReceiptDetail] = useState<(ReceiptPaperData & { items: ReceiptItem[] }) | null>(null);
  const [refundTarget, setRefundTarget] = useState<{ receiptNo: string; amountCents: number }>();
  const [refundReason, setRefundReason] = useState('');
  const [refunding, setRefunding] = useState(false);

  const house = houses.find((item) => item.id === houseId);
  const total = items.reduce((sum, item) => sum + item.amountCents, 0);

  // 公寓选址只有三级：小区 → 楼栋 → 房号。公寓没有弄号，地址保持简洁，不在这里追问弄。
  useEffect(() => {
    if (preview) {
      setCommunities([{ id: 20, name: '馨香臣寓吴泾店' }, { id: 21, name: '馨香臣寓颛桥店' }]);
      setCommunityId(20);
      return;
    }
    request<Community[]>({ url: '/communities' })
      .then((rows) => {
        setCommunities(rows);
        // 他的数据范围里只有一个小区时，那就是「他自己的小区」，直接选上。
        // 范围是多个（或 scopeAll，communityIds 为空）时不替他猜，让他自己点。
        const scoped = myCommunityKey ? myCommunityKey.split(',').map(Number) : [];
        const mine = scoped.length ? rows.filter((item) => scoped.includes(item.id)) : rows;
        if (mine.length === 1) setCommunityId(mine[0].id);
      })
      .catch((error) => message.error(error?.message || '小区加载失败'));
  }, [message, myCommunityKey, preview]);

  useEffect(() => {
    setBuildings([]);
    setBuildingId(undefined);
    setLoadingBuildings(false);
    if (!communityId) return;
    if (preview) {
      setBuildings([{ id: 34, communityId, communityName: '馨香臣寓吴泾店', buildingNo: 'A栋34号' }, { id: 35, communityId, communityName: '馨香臣寓吴泾店', buildingNo: 'B栋35号' }, { id: 39, communityId, communityName: '馨香臣寓吴泾店', buildingNo: 'C栋39号' }]);
      setBuildingId(34);
      return;
    }
    let active = true;
    setLoadingBuildings(true);
    request<Building[]>({ url: '/buildings', query: { communityId } })
      .then((rows) => {
        if (!active) return;
        setBuildings(rows);
        if (rows.length === 1) setBuildingId(rows[0].id);
      })
      .catch((error) => { if (active) message.error(error?.message || '楼栋加载失败'); })
      .finally(() => { if (active) setLoadingBuildings(false); });
    return () => { active = false; };
  }, [communityId, message, preview]);

  useEffect(() => {
    setHouses([]);
    setHouseId(undefined);
    setLoadingHouses(false);
    if (!buildingId) return;
    if (preview) {
      setHouses([{ id: 101, communityId: 20, communityName: '馨香臣寓吴泾店', buildingId, buildingNo: buildings.find((item) => item.id === buildingId)?.buildingNo || 'A栋34号', roomNo: '101', fullAddress: '龙吴路4787弄34号101室', owner: { id: 1, name: '示例住户', phone: '138****8000' }, owners: [] }, { id: 102, communityId: 20, communityName: '馨香臣寓吴泾店', buildingId, buildingNo: buildings.find((item) => item.id === buildingId)?.buildingNo || 'A栋34号', roomNo: '102', fullAddress: '龙吴路4787弄34号102室', owner: null, owners: [] }]);
      setHouseId(101);
      return;
    }
    let active = true;
    setLoadingHouses(true);
    request<House[]>({ url: '/houses', query: { buildingId } })
      .then((list) => { if (active) setHouses(sortedHouses(list)); })
      .catch((error) => { if (active) message.error(error?.message || '房号加载失败'); })
      .finally(() => { if (active) setLoadingHouses(false); });
    return () => { active = false; };
  }, [buildingId, buildings, message, preview]);

  useEffect(() => {
    const selected = houses.find((item) => item.id === houseId);
    if (houseId && !selected) return;
    // 保存姓名/手机号会更新 houses，但同一房间的收费草稿不能因此被重置。
    if (initializedHouseId.current === houseId) return;
    initializedHouseId.current = houseId;
    setOwnerName(selected?.owner?.name || '');
    setOwnerPhone(selected?.owner?.phone || '');
    savedContact.current = { name: selected?.owner?.name || '', phone: selected?.owner?.phone || '' };
    setContactError(undefined);
    setItems([]);
    setRefundMode(false);
    setPaymentMethod(undefined);
    setHistoryPage(1);
  }, [houseId, houses]);

  useEffect(() => {
    let cancelled=false;
    setRateQuote(undefined);
    if (!houseId) { setRates({}); return; }
    if (preview) {
      setRates({ electricity: 80, cold_water: 500, hot_water: 800, network: 5000, parking: 30000, rent: 150000, management: 5000, deposit: 3000 });
      return;
    }
    setRates({});
    request<{ rateQuote?:string|null; standards: Array<{ feeCode: string; amountCents: number; status: string }> }>({ url: `/fees/houses/${houseId}` })
      .then((data) => {if(!cancelled){setRateQuote(data.rateQuote);setRates(Object.fromEntries(data.standards.filter((item) => item.status === 'active').map((item) => [item.feeCode, item.amountCents])));}})
      .catch(() => {if(!cancelled)setRates({});});
    return ()=>{cancelled=true;};
  }, [houseId, preview]);

  useEffect(() => {
    if (!houseId) {
      setHistory([]);
      setHistoryTotal(0);
      return;
    }
    if (preview) {
      setHistory([{ receiptNo: 'PZXXCYWJD2610100001', paidAt: '2026-10-10T09:20:00+08:00', paymentMethod: 'wechat', cashier: '收费员', remark: '10月房租', amountCents: 150000, status: 'paid', items: [{ feeName: '房租' }] }]);
      setHistoryTotal(1);
      return;
    }
    setLoadingHistory(true);
    request<{ rows: HistoryRow[]; total: number }>({
      url: `/fees/cashier/houses/${houseId}/history`, query: { page: historyPage },
    })
      .then((data) => { setHistory(data.rows); setHistoryTotal(data.total); })
      .catch((error) => message.error(error?.message || '历史收费记录加载失败'))
      .finally(() => setLoadingHistory(false));
  }, [historyPage, historyVersion, houseId, message, preview]);

  useEffect(() => {
    if (preview) {
      setTodayRows([
        { receiptNo: 'PZXXCYWJD2610100002', buildingNo: 'A栋34号', roomNo: '101', ownerName: '示例住户', paidAt: '2026-10-10T10:05:00+08:00', paymentMethod: 'cash', cashier: '收费员', remark: '10月房租', amountCents: 150000, status: 'paid', items: [{ feeName: '房租' }] },
        { receiptNo: 'PZXXCYWJD2610100001', buildingNo: 'B栋35号', roomNo: '207', ownerName: '张三', paidAt: '2026-10-10T09:20:00+08:00', paymentMethod: 'wechat', cashier: '收费员', remark: null, amountCents: 8600, status: 'refunded', items: [{ feeName: '电费' }, { feeName: '冷水费' }] },
      ]);
      setTodayTotal(2);
      setTodayCents(158600);
      return;
    }
    setLoadingToday(true);
    request<{ rows: TodayRow[]; total: number; totalCents: number }>({
      url: '/fees/cashier/today', query: { page: todayPage },
    })
      .then((data) => { setTodayRows(data.rows); setTodayTotal(data.total); setTodayCents(data.totalCents); })
      .catch((error) => message.error(error?.message || '今日收费流水加载失败'))
      .finally(() => setLoadingToday(false));
  }, [historyVersion, message, preview, todayPage]);

  const reload = () => { setHistoryVersion((value) => value + 1); };

  const saveContact = async (field: 'name' | 'phone') => {
    if (!house || !canEdit || contactSaving.current) return;
    const value = (field === 'name' ? ownerName : ownerPhone).trim();
    if (value === savedContact.current[field]) return;
    contactSaving.current = true;
    setSavingContact(true);
    setContactError(undefined);
    try {
      const result = preview
        ? { owner: { id: house.owner?.id ?? 1, name: field === 'name' ? value : savedContact.current.name, phone: field === 'phone' ? value : savedContact.current.phone } }
        : await request<{ owner: Owner | null }>({
          method: 'PATCH', url: `/fees/cashier/houses/${house.id}/contact`,
          data: { ownerId: house.owner?.id, [field === 'name' ? 'ownerName' : 'ownerPhone']: value },
        });
      savedContact.current[field] = value;
      if (field === 'name') setOwnerName(value); else setOwnerPhone(value);
      setHouses((current) => current.map((row) => row.id === house.id ? { ...row, owner: result.owner } : row));
      message.success(preview ? '用户信息已保存（预览模式）' : '用户信息已保存');
    } catch (error: any) {
      const text = error?.message || '用户信息保存失败，已保留输入，请重试';
      setContactError({ field, message: text });
      message.error(text);
    } finally {
      contactSaving.current = false;
      setSavingContact(false);
    }
  };

  /** 补打：先记一条补打日志再出票面，小票是凭证，重复打印必须查得到。 */
  const reprintInFlight = useRef(false);
  const reprint = async (no: string) => {
    if (reprintInFlight.current) return;
    if (preview) {
      const row = todayRows.find((item) => item.receiptNo === no);
      setReceiptDetail({
        receiptNo: no, communityName: '馨香臣寓吴泾店', place: placeLabel(row?.buildingNo || 'A栋34号', row?.roomNo || '101'),
        ownerName: row?.ownerName || '示例住户', paidAt: row?.paidAt || null, paymentMethod: row?.paymentMethod || 'cash',
        remark: null, amountCents: row?.amountCents ?? 150000, refunded: row?.status === 'refunded',
        items: [{ feeCode: 'rent', feeName: '房租', quantity: 1, unit: '月', unitPriceCents: 150000, amountCents: row?.amountCents ?? 150000 }],
      });
      setReceiptOpen(true);
      return;
    }
    reprintInFlight.current = true;
    setOpeningReceipt(no);
    try {
      await request({ method: 'POST', url: `/fees/cashier/receipts/${encodeURIComponent(no)}/reprint` });
      const detail = await request<any>({ url: `/fees/cashier/receipts/${encodeURIComponent(no)}` });
      setReceiptDetail({
        receiptNo: detail.receiptNo,
        originalReceiptNo: detail.originalReceiptNo,
        reversalReceiptNo: detail.reversalReceiptNo,
        communityName: detail.communityName,
        place: placeLabel(detail.buildingNo, detail.roomNo),
        ownerName: detail.ownerName,
        paidAt: detail.paidAt,
        paymentMethod: detail.paymentMethod,
        remark: detail.remark,
        amountCents: detail.amountCents,
        refunded: detail.status === 'refunded' && detail.amountCents > 0,
        items: detail.items,
      });
      setReceiptOpen(true);
    } catch (error: any) {
      message.error(error?.message || '小票取数失败');
    } finally {
      reprintInFlight.current = false;
      setOpeningReceipt(undefined);
    }
  };

  const submitRefund = async () => {
    if (!refundTarget) return;
    if (preview) {
      setTodayRows((rows) => rows.map((row) => (row.receiptNo === refundTarget.receiptNo ? { ...row, status: 'refunded' } : row)));
      setRefundTarget(undefined);
      setRefundReason('');
      message.success(`已红冲 ${refundTarget.receiptNo}（预览模式）`);
      return;
    }
    setRefunding(true);
    try {
      const result = await request<{ receiptNo: string }>({
        method: 'POST',
        url: `/fees/cashier/receipts/${encodeURIComponent(refundTarget.receiptNo)}/refund`,
        data: { reason: refundReason || undefined },
      });
      message.success(`已红冲 ${refundTarget.receiptNo}，红冲收据号 ${result.receiptNo}`);
      setRefundTarget(undefined);
      setRefundReason('');
      reload();
    } catch (error: any) {
      message.error(error?.message || '红冲失败');
    } finally {
      setRefunding(false);
    }
  };

  const addFee = (code: string) => {
    if (items.some((item) => item.feeCode === code)) return;
    const definition = FEE_TYPES.find((item) => item.code === code)!;
    const unitPriceCents = rates[code] || 0;
    setItems((current) => [...current, {
      feeCode: definition.code,
      feeName: definition.name,
      unit: definition.unit,
      quantity: 1,
      refund: refundMode,
      unitPriceCents,
      amountCents: refundMode ? -Math.abs(unitPriceCents) : unitPriceCents,
    }]);
  };

  const updateItem = (code: string, patch: Partial<FeeItem>) => {
    setItems((current) => current.map((item) => {
      if (item.feeCode !== code) return item;
      const next = { ...item, ...patch };
      if ('quantity' in patch || 'unitPriceCents' in patch) {
        next.amountCents = Math.round(next.quantity * next.unitPriceCents);
      }
      if ('amountCents' in patch) {
        const quantity = cashierQuantityFromAmount(next.amountCents, next.unitPriceCents);
        if (quantity !== null) next.quantity = quantity;
        // 不按舍入后的用量再算金额，避免200元被改成199.99/200.01元。
        next.amountCents = patch.amountCents ?? item.amountCents;
      }
      next.amountCents = (item.refund ? -1 : 1) * Math.abs(next.amountCents);
      return next;
    }));
  };

  const reset = () => {
    setRefundMode(false);
    setItems([]); setPaymentMethod(undefined); setRemark(''); setReceiptNo(undefined); setReceiptPaidAt(undefined);
  };

  const submit = async () => {
    if (!house || !paymentMethod || !items.length || contactSaving.current || contactError) return;
    if(!preview && rateQuote===undefined) {message.error('收费标准尚未读到，请重新选择房号核对单价后提交');return;}
    if (items.some((item) => item.amountCents === 0)) {
      message.error('请填写每个收费项目的数量、单价或实收金额');
      return;
    }
    setSubmitting(true);
    try {
      const result = await request<{ receiptNo: string; paidAt: string }>({
        method: 'POST', url: '/fees/cashier/charges', data: {
          houseId: house.id,
          rateQuote,
          ownerId: house.owner?.id,
          ownerName,
          ownerPhone,
          paymentMethod,
          ...(backfillMode ? { paidAt: backfillAt.toISOString() } : {}),
          remark,
          items: items.map((item) => ({
            feeCode: item.feeCode,
            quantity: item.quantity,
            unit: item.unit,
            unitPriceCents: item.unitPriceCents,
            amountCents: item.amountCents,
            serviceFrom: item.serviceFrom,
            serviceTo: item.serviceTo,
            vehiclePlate: item.vehiclePlate,
          })),
        },
      });
      setReceiptNo(result.receiptNo);
      setReceiptPaidAt(result.paidAt);
      setReceiptOpen(true);
      setHistoryPage(1);
      setHistoryVersion((value) => value + 1);
      message.success(`收费成功，凭证号 ${result.receiptNo}`);
      if (backfillMode) request<{ rows: TodayRow[] }>({ url: '/fees/cashier/today', query: { backfill: true, pageSize: 100 } }).then((data) => setBackfillRows(data.rows)).catch(() => undefined);
    } catch (error: any) {
      message.error(error?.message || '收费提交失败，已保留当前输入');
    } finally {
      setSubmitting(false);
    }
  };

  const receiptStage = useRef<HTMLDivElement>(null);
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    if (!receiptOpen) return;
    const printShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'p') {
        event.preventDefault();
        if (!event.repeat) receiptStage.current?.closest('.ant-modal')?.querySelector<HTMLButtonElement>('[data-print-ticket]')?.click();
      }
    };
    window.addEventListener('keydown', printShortcut);
    return () => window.removeEventListener('keydown', printShortcut);
  }, [receiptOpen]);
  const closeReceipt = () => { setReceiptOpen(false); setReceiptDetail(null); };

  /** 票面只有一个来源：补打时用后端取回的收据，否则用当前表单。 */
  const receiptPaper: ReceiptPaperData | null = receiptDetail ?? (house ? {
    receiptNo: receiptNo || null,
    communityName: house.communityName,
    place: placeLabel(house.buildingNo, house.roomNo),
    ownerName: ownerName || null,
    paidAt: receiptNo ? receiptPaidAt || new Date().toISOString() : null,
    paymentMethod: paymentMethod || null,
    remark: remark || null,
    amountCents: total,
    refunded: false,
    items: items.map((item) => ({
      feeCode: item.feeCode, feeName: item.feeName, quantity: item.quantity, unit: item.unit, amountCents: item.amountCents, serviceFrom:item.serviceFrom,serviceTo:item.serviceTo,vehiclePlate:item.vehiclePlate,
    })),
  } : null);

  const printCurrent = async () => {
    if (printing || !receiptPaper) return;
    setPrinting(true);
    try {
      await printApartmentReceipt(receiptStage.current?.querySelector('article.cashier-receipt') ?? null,
        receiptPaper.receiptNo, receiptPaper.items.length);
    } catch (error) {
      message.error(error instanceof Error ? error.message : '打印失败，请核对小票。');
    } finally { setPrinting(false); }
  };

  const addressCommunities = useMemo<AddressCommunity[]>(() => communities.map((community) => ({
    ...community, parentId: null, isGroup: false, mainLane: null,
    buildings: community.id !== communityId ? [] : buildings.filter((building) => building.communityId === community.id).map((building) => ({
      id: building.id, buildingNo: building.buildingNo, lane: building.lane ?? null, roadName: null,
      houses: building.id !== buildingId ? [] : houses.filter((room) => room.communityId === community.id && room.buildingId === building.id).map((room) => ({
        id: room.id, roomNo: room.roomNo, propertyType: '', shopName: null,
        ownerName: room.owner?.name, ownerPhone: room.owner?.phone,
      })),
    })),
  })), [communities, communityId, buildings, buildingId, houses]);

  // changeOnSelect reports partial paths: load only the selected store/building.
  // Never treat the shared picker's “不肯说” as a chargeable room.
  const changeAddress = (path: Array<number | string>) => {
    if (contactSaving.current) return;
    const nextCommunity = communities.find((row) => row.id === path[0])?.id;
    const nextBuilding = nextCommunity === communityId
      ? buildings.find((row) => row.communityId === nextCommunity && row.id === path[1])?.id : undefined;
    const nextHouse = nextBuilding === buildingId && nextCommunity === communityId
      ? houses.find((row) => row.communityId === nextCommunity && row.buildingId === nextBuilding && row.id === path[2])?.id : undefined;
    if (nextCommunity !== communityId) { setBuildings([]); setBuildingId(undefined); setHouses([]); setHouseId(undefined); }
    else if (nextBuilding !== buildingId) { setHouses([]); setHouseId(undefined); }
    setCommunityId(nextCommunity);
    setBuildingId(nextBuilding);
    setHouseId(nextHouse);
    if (path.length > 2 && !nextHouse) message.info('请选择具体房间后收费');
  };

  return (
    <div className="apartment-cashier">
      <div className="apartment-cashier__grid">
        <div className="apartment-cashier__main">
          <section className="cashier-card">
            <header className="cashier-card__heading cashier-room-heading"><span>1</span><h2>选择收费房间</h2><div className="cashier-backfill-controls"><Checkbox checked={backfillMode} onChange={(event) => { setBackfillMode(event.target.checked); if (event.target.checked) { setBackfillAt(dayjs().second(0).millisecond(0)); request<{ rows: TodayRow[] }>({ url: '/fees/cashier/today', query: { backfill: true, pageSize: 100 } }).then((data) => setBackfillRows(data.rows)).catch((error) => message.error(error?.message || '今日补录流水读取失败')); } }}>补录收费记录</Checkbox>{backfillMode && <label><b>收款时间</b><DatePicker showTime={{ format: 'HH:mm' }} format="YYYY-MM-DD HH:mm" allowClear={false} value={backfillAt} disabledDate={(date) => date && date.startOf('day').isAfter(dayjs().startOf('day'))} onChange={(value) => value && setBackfillAt(value.second(0).millisecond(0))} /></label>}</div><small>来自 PMS 房产资料</small></header>
            <div className="cashier-room-form">
              <label style={{ gridColumn: '1 / -1' }}><b>收费地址（小区 / 楼栋 / 房间）</b><HouseAddressPicker
                communities={addressCommunities}
                value={[communityId, buildingId, houseId].filter((id): id is number => id !== undefined)}
                onChange={changeAddress}
                loading={loadingBuildings || loadingHouses}
              /></label>
              <label><b>姓名</b><Input value={ownerName} disabled={!canEdit || !house || savingContact || submitting} maxLength={60} status={contactError?.field === 'name' ? 'error' : undefined} onBlur={() => void saveContact('name')} onPressEnter={(event) => event.currentTarget.blur()} onChange={(event) => setOwnerName(event.target.value)} prefix={<UserOutlined />} placeholder="PMS 暂无姓名，可在此补录" />{contactError?.field === 'name' && <small role="alert">{contactError.message}</small>}</label>
              <label><b>手机号</b><Input value={ownerPhone} disabled={!canEdit || !house || savingContact || submitting} status={contactError?.field === 'phone' ? 'error' : undefined} onBlur={() => void saveContact('phone')} onPressEnter={(event) => event.currentTarget.blur()} onChange={(event) => setOwnerPhone(event.target.value)} prefix={<PhoneOutlined />} placeholder="PMS 暂无手机号，可在此补录" maxLength={30} />{contactError?.field === 'phone' && <small role="alert">{contactError.message}</small>}</label>
              {savingContact && <span role="status">正在保存用户信息…</span>}
            </div>
            <p className="cashier-owner-hint"><UserOutlined />姓名、手机号修改后，离开输入框或按回车自动保存到 PMS 业主资料。</p>

            {house && <div className="cashier-selected-room">
              <HomeOutlined /><div><small>当前房间</small><strong>{placeLabel(house.buildingNo, house.roomNo)}</strong></div>
              <span>{house.communityName}{house.fullAddress ? ` · ${house.fullAddress}` : ''}</span>
              <button type="button" onClick={() => setHistoryOpen((value) => !value)}>{historyOpen ? <DownOutlined /> : <RightOutlined />}历史缴费</button>
            </div>}

            {house && historyOpen && <div className="cashier-history">
              <header><span><HistoryOutlined /> 此房间历史缴费</span><Tag color="blue">收费时间倒序 · 10条/页</Tag></header>
              <Spin spinning={loadingHistory}>
                {history.length ? <div className="cashier-history__table cashier-history__table--history">
                  <div className="cashier-history__head"><span>收费时间</span><span>凭证号</span><span>收费项目</span><span>金额</span><span>方式</span><span>备注</span><span>操作</span></div>
                  {history.map((row) => <div className="cashier-history__row" key={row.receiptNo}>
                    <span>{formatBeijingDateTime(row.paidAt, 'YYYY-MM-DD HH:mm')}</span><span>{row.receiptNo}</span>
                    <span>{row.items.map((item) => item.feeName).join('、')}</span><strong>{money(row.amountCents)}</strong>
                    <span>{FEE_PAYMENT_METHOD_LABELS[row.paymentMethod] || row.paymentMethod}</span>
                    <span title={row.remark || undefined}>{row.remark || '-'}</span>
                    <ReceiptActions
                      row={row}
                      canEdit={canEdit}
                      loading={openingReceipt === row.receiptNo}
                      onViewRelated={(no) => void reprint(no)}
                    onReprint={() => reprint(row.receiptNo)}
                      onRefund={() => { setRefundTarget({ receiptNo: row.receiptNo, amountCents: row.amountCents }); setRefundReason(''); }}
                    />
                  </div>)}
                </div> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无历史收费" />}
              </Spin>
              {historyTotal > 10 && <Pagination size="small" current={historyPage} pageSize={10} total={historyTotal} showSizeChanger={false} onChange={setHistoryPage} />}
            </div>}
            {backfillMode && <div className="cashier-history"><header><span><HistoryOutlined /> 今日补录流水</span></header>{backfillRows.length ? <div className="cashier-history__table cashier-history__table--backfill"><div className="cashier-history__head"><span>收款时间</span><span>凭证号</span><span>房号</span><span>金额</span><span>方式</span><span>备注</span></div>{backfillRows.map((row) => <div className="cashier-history__row" key={row.receiptNo}><span>{formatBeijingDateTime(row.paidAt, 'YYYY-MM-DD HH:mm')}</span><span>{row.receiptNo}</span><span>{placeLabel(row.buildingNo, row.roomNo)}</span><strong>{money(row.amountCents)}</strong><span>{FEE_PAYMENT_METHOD_LABELS[row.paymentMethod] || row.paymentMethod}</span><span title={row.remark || undefined}>{row.remark || '-'}</span></div>)}</div> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="今天还没有补录收费" />}</div>}
          </section>

          <section className="cashier-card">
            <header className="cashier-card__heading cashier-fee-heading"><span>2</span><h2>添加收费项目</h2><label className="cashier-refund-mode"><span>退费模式</span><Switch aria-label="退费模式" checked={refundMode} onChange={setRefundMode} disabled={!canEdit || submitting} /></label></header>
            {refundMode && <p className="cashier-refund-hint">新添加项目按负数退费，无需关联旧账单；已添加项目保持不变。</p>}
            <div className="cashier-fee-picker">
              {FEE_TYPES.map((fee) => <button className={`${fee.tone} ${items.some((item) => item.feeCode === fee.code) ? 'active' : ''}`} type="button" key={fee.code} onClick={() => addFee(fee.code)}>
                <i>{fee.icon}</i><b>{fee.name}</b><small>{items.some((item) => item.feeCode === fee.code) ? '已添加' : '+'}</small>
              </button>)}
            </div>
            <div className="cashier-fee-table">
              <div className="cashier-fee-table__head"><span>收费项目</span><span>数量</span><span>单位</span><span>单价（元）</span><span>实收金额</span><span /></div>
              {items.length ? items.map((item) => <div className="cashier-fee-row-wrap" key={item.feeCode}>
                <div className="cashier-fee-table__row">
                  <strong>{item.feeName}{item.refund && <Tag color="red">退费</Tag>}</strong>
                  <InputNumber min={0} precision={3} value={item.quantity} onChange={(value) => updateItem(item.feeCode, { quantity: Number(value) || 0 })} />
                  <span>{item.unit}</span>
                  <InputNumber min={0} controls={false} changeOnWheel={false} precision={2} value={item.unitPriceCents / 100} onChange={(value) => updateItem(item.feeCode, { unitPriceCents: Math.round((Number(value) || 0) * 100) })} />
                  <InputNumber aria-label={`${item.feeName}${item.refund ? '退费' : '实收'}金额`} min={item.refund ? undefined : 0} controls={false} changeOnWheel={false} precision={2} value={item.amountCents / 100} onChange={(value) => updateItem(item.feeCode, { amountCents: Math.round((Number(value) || 0) * 100) })} />
                  <Button type="text" danger icon={<DeleteOutlined />} aria-label={`删除${item.feeName}`} onClick={() => setItems((current) => current.filter((row) => row.feeCode !== item.feeCode))} />
                </div>
                {(item.feeCode === 'network' || item.feeCode === 'parking') && <div className="cashier-fee-extra">
                  <label>开始日期<DatePicker value={item.serviceFrom ? dayjs(item.serviceFrom) : null} onChange={(value) => updateItem(item.feeCode, { serviceFrom: value?.format('YYYY-MM-DD') })} /></label>
                  <label>结束日期<DatePicker value={item.serviceTo ? dayjs(item.serviceTo) : null} onChange={(value) => updateItem(item.feeCode, { serviceTo: value?.format('YYYY-MM-DD') })} /></label>
                  {item.feeCode === 'parking' && <PlateNumberField label="车牌号" required={false} value={item.vehiclePlate || ''} onChange={vehiclePlate => updateItem(item.feeCode, { vehiclePlate })} />}
                </div>}
              </div>) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="点击上方图标添加收费项目" />}
            </div>
          </section>

          <section className="cashier-card">
            <header className="cashier-card__heading">
              <span><WalletOutlined /></span><h2>今日收费流水</h2>
              <small>交班对账 · 收费减红冲减退费</small>
            </header>
            <div className="cashier-today__summary">
              <div><small>今日净实收</small><strong>{money(todayCents)}</strong></div>
              <div><small>今日收据</small><b>{todayTotal} 张</b></div>
              <Button size="small" icon={<ReloadOutlined />} loading={loadingToday} onClick={reload}>刷新</Button>
            </div>
            <Spin spinning={loadingToday}>
              {todayRows.length ? <div className="cashier-today__scroll"><div className="cashier-history__table cashier-today__table">
                <div className="cashier-history__head"><span>收费员</span><span>收费时间</span><span>凭证号</span><span>房号</span><span>住户姓名</span><span>收费项目</span><span>金额</span><span>方式</span><span>备注</span><span>操作</span></div>
                {todayRows.map((row) => <div className="cashier-history__row" key={row.receiptNo}>
                  <span>{row.cashier || '-'}</span><span>{formatBeijingDateTime(row.paidAt, 'HH:mm')}</span><span>{row.receiptNo}</span>
                  <span>{placeLabel(row.buildingNo, row.roomNo)}</span><span>{row.ownerName || '-'}</span>
                  <span>{row.items.map((item) => item.feeName).join('、')}</span>
                  <strong className={row.amountCents < 0 ? 'is-negative' : undefined}>{money(row.amountCents)}</strong>
                  <span>{FEE_PAYMENT_METHOD_LABELS[row.paymentMethod] || row.paymentMethod}</span>
                  <span title={row.remark || undefined}>{row.remark || '-'}</span>
                  <ReceiptActions
                    row={row}
                    canEdit={canEdit}
                    loading={openingReceipt === row.receiptNo}
                    onViewRelated={(no) => void reprint(no)}
                    onReprint={() => reprint(row.receiptNo)}
                    onRefund={() => { setRefundTarget({ receiptNo: row.receiptNo, amountCents: row.amountCents }); setRefundReason(''); }}
                  />
                </div>)}
              </div></div> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="今天还没有收费记录" />}
            </Spin>
            {todayTotal > 20 && <Pagination size="small" current={todayPage} pageSize={20} total={todayTotal} showSizeChanger={false} onChange={setTodayPage} />}
          </section>
        </div>

        <aside className="cashier-checkout">
          <header className="cashier-card__heading"><span>3</span><h2>确认收款</h2></header>
          <div className="cashier-checkout__address"><small>收费对象</small><strong>{house ? placeLabel(house.buildingNo, house.roomNo) : '尚未选择房间'}</strong><span>{ownerName || ownerPhone || '住户信息待填写'}</span></div>
          <dl><div><dt>收费项目</dt><dd>{items.length} 项</dd></div><div><dt>收费时间</dt><dd>提交时自动记录</dd></div></dl>
          <fieldset className="cashier-payment"><legend>收款方式</legend>{PAYMENT_METHODS.map((item) => <button type="button" className={`cashier-payment-method--${item.type} ${paymentMethod === item.value ? 'active' : ''}`} key={item.value} disabled={!canEdit || submitting} onClick={() => setPaymentMethod(item.value)}><LegacyPaymentIcon type={item.type} /><span>{item.label}</span></button>)}</fieldset>
          <label className="cashier-remark"><span>其他收款方式（可新增）</span><AutoComplete aria-label="其他收款方式" value={PAYMENT_METHODS.some((m) => m.value === paymentMethod) ? '' : paymentMethod} options={methodOptions.filter((m) => !PAYMENT_METHODS.some((p) => p.value === m)).map((m) => ({ value: m, label: FEE_PAYMENT_METHOD_LABELS[m] || m }))} onChange={(value) => setPaymentMethod(value.trim() || undefined)} maxLength={30} disabled={!canEdit || submitting} placeholder="选择或输入收款方式" /></label>
          <label className="cashier-remark"><span>备注</span><Input.TextArea rows={3} value={remark} onChange={(event) => setRemark(event.target.value)} placeholder="选填" maxLength={255} showCount /></label>
          <div className="cashier-total"><span>收款合计</span><strong>{formatFeeMoney(total)}</strong></div>
          <Button block type="primary" size="large" icon={<PrinterOutlined />} loading={submitting} disabled={!canEdit || !house || !items.length || !paymentMethod || savingContact || !!contactError} onClick={submit}>收费并生成小票</Button>
          <Button block icon={<EyeOutlined />} disabled={!house || !items.length} onClick={() => setReceiptOpen(true)}>打印预览</Button>
          <Button block onClick={reset}>清空重填</Button>
        </aside>
      </div>

      <Modal open={receiptOpen} onCancel={closeReceipt} width={520} title={<span><PrinterOutlined /> {receiptDetail ? `补打小票 · ${receiptDetail.receiptNo}` : '打印预览 · 热敏小票'}</span>} footer={<><Button onClick={closeReceipt}>关闭</Button><Button type="primary" icon={<PrinterOutlined />} data-print-ticket disabled={!!openingReceipt} loading={printing} onClick={() => void printCurrent()}>本机打印</Button></>} centered className="cashier-receipt-modal">
        <div className="cashier-receipt-stage" ref={receiptStage}>
          {receiptOpen && !preview && receiptPaper?.receiptNo && !openingReceipt &&
            <RemoteReceiptPrint key={receiptPaper.receiptNo} receiptNo={receiptPaper.receiptNo} reprint={!!receiptDetail} />}
          {receiptPaper?.originalReceiptNo && <Button type="link" onClick={() => void reprint(receiptPaper.originalReceiptNo!)}>查看原收据 {receiptPaper.originalReceiptNo}</Button>}
          {receiptPaper?.reversalReceiptNo && <Button type="link" onClick={() => void reprint(receiptPaper.reversalReceiptNo!)}>查看红冲单 {receiptPaper.reversalReceiptNo}</Button>}
          <ReceiptPaper data={receiptPaper} />
          <p>兼容 60–72mm 热敏小票；打印时只输出白色票面。</p>
        </div>
      </Modal>

      <Modal
        open={!!refundTarget}
        onCancel={() => setRefundTarget(undefined)}
        title={<span><RollbackOutlined /> 红冲收据 {refundTarget?.receiptNo}</span>}
        okText="确认红冲"
        okButtonProps={{ danger: true, loading: refunding }}
        onOk={submitRefund}
        centered
      >
        <p className="cashier-refund-hint">
          原收据 <b>{refundTarget?.receiptNo}</b>（{money(refundTarget?.amountCents || 0)}）全部明细将标记为红冲，
          并自动生成一张金额为 <b>{money(-(refundTarget?.amountCents || 0))}</b> 的红冲收据。原收据不会删除，仍可查询和补打。
        </p>
        <label className="cashier-remark">
          <span>红冲原因（选填，会记入操作日志）</span>
          <Input.TextArea rows={3} value={refundReason} onChange={(event) => setRefundReason(event.target.value)} maxLength={200} showCount placeholder="例如：住户付款方式填错，重新开票" />
        </label>
      </Modal>
    </div>
  );
}

/** 负数金额按中文习惯写成 -¥1,500.00，别写成 ¥-1,500.00。 */
function money(cents: number) {
  return cents < 0 ? `-${formatFeeMoney(-cents)}` : formatFeeMoney(cents);
}

function ReceiptActions({ row, canEdit, loading, onReprint, onRefund, onViewRelated }: {
  row: ReceiptLinks & { receiptNo: string; status: string; amountCents: number };
  canEdit: boolean; loading: boolean; onReprint: () => void; onRefund: () => void; onViewRelated: (no: string) => void;
}) {
  const refunded = row.status === 'refunded' && row.amountCents > 0;
  return (
    <span className="cashier-row-actions">
      <Button type="link" size="small" icon={<PrinterOutlined />} loading={loading} onClick={onReprint}>补打</Button>
      {row.originalReceiptNo && <Button type="link" size="small" onClick={() => onViewRelated(row.originalReceiptNo!)}>原收据 {row.originalReceiptNo}</Button>}
      {row.reversalReceiptNo && <Button type="link" size="small" onClick={() => onViewRelated(row.reversalReceiptNo!)}>红冲单 {row.reversalReceiptNo}</Button>}
      {row.amountCents < 0 && <Tag color="red">{row.originalReceiptNo ? '红冲订单' : '退费订单'}</Tag>}
      {refunded
        ? <Tag color="red">已被红冲</Tag>
        : row.amountCents > 0 && <Button type="link" size="small" danger icon={<RollbackOutlined />} disabled={!canEdit || row.amountCents <= 0} onClick={onRefund}>红冲</Button>}
    </span>
  );
}

function ReceiptPaper({ data }: { data: ReceiptPaperData | null }) {
  if (!data) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚未选择房间" />;
  return (
    <article className="cashier-receipt">
      <header><h2>物业收费凭证</h2><strong>{data.communityName || '公寓收费'}</strong>{data.refunded && <em>（已被红冲）</em>}</header>
      <section>
        <div><span>收费时间</span><b>{data.paidAt ? formatBeijingDateTime(data.paidAt, 'YYYY-MM-DD HH:mm') : '提交时自动记录'}</b></div>
        <div><span>地址</span><b>{data.place || '-'}</b></div>
        <div><span>姓名</span><b>{data.ownerName || '-'}</b></div>
        <div><span>收款方式</span><b>{data.paymentMethod ? FEE_PAYMENT_METHOD_LABELS[data.paymentMethod] || data.paymentMethod : '待选择'}</b></div>
      </section>
      {data.originalReceiptNo && <section><div><span>被红冲原收据</span><b>{data.originalReceiptNo}</b></div></section>}
      {data.reversalReceiptNo && <section><div><span>红冲单号</span><b>{data.reversalReceiptNo}</b></div></section>}
      <section className="cashier-receipt__items">
        <h3>收费项目</h3>
        {data.items.map((item) => <div key={item.feeCode}>
          <span>{item.feeName}{item.quantity ? ` × ${item.quantity}${item.unit || ''}` : ''}
            {item.vehiclePlate ? <small style={{display:'block'}}>车牌：{item.vehiclePlate}</small> : null}
            {item.serviceFrom ? <small style={{display:'block',whiteSpace:'nowrap'}}>开始：{item.serviceFrom}</small> : null}
            {item.serviceTo ? <small style={{display:'block',whiteSpace:'nowrap'}}>结束：{item.serviceTo}</small> : null}
          </span>
          <b>{money(item.amountCents)}</b>
        </div>)}
      </section>
      <div className="cashier-receipt__total"><span>合计</span><strong>{money(data.amountCents)}</strong></div>
      <section>
        <div><span>凭证号</span><b>{data.receiptNo || '提交后自动生成'}</b></div>
        <div><span>备注</span><b>{data.remark || '-'}</b></div>
      </section>
      <footer>— 谢谢 —</footer>
    </article>
  );
}

function WaterDropIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5S5.5 9.7 5.5 14.2a6.5 6.5 0 0 0 13 0C18.5 9.7 12 2.5 12 2.5Z" fill="currentColor" /></svg>; }
