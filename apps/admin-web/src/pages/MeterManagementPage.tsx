import { formatBeijingDateTime } from '@pms/shared-types';
import { makeMeterQrLabel, meterQrFilename } from '../lib/meter-qr-label';
import { captureLocationLabel, captureTimeLabel } from '@pms/shared-types';
import { wgs84ToGcj02 } from '../lib/meter-geo';
import ReadingLocationMap from '../components/ReadingLocationMap';
import MeterPaymentMethods from '../components/MeterPaymentMethods';
import { isValidElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Col,
  DatePicker,
  Descriptions,
  Drawer,
  Form,
  Image,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Row,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import type { FormInstance } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  CameraOutlined, CheckOutlined, ClockCircleOutlined, EyeOutlined, FullscreenOutlined,
  HistoryOutlined, ScanOutlined, UserOutlined, WalletOutlined, LineChartOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  EnvironmentOutlined,
  ExperimentOutlined,
  FireOutlined,
  PlusOutlined,
  QrcodeOutlined,
  ReloadOutlined,
  SearchOutlined,
  ThunderboltOutlined,
  DashboardOutlined,
} from '@ant-design/icons';
import { address as addressApi, meters, METER_READING_STATUS_LABELS } from '@pms/api-client';
import type {
  ChargeStatus,
  MeterChargeRow,
  MeterDetailResp,
  MeterInput,
  MeterReadingRow,
  MeterRow,
  MeterStatus,
  MeterSummaryResp,
  MeterType,
  OcrSampleRow,
  OcrSampleStatus,
} from '@pms/api-client';
import dayjs, { type Dayjs } from 'dayjs';
import { imageSrc, MaterialPhotosUpload } from '../components/MaterialPhotos';
import { pagePerm, useAuth } from '../lib/auth';
import { exportXlsx } from '../lib/exportXlsx';
import './MeterManagementPage.css';

const { Text } = Typography;
const { RangePicker } = DatePicker;

const TYPE_OPTIONS = [
  { value: 'water', label: '水表' },
  { value: 'electricity', label: '电表' },
  { value: 'gas', label: '燃气表' },
  { value: 'heat', label: '热量表' },
];
const TYPE_LABEL: Record<string, string> = Object.fromEntries(TYPE_OPTIONS.map((item) => [item.value, item.label]));
const TYPE_UNIT: Record<string, string> = { water: 'm³', electricity: 'kWh', gas: 'm³', heat: 'GJ' };
const CHARGE_STATUS: Record<string, { label: string; color: string }> = {
  unpaid: { label: '待收', color: 'orange' },
  partial: { label: '部分收款', color: 'blue' },
  paid: { label: '已结清', color: 'green' },
  void: { label: '已作废', color: 'default' },
};


const money = (cents: number | string | null | undefined) => (Number(cents || 0) / 100).toFixed(2);
const timeText = (value: string | null | undefined) => (value ? formatBeijingDateTime(value, 'YYYY-MM-DD HH:mm') : '—');
const confidenceText = (value: string | number | null | undefined) =>
  value === null || value === undefined || value === '' ? '—' : `${Math.round(Number(value))}%`;

/** 浏览器定位是 WGS84，微信/高德用 GCJ-02；存库统一 GCJ-02，导航才不会偏几百米 */

interface MeterFormValues {
  meterNo: string;
  meterType: MeterType;
  name?: string;
  spec?: string;
  manufacturer?: string;
  model?: string;
  multiplier?: number;
  integerDigits?: number;
  decimalDigits?: number;
  unit?: string;
  communityId?: number;
  installAddress?: string;
  latitude?: number;
  longitude?: number;
  ownerName?: string;
  ownerPhone?: string;
  unitPriceYuan?: number;
  billingEnabled?: boolean;
  initialReading?: number;
  initialReadingAt?: Dayjs;
  status?: MeterStatus;
  remark?: string;
  photoUrls?: string[];
}

async function validateMeterForm<T extends object>(form: FormInstance<T>) {
  return form.validateFields().catch(error => {
    const name = error?.errorFields?.[0]?.name;
    if (name) {
      form.scrollToField(name, { block: 'center' });
      form.getFieldInstance(name)?.focus?.();
    }
    return null;
  });
}

// 窄屏将表格行改为带标签的记录，标签直接取自列标题。
function responsiveColumns<T extends object>(columns: ColumnsType<T>): ColumnsType<T> {
  return columns.map(column => {
    const title = column.title;
    const label = isValidElement<{ children: string }>(title) ? title.props.children : title;
    return { ...column, onCell: () => ({ className: 'meter-field', 'data-label': typeof label === 'string' ? label : undefined }) };
  });
}

function TypeTag({ type }: { type: string }) {
  const meta =
    type === 'water'
      ? { color: 'blue', icon: <ExperimentOutlined /> }
      : type === 'electricity'
        ? { color: 'gold', icon: <ThunderboltOutlined /> }
        : type === 'gas'
          ? { color: 'volcano', icon: <FireOutlined /> }
          : { color: 'purple', icon: <DashboardOutlined /> };
  return <Tag color={meta.color} icon={meta.icon}>{TYPE_LABEL[type] || type}</Tag>;
}

function ChargeTag({ status }: { status: string }) {
  const meta = CHARGE_STATUS[status] || { label: status, color: 'default' };
  return <Tag color={meta.color}>{meta.label}</Tag>;
}

export default function MeterManagementPage() {
  const session = useAuth();
  return <MeterManagementWorkspace session={session} permissions={pagePerm(session.access, 'meters')} />;
}

/** 共用抄表界面；身份、权限与端内收款/上传控件由入口提供，不能跨端读取会话。 */
export function MeterManagementWorkspace({ session, permissions, PhotoUpload = MaterialPhotosUpload, PaymentMethods = MeterPaymentMethods }: {
  session: Pick<ReturnType<typeof useAuth>, 'user' | 'actingTenant'>;
  permissions: Pick<ReturnType<typeof pagePerm>, 'canEdit' | 'canDelete'>;
  PhotoUpload?: typeof MaterialPhotosUpload;
  PaymentMethods?: typeof MeterPaymentMethods;
}) {
  const { message } = AntdApp.useApp();
  const { user, actingTenant } = session;
  const { canEdit, canDelete } = permissions;

  const latest = useRef({ summary: 0, meter: 0, reading: 0, charge: 0, sample: 0 });
  const [tab, setTab] = useState('records');
  const [period, setPeriod] = useState<Dayjs>(dayjs());
  const [summary, setSummary] = useState<MeterSummaryResp | null>(null);
  const [ocrHealth, setOcrHealth] = useState<{ ok: boolean; provider: string; detail?: string } | null>(null);
  const [communities, setCommunities] = useState<Array<{ id: number; name: string }>>([]);

  const [meterRows, setMeterRows] = useState<MeterRow[]>([]);
  const [meterTotal, setMeterTotal] = useState(0);
  const [meterSize, setMeterSize] = useState(10);
  const [meterPage, setMeterPage] = useState(1);
  const [meterLoading, setMeterLoading] = useState(false);
  const [meterKeyword, setMeterKeyword] = useState('');
  const [meterType, setMeterType] = useState<string>('');
  const [meterScope, setMeterScope] = useState<'active' | 'due' | 'disabled' | 'all'>('active');
  const meterFilters = useMemo(() => ({
    keyword: meterKeyword || undefined,
    meterType: (meterType || undefined) as MeterType | undefined,
    status: meterScope === 'all' ? undefined : meterScope === 'due' ? 'active' as const : meterScope,
    due: meterScope === 'due',
  }), [meterKeyword, meterType, meterScope]);

  const [readings, setReadings] = useState<MeterReadingRow[]>([]);
  const [readingTotal, setReadingTotal] = useState(0);
  const [readingSize, setReadingSize] = useState(10);
  const [readingPage, setReadingPage] = useState(1);
  const [readingLoading, setReadingLoading] = useState(false);
  const [readingKeyword, setReadingKeyword] = useState('');
  const [readingType, setReadingType] = useState<string>('');
  const [readingAnomalyOnly, setReadingAnomalyOnly] = useState(false);
  const [readingRange, setReadingRange] = useState<[Dayjs, Dayjs]>([dayjs().startOf('month'), dayjs()]);

  const [charges, setCharges] = useState<MeterChargeRow[]>([]);
  const [chargeTotal, setChargeTotal] = useState(0);
  const [chargeSize, setChargeSize] = useState(10);
  const [chargePage, setChargePage] = useState(1);
  const [chargeLoading, setChargeLoading] = useState(false);
  const [chargeStatus, setChargeStatus] = useState<string>('');
  const [chargeKeyword, setChargeKeyword] = useState('');
  const [chargeType, setChargeType] = useState<string>('');
  const [chargeTotals, setChargeTotals] = useState({ receivable: 0, paid: 0, outstanding: 0 });
  const [samples, setSamples] = useState<OcrSampleRow[]>([]);
  const [sampleTotal, setSampleTotal] = useState(0);
  const [sampleSize, setSampleSize] = useState(10);
  const [samplePage, setSamplePage] = useState(1);
  const [sampleLoading, setSampleLoading] = useState(false);
  const [sampleStatus, setSampleStatus] = useState<OcrSampleStatus | ''>('candidate');
  const [sampleType, setSampleType] = useState<string>('');
  const [sampleKeyword, setSampleKeyword] = useState('');
  const [samplePreview, setSamplePreview] = useState<OcrSampleRow | null>(null);

  const [meterModal, setMeterModal] = useState<{ open: boolean; row?: MeterRow }>({ open: false });
  const [meterForm] = Form.useForm<MeterFormValues>();
  const [savingMeter, setSavingMeter] = useState(false);

  const [review, setReview] = useState<MeterReadingRow | null>(null);
  const [reviewEditing, setReviewEditing] = useState(false);
  const [reviewValueError, setReviewValueError] = useState('');
  const reviewInput = useRef<any>(null);
  const [locationReading, setLocationReading] = useState<MeterReadingRow | null>(null);
  const [reviewValue, setReviewValue] = useState<number | null>(null);
  const [reviewNote, setReviewNote] = useState('');
  const [reviewPrice, setReviewPrice] = useState<number | null>(null);
  const [reviewPriceError, setReviewPriceError] = useState('');
  const reviewPriceInput = useRef<any>(null);
  const [reviewBusy, setReviewBusy] = useState(false);

  const [detail, setDetail] = useState<MeterDetailResp | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [payTarget, setPayTarget] = useState<MeterChargeRow | null>(null);
  const [payForm] = Form.useForm<{ amount: number; method: string; receiptNo?: string; note?: string }>();
  const [payBusy, setPayBusy] = useState(false);
  const [payPending, setPayPending] = useState(false);
  const payStorageKey = (id: number) => `meter-pay:${actingTenant?.id || user?.tenantId}:${user?.id}:${id}`;

  const [adjustTarget, setAdjustTarget] = useState<MeterChargeRow | null>(null);
  const [adjustForm] = Form.useForm<{ adjustment: number; unitPriceYuan: number; note?: string }>();
  const [adjustBusy, setAdjustBusy] = useState(false);

  const [qr, setQr] = useState<{
    dataUrl: string;
    payload: string;
    meterNo: string;
    shortCode: string;
    labelDataUrl: string;
    meterTypeLabel: string;
    name: string;
    installAddress: string;
  } | null>(null);

  const [selectedMeters, setSelectedMeters] = useState<MeterRow[]>([]);
  const [qrBatchBusy, setQrBatchBusy] = useState(false);
  const [qrBatchProgress, setQrBatchProgress] = useState('');

  const communityOptions = useMemo(
    () => communities.map((item) => ({ value: item.id, label: item.name })),
    [communities],
  );

  const loadSummary = useCallback(async (target: Dayjs) => {
    const request = ++latest.current.summary;
    setSummary(null);
    try {
      const result = await meters.summary(target.format('YYYY-MM'));
      if (request === latest.current.summary) setSummary(result);
    } catch (e) {
      if (request === latest.current.summary) message.error(e instanceof Error ? e.message : '读取抄表汇总失败');
    }
  }, [message]);

  const loadMeters = useCallback(async (page: number) => {
    const request = ++latest.current.meter;
    setMeterLoading(true);
    try {
      const data = await meters.list({ ...meterFilters, page, pageSize: meterSize });
      if (request !== latest.current.meter) return;
      setMeterRows(data.rows);
      setMeterTotal(data.total);
      setMeterPage(data.page);
    } catch (e) {
      if (request !== latest.current.meter) return;
      setMeterRows([]);
      setMeterTotal(0);
      message.error(e instanceof Error ? e.message : '读取仪表档案失败');
    } finally {
      if (request === latest.current.meter) setMeterLoading(false);
    }
  }, [meterSize, meterFilters, message]);

  const loadReadings = useCallback(async (page: number) => {
    const request = ++latest.current.reading;
    setReadingLoading(true);
    try {
      const data = await meters.readings({
        keyword: readingKeyword || undefined,
        meterType: (readingType || undefined) as MeterType | undefined,
        anomalyOnly: readingAnomalyOnly,
        dateFrom: readingRange[0].format('YYYY-MM-DD'),
        dateTo: readingRange[1].format('YYYY-MM-DD'),
        page,
        pageSize: readingSize,
      });
      if (request !== latest.current.reading) return;
      setReadings(data.rows);
      setReadingTotal(data.total);
      setReadingPage(data.page);
    } catch (e) {
      if (request !== latest.current.reading) return;
      message.error(e instanceof Error ? e.message : '读取抄表记录失败');
    } finally {
      if (request === latest.current.reading) setReadingLoading(false);
    }
  }, [readingSize, readingKeyword, readingType, readingAnomalyOnly, readingRange, message]);

  const loadCharges = useCallback(async (page: number) => {
    const request = ++latest.current.charge;
    setChargeLoading(true);
    try {
      const data = await meters.charges({
        keyword: chargeKeyword || undefined,
        meterType: (chargeType || undefined) as MeterType | undefined,
        status: (chargeStatus || undefined) as ChargeStatus | undefined,
        period: period.format('YYYY-MM'),
        page,
        pageSize: chargeSize,
      });
      if (request !== latest.current.charge) return;
      setCharges(data.rows);
      setChargeTotal(data.total);
      setChargePage(data.page);
      setChargeTotals(data.totals);
    } catch (e) {
      if (request !== latest.current.charge) return;
      message.error(e instanceof Error ? e.message : '读取账单失败');
    } finally {
      if (request === latest.current.charge) setChargeLoading(false);
    }
  }, [chargeSize, chargeKeyword, chargeType, chargeStatus, period, message]);

  const loadSamples = useCallback(async (page: number) => {
    const request = ++latest.current.sample;
    setSampleLoading(true);
    try {
      const data = await meters.ocrSamples({
        status: sampleStatus || undefined,
        meterType: (sampleType || undefined) as MeterType | undefined,
        keyword: sampleKeyword || undefined,
        page,
        pageSize: sampleSize,
      });
      if (request !== latest.current.sample) return;
      setSamples(data.rows);
      setSampleTotal(data.total);
      setSamplePage(data.page);
    } catch (e) {
      if (request !== latest.current.sample) return;
      message.error(e instanceof Error ? e.message : '读取纠错样本失败');
    } finally {
      if (request === latest.current.sample) setSampleLoading(false);
    }
  }, [sampleSize, sampleStatus, sampleType, sampleKeyword, message]);

  const loadOcrHealth = useCallback(async () => {    try {
      setOcrHealth(await meters.ocrHealth());
    } catch (e) {
      setOcrHealth({ ok: false, provider: 'none', detail: e instanceof Error ? e.message : '连接失败' });
    }
  }, []);

  useEffect(() => {
    void loadOcrHealth();
    addressApi.communities()
      .then((list) => setCommunities(list.map((item) => ({ id: item.id, name: item.name }))))
      .catch(() => setCommunities([]));
  }, [loadOcrHealth]);

  useEffect(() => { void loadSummary(period); }, [period, loadSummary]);
  useEffect(() => { void loadMeters(1); }, [loadMeters]);
  useEffect(() => { setSelectedMeters([]); }, [meterScope, meterType, meterKeyword]);
  useEffect(() => { void loadReadings(1); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [readingSize, readingKeyword, readingType, readingAnomalyOnly, readingRange]);
  useEffect(() => { void loadCharges(1); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [chargeSize, chargeKeyword, chargeType, chargeStatus, period]);
  useEffect(() => {
    if (tab === 'learning') void loadSamples(1);
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [tab, sampleSize, sampleStatus, sampleType, sampleKeyword]);

  const refreshAll = async (archivePage = meterPage) => {
    await Promise.all([loadSummary(period), loadMeters(archivePage), loadReadings(readingPage), loadCharges(chargePage)]);
  };

  const openCreate = () => {
    meterForm.resetFields();
    meterForm.setFieldsValue({
      meterType: 'water',
      integerDigits: 5,
      decimalDigits: 0,
      unit: 'm³',
      multiplier: 1,
      billingEnabled: true,
      status: 'active',
    });
    setMeterModal({ open: true });
  };

  const openEdit = (row: MeterRow) => {
    meterForm.setFieldsValue({
      meterNo: row.meterNo,
      meterType: row.meterType,
      name: row.name,
      spec: row.spec,
      manufacturer: row.manufacturer,
      model: row.model,
      multiplier: row.multiplier,
      integerDigits: row.integerDigits,
      decimalDigits: row.decimalDigits,
      unit: row.unit,
      communityId: row.communityId ?? undefined,
      installAddress: row.installAddress,
      latitude: row.latitude ?? undefined,
      longitude: row.longitude ?? undefined,
      ownerName: row.ownerName,
      ownerPhone: row.ownerPhone,
      unitPriceYuan: row.unitPriceYuan,
      billingEnabled: row.billingEnabled,
      initialReading: row.initialReading === null ? undefined : Number(row.initialReading),
      initialReadingAt: row.initialReadingAt ? dayjs(row.initialReadingAt) : undefined,
      status: row.status,
      remark: row.remark,
      photoUrls: row.photoUrl ? [row.photoUrl] : [],
    });
    setMeterModal({ open: true, row });
  };

  const submitMeter = async () => {
    if (savingMeter) return;
    const values = await validateMeterForm(meterForm);
    if (!values) return;
    setSavingMeter(true);
    try {
      const payload: MeterInput = {
        meterNo: values.meterNo.trim(),
        meterType: values.meterType,
        name: values.name,
        spec: values.spec,
        manufacturer: values.manufacturer,
        model: values.model,
        multiplier: values.multiplier,
        integerDigits: values.integerDigits,
        decimalDigits: values.decimalDigits,
        unit: values.unit,
        communityId: values.communityId,
        installAddress: values.installAddress,
        latitude: values.latitude,
        longitude: values.longitude,
        ownerName: values.ownerName,
        ownerPhone: values.ownerPhone,
        unitPriceCents: Math.round((values.unitPriceYuan || 0) * 100),
        billingEnabled: values.billingEnabled,
        initialReading: values.initialReading,
        initialReadingAt: values.initialReadingAt?.toISOString(),
        status: values.status,
        remark: values.remark,
        photoUrl: values.photoUrls?.[0],
      };
      if (meterModal.row) {
        await meters.update(meterModal.row.id, payload);
        if (meterModal.row.status !== values.status) {
          setSelectedMeters(rows => rows.filter(row => row.id !== meterModal.row?.id));
          message.success(values.status === 'disabled' ? '已停用，可在「已停用」中查看档案和历史' : '已重新启用，可在「启用中」查看');
        } else {
          message.success('仪表档案已更新');
        }
      } else {
        await meters.create(payload);
        message.success('仪表已建档');
      }
      setMeterModal({ open: false });
      await refreshAll(meterModal.row && meterModal.row.status !== values.status ? 1 : meterPage);
    } catch (e) {
      if (e instanceof Error && e.message) message.error(e.message);
    } finally {
      setSavingMeter(false);
    }
  };

  const removeMeter = async (row: MeterRow) => {
    try {
      await meters.remove(row.id);
      message.success('已删除');
      await refreshAll();
    } catch (e) {
      message.error(e instanceof Error ? e.message : '删除失败');
    }
  };

  const detailRequest = useRef(0);
  const [showBox, setShowBox] = useState(true);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [historyPage, setHistoryPage] = useState(1);
  const [historySize, setHistorySize] = useState(10);
  const [pendingOnly, setPendingOnly] = useState(false);
  const openDetail = async (row: MeterRow) => {
    const request = ++detailRequest.current;
    setPendingOnly(false);
    setHistoryPage(1);
    setDetailLoading(true);
    setDetail(null);
    try {
      const result = await meters.detail(row.id);
      if (request === detailRequest.current) setDetail(result);
    } catch (e) {
      if (request === detailRequest.current) message.error(e instanceof Error ? e.message : '读取详情失败');
    } finally {
      if (request === detailRequest.current) setDetailLoading(false);
    }
  };

  const openQr = async (row: MeterRow) => {
    try {
      const code = await meters.qr(row.id);
      const label = { ...code, name:row.name, installAddress:row.installAddress, meterTypeLabel:row.meterTypeLabel };
      setQr({ ...label, labelDataUrl: await makeMeterQrLabel(label) });
    } catch (e) {
      message.error(e instanceof Error ? e.message : '生成二维码失败');
    }
  };

  const downloadQrBatch = async (scope: 'selected' | 'filtered') => {
    if (qrBatchBusy) return;
    setQrBatchBusy(true); setQrBatchProgress('正在准备表码…');
    try {
      let rows = [...selectedMeters];
      if (scope === 'filtered') {
        rows = [];
        for (let page = 1; ; page += 1) {
          const result = await meters.list({ ...meterFilters, page, pageSize: 200 });
          if (result.total > 500) throw new Error('本次最多下载500张，请用名称或类型缩小筛选范围');
          rows.push(...result.rows);
          if (rows.length >= result.total || !result.rows.length) break;
        }
      }
      rows = [...new Map(rows.map(row => [row.id,row])).values()];
      if (!rows.length) { message.info('请先选择仪表，或调整筛选条件'); return; }
      const { default:JSZip } = await import('jszip');
      const zip = new JSZip(); const failures: string[] = []; let completed = 0;
      for (let index=0; index<rows.length; index+=1) {
        const row=rows[index]; setQrBatchProgress(`正在生成 ${index+1}/${rows.length}`);
        try {
          const code=await meters.qr(row.id);
          const label={...code,name:row.name,installAddress:row.installAddress,meterTypeLabel:row.meterTypeLabel};
          const image=await makeMeterQrLabel(label);
          zip.file(meterQrFilename(label),image.split(',')[1],{base64:true}); completed+=1;
        } catch(error) {
          if ([401,403].includes(Number((error as {httpStatus?:number})?.httpStatus))) throw error;
          failures.push(`${row.meterTypeLabel} ${row.meterNo}：${error instanceof Error ? error.message : '生成失败'}`);
        }
      }
      if (!completed) throw new Error(`未生成表码：${failures.join('；')}`);
      if (failures.length) zip.file('未成功生成的表码.txt',failures.join('\n'));
      const blob=await zip.generateAsync({type:'blob'});
      const url=URL.createObjectURL(blob); const link=document.createElement('a'); link.href=url;
      link.download=`仪表表码-${formatBeijingDateTime(new Date(), 'YYYYMMDD-HHmm')}-${completed}张.zip`; link.click();
      setTimeout(()=>URL.revokeObjectURL(url),60000);
      if (failures.length) message.warning(`已下载${completed}张，另有${failures.length}张失败，详见ZIP中的失败清单`);
      else message.success(`已下载${completed}张带信息的设备表码`);
    } catch(error) { message.error(error instanceof Error ? error.message : '批量下载失败，请重试'); }
    finally { setQrBatchBusy(false); setQrBatchProgress(''); }
  };

  const openReview = (row: MeterReadingRow) => {
    setShowBox(true);
    setPreviewOpen(false);
    setReview(row);
    setReviewEditing(row.status === 'pending' && canEdit);
    setReviewValueError('');
    setReviewValue(row.readingValue);
    setReviewPrice((row.billingUnitPriceCents ?? 0) / 100); setReviewPriceError('');
    setReviewNote(row.reviewNote || '');
  };

  const refreshAfterReview = async () => {
    await Promise.all([refreshAll(), detail && openDetail(detail.meter)]);
  };

  const saveReview = async () => {
    if (!review || reviewBusy || !canEdit || !reviewEditing) return;
    const invalidPrice = review.status === 'pending' && (reviewPrice === null || !Number.isFinite(reviewPrice) || reviewPrice < 0 || reviewPrice > 10000);
    setReviewPriceError(invalidPrice ? '请填写 0 至 10000 元的单价' : '');
    if (reviewValue === null || !Number.isFinite(reviewValue) || reviewValue < 0 || reviewValue >= 1e10) {
      setReviewValueError('请填写有效的核对读数，最多10位整数和3位小数');
      reviewInput.current?.focus();
      return;
    }
    if (invalidPrice) { reviewPriceInput.current?.focus(); return; }
    setReviewBusy(true);
    try {
      const result = review.status === 'pending'
        ? await meters.reviewReading(review.id, { readingValue: reviewValue, reviewNote, unitPriceCents: Math.round(reviewPrice! * 100) })
        : await meters.updateReading(review.id, { readingValue: reviewValue, reviewNote });
      message.success(review.status === 'pending' ? (result.charge ? '已复核，账单已生成' : '已复核') : '读数已更新');
      setReview(result.reading); setReviewValue(result.reading.readingValue); setReviewEditing(false);
      await refreshAfterReview();
    } catch (e) {
      // 返回丢失时先查询原记录，不盲目重复确认。
      try {
        const latest = await meters.reading(review.id);
        if (review.status === 'pending' && latest.reading.status === 'confirmed') {
          setReview(latest.reading); setReviewValue(latest.reading.readingValue); setReviewEditing(false);
          message.info('记录已复核，已刷新实际结果'); await refreshAfterReview(); return;
        }
      } catch { /* 保留输入，展示原失败原因 */ }
      message.error(e instanceof Error ? e.message : '复核失败，输入已保留');
    } finally { setReviewBusy(false); }
  };

  const voidReading = async () => {
    if (!review) return;
    setReviewBusy(true);
    try {
      await meters.updateReading(review.id, { status: 'void', reviewNote });
      message.success('记录已作废');
      setReview(null);
      await refreshAfterReview();
    } catch (e) {
      message.error(e instanceof Error ? e.message : '作废失败');
    } finally {
      setReviewBusy(false);
    }
  };

  const locate = () => {
    if (!navigator.geolocation) {
      message.error('当前浏览器不支持定位');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const [lng, lat] = wgs84ToGcj02(position.coords.longitude, position.coords.latitude);
        meterForm.setFieldsValue({ longitude: Number(lng.toFixed(7)), latitude: Number(lat.toFixed(7)) });
        message.success('已填入当前位置（已转 GCJ-02）');
      },
      (error) => message.error(`定位失败：${error.message || '请检查浏览器定位权限'}`),
      { enableHighAccuracy: true, timeout: 10000 },
    );
  };

  const openMap = (row: MeterRow) => {
    if (row.latitude === null || row.longitude === null) return;
    const name = encodeURIComponent(row.name || row.meterNo);
    window.open(
      `https://uri.amap.com/marker?position=${row.longitude},${row.latitude}&name=${name}&src=pms&coordinate=gaode&callnative=0`,
      '_blank',
      'noopener',
    );
  };

  const openPay = (row: MeterChargeRow) => {
    payForm.resetFields();
    payForm.setFieldsValue({
      amount: Number((row.outstandingCents / 100).toFixed(2)),
      method: undefined,
      receiptNo: row.receiptNo,
      note: '',
    });
    const pending = sessionStorage.getItem(payStorageKey(row.id));
    setPayPending(!!pending);
    if (pending) {
      const data = JSON.parse(pending);
      payForm.setFieldsValue({ amount: data.amountCents / 100, method: data.method, receiptNo: data.receiptNo, note: data.note });
    }
    setPayTarget(row);
  };

  const submitPay = async () => {
    if (!payTarget || payBusy || !canEdit) return;
    const values = payPending ? payForm.getFieldsValue() : await validateMeterForm(payForm);
    if (!values) return;
    setPayBusy(true);
    try {
      const key = payStorageKey(payTarget.id);
      const stored = sessionStorage.getItem(key);
      const data = stored ? JSON.parse(stored) : {
        clientRequestId: crypto.randomUUID(), amountCents: Math.round(values.amount * 100),
        method: values.method, receiptNo: values.receiptNo, note: values.note,
      };
      sessionStorage.setItem(key, JSON.stringify(data));
      setPayPending(true);
      await meters.payCharge(payTarget.id, data);
      sessionStorage.removeItem(key);
      setPayPending(false);
      message.success('收款已登记');
      setPayTarget(null);
      await Promise.all([loadCharges(chargePage), loadSummary(period)]);
    } catch (e) {
      if ([400, 422].includes((e as any)?.httpStatus)) {
        sessionStorage.removeItem(payStorageKey(payTarget.id)); setPayPending(false);
      }
      message.error(e instanceof Error ? e.message : '登记收款失败，信息已保留');
    } finally {
      setPayBusy(false);
    }
  };

  const openAdjust = (row: MeterChargeRow) => {
    adjustForm.setFieldsValue({ adjustment: row.adjustmentCents / 100, unitPriceYuan: row.unitPriceCents / 100, note: '' });
    setAdjustTarget(row);
  };

  const submitAdjust = async () => {
    if (!adjustTarget || adjustBusy) return;
    const values = await validateMeterForm(adjustForm);
    if (!values) { adjustForm.scrollToField(adjustForm.getFieldsError().find(field => field.errors.length)?.name || 'unitPriceYuan', { focus: true }); return; }
    setAdjustBusy(true);
    try {
      await meters.adjustCharge(adjustTarget.id, {
        adjustmentCents: Math.round(values.adjustment * 100),
        unitPriceCents: Math.round(values.unitPriceYuan * 100),
        note: values.note,
      });
      message.success('应收已调整');
      setAdjustTarget(null);
      await Promise.all([loadCharges(chargePage), loadSummary(period)]);
    } catch (e) {
      message.error(e instanceof Error ? e.message : '调整失败');
    } finally {
      setAdjustBusy(false);
    }
  };

  const voidCharge = async (row: MeterChargeRow) => {
    try {
      await meters.voidCharge(row.id);
      message.success('账单已作废');
      await Promise.all([loadCharges(chargePage), loadSummary(period)]);
    } catch (e) {
      message.error(e instanceof Error ? e.message : '作废失败');
    }
  };

  const exportCharges = async () => {
    try {
      const data = await meters.charges({
        keyword: chargeKeyword || undefined,
        meterType: (chargeType || undefined) as MeterType | undefined,
        status: (chargeStatus || undefined) as ChargeStatus | undefined,
        period: period.format('YYYY-MM'),
        page: 1,
        pageSize: 500,
      });
      if (data.total > data.rows.length) {
        message.warning(`本月共 ${data.total} 条，先导出前 500 条；请加筛选条件缩小范围`);
      }
      await exportXlsx(`抄表账单_${period.format('YYYY-MM')}`, [{
        name: '账单',
        columns: [
          { title: '账期', key: 'period', width: 10 },
          { title: '表号', key: 'meterNo', width: 18 },
          { title: '类型', key: 'typeLabel', width: 8 },
          { title: '名称', key: 'meterName', width: 20 },
          { title: '使用人', key: 'ownerName', width: 12 },
          { title: '上次抄表', key: 'previousReading', width: 14 },
          { title: '本次抄表', key: 'currentReading', width: 14 },
          { title: '用量', key: 'usage', width: 10 },
          { title: '单位', key: 'unit', width: 8 },
          { title: '单价(元)', key: 'price', width: 10 },
          { title: '应收(元)', key: 'receivable', width: 10 },
          { title: '已收(元)', key: 'paid', width: 10 },
          { title: '待收(元)', key: 'outstanding', width: 10 },
          { title: '状态', key: 'statusLabel', width: 10 },
          { title: '收款时间', key: 'paidAt', width: 18 },
          { title: '票据号', key: 'receiptNo', width: 16 },
          { title: '备注', key: 'note', width: 24 },
        ],
        rows: data.rows.map((row) => ({
          period: row.period,
          meterNo: row.meterNo,
          typeLabel: TYPE_LABEL[row.meterType] || row.meterType,
          meterName: row.meterName,
          ownerName: row.ownerName,
          previousReading: row.previousValueText ?? '未设置',
          currentReading: row.readingValueText ?? '—',
          usage: row.usageValue,
          unit: row.unit,
          price: row.unitPriceCents / 100,
          receivable: row.receivableCents / 100,
          paid: row.paidCents / 100,
          outstanding: row.outstandingCents / 100,
          statusLabel: CHARGE_STATUS[row.status]?.label || row.status,
          paidAt: timeText(row.paidAt),
          receiptNo: row.receiptNo,
          note: row.note,
        })),
      }]);
    } catch (e) {
      message.error(e instanceof Error ? e.message : '导出失败');
    }
  };

  const meterColumns: ColumnsType<MeterRow> = [
    {
      title: '表号 / 类型',
      dataIndex: 'meterNo',
      width: 190,
      render: (_: unknown, row) => (
        <div className="meter-no-cell">
          <button className="meter-link" title={row.meterNo} onClick={() => void openDetail(row)}>{row.meterNo}</button>
          <TypeTag type={row.meterType} />
        </div>
      ),
    },
    {
      title: '名称 / 安装地点',
      dataIndex: 'name',
      render: (_: unknown, row) => (
        <div>
          <div className="meter-id" title={row.name || undefined}>{row.name || '未命名'}</div>
          <Text type="secondary" className="meter-sub">{row.installAddress || '未填写安装地点'}</Text>
        </div>
      ),
    },
    { title: '小区', dataIndex: 'communityName', width: 120, render: (value: string) => value || '—' },
    {
      title: '使用人',
      dataIndex: 'ownerName',
      width: 150,
      render: (_: unknown, row) => (
        <div>
          <div>{row.ownerName || '—'}</div>
          <Text type="secondary" className="meter-sub">{row.ownerPhone || ''}</Text>
        </div>
      ),
    },
    {
      title: '上次读数',
      dataIndex: 'lastReadingValueText',
      width: 150,
      render: (_: unknown, row) => (
        <div>
          <span className="meter-id"><span className="meter-reading">{row.lastReadingValueText || '—'}</span><span className="meter-unit">{row.unit}</span></span>
          <div><Text type="secondary" className="meter-sub">{timeText(row.lastReadingAt)}</Text></div>
        </div>
      ),
    },
    {
      title: '未收',
      dataIndex: 'unpaidCents',
      width: 100,
      render: (value: number) => (value > 0 ? <span className="meter-money">{money(value)}</span> : <Text type="secondary">0.00</Text>),
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 80,
      render: (value: string) => (value === 'active' ? <Tag color="green">启用</Tag> : <Tag>停用</Tag>),
    },
    {
      title: '操作',
      key: 'actions',
      width: canDelete ? 184 : canEdit ? 146 : 110,
      fixed: 'right',
      render: (_: unknown, row) => (
        <Space className="meter-row-actions" size={4}>
          <Button title="表二维码" aria-label="表二维码" icon={<QrcodeOutlined />} onClick={() => void openQr(row)} />
          <Button aria-label="导航到表位" title="导航到表位" icon={<EnvironmentOutlined />} onClick={() => openMap(row)} disabled={row.latitude == null || row.longitude == null} />
          {canEdit && <Button aria-label="编辑仪表" title="编辑仪表" icon={<EditOutlined />} onClick={() => openEdit(row)} />}
          {canDelete && (
            <Popconfirm okButtonProps={{ danger: true }} okText="确认删除" cancelText="取消" title="删除这块表？" description="已有抄表或账单记录时，请在编辑仪表中选择停用。" onConfirm={() => void removeMeter(row)}>
              <Button title="删除仪表" aria-label="删除仪表" danger icon={<DeleteOutlined />} />
            </Popconfirm>
          )}
        </Space>
      ),
    },
  ];

  const readingColumns: ColumnsType<MeterReadingRow> = [
    { title: '抄表时间', dataIndex: 'readAt', width: 150, render: (value: string) => timeText(value) },
    {
      title: '表号 / 名称',
      dataIndex: 'meterNo',
      width: 200,
      render: (_: unknown, row) => (
        <div>
          <div className="meter-inline"><span className="meter-reading meter-id" title={row.meterNo}>{row.meterNo}</span><TypeTag type={row.meterType} /></div>
          <Text type="secondary" className="meter-sub meter-id" title={row.meterName || undefined}>{row.meterName || ''}</Text>
        </div>
      ),
    },
    {
      title: '本次读数',
      dataIndex: 'readingValueText',
      width: 130,
      render: (value: string, row) => (
        <div>
          <span className="meter-id"><span className="meter-reading">{value}</span><span className="meter-unit">{row.unit}</span></span>
          <div><Text type="secondary" className="meter-sub">上次 {row.previousValue == null ? '—' : row.previousValue}</Text></div>
        </div>
      ),
    },
    {
      title: '用量',
      dataIndex: 'usageValue',
      width: 100,
      render: (value: number | null, row) => (value === null ? <Text type="secondary">首次</Text> : <span className="meter-id">{value} {row.unit}</span>),
    },
    {
      title: '金额',
      align: 'right',
      dataIndex: 'receivableCents',
      width: 120,
      render: (value: number | null, row) => (
        value === null ? <Text type="secondary">未计费</Text> : (
          <div>
            <span className="meter-money">{money(value)}</span>
            {row.chargeStatus && <div><ChargeTag status={row.chargeStatus} /></div>}
          </div>
        )
      ),
    },
    {
      title: '识别',
      dataIndex: 'ocrConfidence',
      width: 160,
      render: (_: unknown, row) => (
        <div>
          <Tag color={Number(row.ocrConfidence) >= 75 ? 'green' : 'orange'}>{confidenceText(row.ocrConfidence)}</Tag>
          <Text type="secondary" className="meter-sub">
            {row.ocrProvider === 'sidecar' ? '本地 OCR' : row.ocrProvider === 'llm' ? '大模型' : '人工'}
          </Text>
          {row.anomalyLabels?.length > 0 && (
            <div className="meter-anomalies">
              {row.anomalyLabels.slice(0, 3).map((label) => <Tag key={label} color="red">{label}</Tag>)}
            </div>
          )}
        </div>
      ),
    },
    { title: '抄表人', dataIndex: 'operatorName', width: 100, render: (value: string) => value || '—' },
    {
      title: '原图',
      dataIndex: 'photoUrl',
      width: 80,
      render: (value: string) => (value
        ? <Image src={imageSrc(value)} width={56} height={56} style={{ objectFit: 'cover', borderRadius: 6 }} />
        : <Text type="secondary">无</Text>),
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 80,
      render: (value: string) =>
        value === 'pending' ? <Tag color="orange">待复核</Tag> : value === 'confirmed' ? <Tag color="green">已复核</Tag> : <Tag>已作废</Tag>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 100,
      fixed: 'right',
      render: (_: unknown, row) => <Button size="small" icon={canEdit && row.status === 'pending' ? <ScanOutlined /> : <EyeOutlined />} onClick={() => openReview(row)}>{canEdit && row.status === 'pending' ? '复核' : '查看详情'}</Button>,
    },
  ];

  const chargeColumns: ColumnsType<MeterChargeRow> = [
    { title: '账期', dataIndex: 'period', width: 90 },
    {
      title: '表 / 使用人',
      dataIndex: 'meterNo',
      width: 200,
      render: (_: unknown, row) => (
        <div>
          <div className="meter-inline"><span className="meter-reading meter-id" title={row.meterNo}>{row.meterNo}</span><TypeTag type={row.meterType} /></div>
          <Text type="secondary" className="meter-sub meter-id" title={row.meterName || undefined}>{row.meterName}</Text>
          {row.ownerName && <div className="meter-id">{row.ownerName}</div>}
        </div>
      ),
    },
    { title: <span title="首次抄表使用期初底数">上次抄表</span>, dataIndex: 'previousValueText', width: 120, render: (value: string | null) => <span className="meter-reading">{value ?? '未设置'}</span> },
    { title: '本次抄表', dataIndex: 'readingValueText', width: 120, render: (value: string | null) => <span className="meter-reading">{value ?? '—'}</span> },
    { title: <span title="用量 =（本次抄表 − 上次抄表）× 倍率；归零换算按表位处理">用量</span>, dataIndex: 'usageValue', width: 100, render: (value: number, row) => <span className="meter-id">{value} {row.unit}</span> },
    { title: '单价', align: 'right', dataIndex: 'unitPriceCents', width: 90, render: (value: number) => `¥${money(value)}` },
    { title: '应收', align: 'right', dataIndex: 'receivableCents', width: 100, render: (value: number) => <span className="meter-money">{money(value)}</span> },
    { title: '已收', align: 'right', dataIndex: 'paidCents', width: 100, render: (value: number) => money(value) },
    {
      title: '待收',
      align: 'right',
      dataIndex: 'outstandingCents',
      width: 100,
      render: (value: number) => (value > 0 ? <span className="meter-money">{money(value)}</span> : '0.00'),
    },
    { title: '状态', dataIndex: 'status', width: 100, render: (value: string) => <ChargeTag status={value} /> },
    { title: '收款时间', dataIndex: 'paidAt', width: 150, render: (value: string) => timeText(value) },
    {
      title: '操作',
      key: 'actions',
      width: 200,
      fixed: 'right',
      render: (_: unknown, row) => (
        <Space size={4} wrap>
          {canEdit && ((row.status !== 'paid' && row.status !== 'void') || !!sessionStorage.getItem(payStorageKey(row.id))) && <Button size="small" type="primary" onClick={() => openPay(row)}>收款</Button>}
          {canEdit && row.status !== 'paid' && row.status !== 'void' && <Button size="small" onClick={() => openAdjust(row)}>调整</Button>}
          {canEdit && row.paidCents === 0 && row.status !== 'void' && (
            <Popconfirm okButtonProps={{ danger: true }} okText="确认作废" cancelText="取消" title="作废这张账单？" description="作废后不再计入欠费，抄表记录仍保留。" onConfirm={() => void voidCharge(row)}>
              <Button size="small" danger>作废</Button>
            </Popconfirm>
          )}
        </Space>
      ),
    },
  ];

  const SAMPLE_STATUS: Record<OcrSampleStatus, { label: string; color: string }> = {
    candidate: { label: '待确认', color: 'orange' },
    training: { label: '进训练集', color: 'blue' },
    trained: { label: '已训练', color: 'green' },
    excluded: { label: '已排除', color: 'default' },
  };

  const changeSampleStatus = async (row: OcrSampleRow, status: OcrSampleStatus) => {
    try {
      const updated = await meters.updateOcrSample(row.id, { status });
      setSamples((list) => list.map((item) => (item.id === row.id ? updated : item)));
      message.success(`已标记为「${SAMPLE_STATUS[status].label}」`);
    } catch (e) {
      message.error(e instanceof Error ? e.message : '更新样本状态失败');
    }
  };

  const exportSamples = () => {
    if (!samples.length) {
      message.info('当前页没有样本');
      return;
    }
    const header = ['id', '表号', '表名', '类型', '整数位', '小数位', '预测值', '纠正值', '置信度', '旋转角', '状态', '纠正时间', '原图'];
    const lines = samples.map((row) => [
      row.id,
      row.meterNo,
      row.meterName,
      TYPE_LABEL[row.meterType] || row.meterType,
      row.integerDigits,
      row.decimalDigits,
      row.predictedValue ?? '',
      row.correctedValue ?? '',
      row.confidence ?? '',
      `${row.orientation}°`,
      SAMPLE_STATUS[row.status]?.label || row.status,
      row.correctedAt || '',
      row.photoUrl,
    ]);
    const csv = `\uFEFF${[header, ...lines].map((line) => line.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(',')).join('\n')}`;
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `meter-ocr-samples-${formatBeijingDateTime(new Date(), 'YYYYMMDD-HHmm')}.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const sampleColumns: ColumnsType<OcrSampleRow> = [
    {
      title: '原图',
      dataIndex: 'photoUrl',
      width: 74,
      render: (value: string, row) => (
        value ? <Image src={imageSrc(value)} width={52} height={52} style={{ objectFit: 'cover', borderRadius: 6, cursor: 'pointer' }} preview={false} onClick={() => setSamplePreview(row)} /> : <Text type="secondary">无</Text>
      ),
    },
    {
      title: '表号 / 名称',
      key: 'meter',
      width: 180,
      render: (_: unknown, row) => (
        <div>
          <div className="meter-id" title={row.meterNo}>{row.meterNo}</div>
          <div className="meter-id">{row.meterName || '—'}</div>
          <Text type="secondary" style={{ fontSize: 12 }}>{TYPE_LABEL[row.meterType] || row.meterType} · {row.integerDigits}+{row.decimalDigits} 位</Text>
        </div>
      ),
    },
    {
      title: '预测 → 纠正',
      key: 'values',
      width: 190,
      render: (_: unknown, row) => (
        <Space size={6}>
          <Text delete type="secondary">{row.predictedValue ?? '—'}</Text>
          <span>→</span>
          <Text strong>{row.correctedValue ?? '—'}</Text>
        </Space>
      ),
    },
    { title: '置信度', dataIndex: 'confidence', width: 82, render: (value: string | null) => (value ? `${Number(value).toFixed(0)}%` : '—') },
    { title: '方向', dataIndex: 'orientation', width: 64, render: (value: number) => `${value}°` },
    { title: '状态', dataIndex: 'status', width: 96, render: (value: OcrSampleStatus) => <Tag color={SAMPLE_STATUS[value]?.color}>{SAMPLE_STATUS[value]?.label || value}</Tag> },
    { title: '纠正时间', dataIndex: 'correctedAt', width: 150, render: (value: string) => timeText(value) },
    {
      title: '操作',
      key: 'actions',
      width: 220,
      fixed: 'right',
      render: (_: unknown, row) => (
        <Space size={4} wrap>
          <Button size="small" onClick={() => setSamplePreview(row)}>查看</Button>
          {canEdit && row.status === 'candidate' && (
            <>
              <Button size="small" type="primary" onClick={() => void changeSampleStatus(row, 'training')}>加入训练</Button>
              <Button size="small" onClick={() => void changeSampleStatus(row, 'excluded')}>排除</Button>
            </>
          )}
          {canEdit && row.status !== 'candidate' && (
            <Button size="small" onClick={() => void changeSampleStatus(row, 'candidate')}>移回候选</Button>
          )}
        </Space>
      ),
    },
  ];

  const currentMonth = period.isSame(dayjs(), 'month');
  const monthRange = (month: Dayjs): [Dayjs, Dayjs] => [
    month.startOf('month'), month.isSame(dayjs(), 'month') ? dayjs() : month.endOf('month'),
  ];
  const showMeters = (scope: typeof meterScope) => {
    setMeterKeyword('');
    setMeterType('');
    setMeterScope(scope);
    setTab('meters');
    if (!meterKeyword && !meterType && scope === meterScope) void loadMeters(1);
  };
  const active = summary?.meters.active ?? 0;
  const covered = active - (summary?.meters.due ?? 0);

  return (
    <div className="meter-page">
      <div className="meter-toolbar">
        <Space wrap>
          <strong>抄表月报</strong>
          <DatePicker aria-label="汇总月份" picker="month" format="YYYY 年 M 月" value={period} allowClear={false}
            onChange={value => {
              if (!value) return;
              setPeriod(value);
              setReadingRange(monthRange(value));
              setMeterScope(scope => scope === 'due' ? 'active' : scope);
            }} />
        </Space>
        <Space wrap>
          <Button icon={<ReloadOutlined />} onClick={() => void refreshAll()}>刷新</Button>
          {canEdit && <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>新增仪表</Button>}
        </Space>
      </div>

      {ocrHealth && !ocrHealth.ok && (
        <Alert
          type="warning"
          showIcon
          message="读数字识别服务未连接"
          description={`${ocrHealth.detail || '请检查 METER_OCR_URL'}。抄表仍可手工输入读数并保留原图，不影响记账。`}
          action={<Button size="small" onClick={() => void loadOcrHealth()}>重试</Button>}
        />
      )}

      <section className="meter-overview" aria-label="所选月份汇总">
        <button type="button" className="meter-coverage" onClick={() => showMeters(currentMonth ? 'due' : 'all')}>
          <span>{currentMonth ? '本月未抄' : '仪表档案'} <b>{currentMonth ? '查看清单 ›' : '全部仪表 ›'}</b></span>
          <strong>{summary ? currentMonth ? summary.meters.due : summary.meters.total : '—'} <small>块</small></strong>
          {currentMonth && active > 0 && <span className="meter-track"><i style={{ width: `${100 * covered / active}%` }} /></span>}
          <small>启用 {summary ? active : '—'} 块 · 共 {summary?.meters.total ?? '—'} 块</small>
        </button>
        <button type="button" onClick={() => {
          setReadingRange(monthRange(period));
          setReadingType(''); setReadingKeyword(''); setReadingAnomalyOnly(false); setTab('records');
        }}>
          <span>{period.format('M 月')}已抄</span>
          <strong>{summary?.readings.meters_read ?? '—'} <small>块</small></strong>
          <small>查看记录 ›</small>
        </button>
        <button type="button" className="meter-billing" onClick={() => {
          setChargeKeyword(''); setChargeType(''); setChargeStatus(''); setTab('charges');
          if (!chargeKeyword && !chargeType && !chargeStatus) void loadCharges(1);
        }}>
          <span>账单明细 ›</span>
          {(['receivable', 'paid', 'outstanding'] as const).map((key, index) => (
            <span key={key}><small>{['应收', '已收', '待收'][index]}（元）</small>
              <strong>{summary ? money(summary.charges[key]) : '—'}</strong>
            </span>
          ))}
        </button>
      </section>

      <Card className="meter-body" styles={{ body: { paddingTop: 8 } }}>
        <Tabs
          activeKey={tab}
          onChange={setTab}
          items={[
            {
              key: 'records',
              label: `抄表记录${readingTotal ? ` (${readingTotal})` : ''}`,
              children: (
                <div>
                  <div className="meter-filters">
                    <RangePicker
                      value={readingRange}
                      allowClear={false}
                      onChange={(value) => value && value[0] && value[1] && setReadingRange([value[0], value[1]])}
                    />
                    <Select placeholder="全部类型" allowClear style={{ width: 120 }} value={readingType || undefined} onChange={(value) => setReadingType(value || '')} options={TYPE_OPTIONS} />
                    <Button aria-pressed={readingAnomalyOnly} type={readingAnomalyOnly ? 'primary' : 'default'}
                      onClick={() => setReadingAnomalyOnly(value => !value)}>只看异常</Button>
                    <Input allowClear prefix={<SearchOutlined />} placeholder="表号 / 名称 / 地点 / 抄表人" value={readingKeyword} onChange={(e) => setReadingKeyword(e.target.value)} style={{ width: 260 }} />
                    <Button onClick={() => {
                      setReadingType(''); setReadingKeyword(''); setReadingAnomalyOnly(false); setReadingRange(monthRange(period));
                    }}>重置筛选</Button>
                  </div>
                  <Table
                    rowKey="id"
                    size="middle"
                    loading={readingLoading}
                    columns={responsiveColumns(readingColumns)}
                    dataSource={readings}
                    scroll={{ x: 1280 }}
                    pagination={{ current: readingPage, pageSize: readingSize, total: readingTotal,
                      showSizeChanger: true, pageSizeOptions: [10, 50, 100], showTotal: total => `共 ${total} 条`,
                      onChange: (page, size) => size === readingSize ? void loadReadings(page) : setReadingSize(size) }}
                  />
                </div>
              ),
            },
            {
              key: 'meters',
              label: `仪表档案 (${meterTotal})`,
              children: (
                <div>
                  <div className="meter-scope" role="group" aria-label="仪表状态">
                    {([['active', '启用中'], ['due', '本月未抄'], ['disabled', '已停用'], ['all', '全部']] as const).map(([key, label]) => (
                      <button key={key} type="button" aria-pressed={meterScope === key} onClick={() => setMeterScope(key)}>{label}</button>
                    ))}
                  </div>
                  <div className="meter-filters">
                    <Input allowClear prefix={<SearchOutlined />} placeholder="表号 / 名称 / 地点 / 使用人 / 电话" value={meterKeyword} onChange={(e) => setMeterKeyword(e.target.value)} style={{ width: 300 }} />
                    <Select placeholder="全部类型" allowClear style={{ width: 120 }} value={meterType || undefined} onChange={(value) => setMeterType(value || '')} options={TYPE_OPTIONS} />

                    <Button onClick={() => showMeters('active')}>重置筛选</Button>
                  </div>
                  <div className="meter-filters meter-batch" aria-live="polite">
                    <Button icon={<DownloadOutlined />} disabled={!selectedMeters.length || qrBatchBusy} onClick={()=>void downloadQrBatch('selected')}>下载已选表码（{selectedMeters.length}）</Button>
                    <Button icon={<DownloadOutlined />} loading={qrBatchBusy} disabled={!meterTotal || qrBatchBusy} onClick={()=>void downloadQrBatch('filtered')}>下载筛选结果（{meterTotal}）</Button>
                    <Text type="secondary">{qrBatchProgress || '下载 ZIP，内含可打印的仪表标签。'}</Text>
                  </div>
                  <Table
                    rowKey="id"
                    size="middle"
                    loading={meterLoading}
                    rowSelection={{ selectedRowKeys:selectedMeters.map(row=>row.id), preserveSelectedRowKeys:true, onChange:(_keys,rows)=>setSelectedMeters(rows), getCheckboxProps:(row)=>({disabled:qrBatchBusy,'aria-label':`选择${row.meterTypeLabel} ${row.meterNo}`}) }}
                    columns={responsiveColumns(meterColumns)}
                    dataSource={meterRows}
                    scroll={{ x: 1180 }}
                    pagination={{ current: meterPage, pageSize: meterSize, total: meterTotal,
                      showSizeChanger: true, pageSizeOptions: [10, 50, 100], showTotal: total => `共 ${total} 条`,
                      onChange: (page, size) => size === meterSize ? void loadMeters(page) : setMeterSize(size) }}
                  />
                </div>
              ),
            },
            {
              key: 'charges',
              label: `账单记账 (${chargeTotal})`,
              children: (
                <div>
                  <div className="meter-filters meter-filters--between">
                    <div className="meter-filters">
                      <Input allowClear prefix={<SearchOutlined />} placeholder="表号 / 使用人 / 名称 / 票据号" value={chargeKeyword} onChange={(e) => setChargeKeyword(e.target.value)} style={{ width: 260 }} />
                      <Select placeholder="全部类型" allowClear style={{ width: 120 }} value={chargeType || undefined} onChange={(value) => setChargeType(value || '')} options={TYPE_OPTIONS} />
                      <Select placeholder="全部状态" allowClear style={{ width: 130 }} value={chargeStatus || undefined} onChange={(value) => setChargeStatus(value || '')} options={Object.entries(CHARGE_STATUS).map(([value, meta]) => ({ value, label: meta.label }))} />
                    </div>
                    <Space>
                      <Text type="secondary">共 {chargeTotal} 条</Text>
                      <Button icon={<DownloadOutlined />} onClick={() => void exportCharges()}>导出 Excel</Button>
                    </Space>
                  </div>
                  <div className="meter-charge-totals">
                    <span>应收 <b>¥{money(chargeTotals.receivable)}</b></span>
                    <span>已收 <b className="is-ok">¥{money(chargeTotals.paid)}</b></span>
                    <span>待收 <b className="is-warn">¥{money(chargeTotals.outstanding)}</b></span>
                  </div>
                  <Table
                    rowKey="id"
                    size="middle"
                    loading={chargeLoading}
                    columns={responsiveColumns(chargeColumns)}
                    dataSource={charges}
                    scroll={{ x: 1500 }}
                    pagination={{ current: chargePage, pageSize: chargeSize, total: chargeTotal,
                      showSizeChanger: true, pageSizeOptions: [10, 50, 100], showTotal: total => `共 ${total} 条`,
                      onChange: (page, size) => size === chargeSize ? void loadCharges(page) : setChargeSize(size) }}
                  />
                </div>
              ),
            },
            {
              key: 'learning',
              label: `识别自学习${sampleTotal ? ` (${sampleTotal})` : ''}`,
              children: (
                <div>
                  <Alert
                    type="info"
                    showIcon
                    style={{ marginBottom: 12 }}
                    message="人工改过的读数会自动进这里，原图和纠错值永久保留；先标记「加入训练」，不会立刻改线上模型。"
                  />
                  <div className="meter-filters meter-filters--between">
                    <div className="meter-filters">
                      <Select
                        style={{ width: 130 }}
                        value={sampleStatus || 'all'}
                        onChange={(value) => setSampleStatus(value === 'all' ? '' : (value as OcrSampleStatus))}
                        options={[{ value: 'all', label: '全部状态' }, ...Object.entries(SAMPLE_STATUS).map(([value, meta]) => ({ value, label: meta.label }))]}
                      />
                      <Select placeholder="全部类型" allowClear style={{ width: 120 }} value={sampleType || undefined} onChange={(value) => setSampleType(value || '')} options={TYPE_OPTIONS} />
                      <Input allowClear prefix={<SearchOutlined />} placeholder="表号 / 表名 / 地点" value={sampleKeyword} onChange={(e) => setSampleKeyword(e.target.value)} style={{ width: 240 }} />
                    </div>
                    <Space>
                      <Text type="secondary">共 {sampleTotal} 条</Text>
                      <Button icon={<DownloadOutlined />} onClick={exportSamples}>导出当前页</Button>
                    </Space>
                  </div>
                  <Table
                    rowKey="id"
                    size="middle"
                    loading={sampleLoading}
                    columns={responsiveColumns(sampleColumns)}
                    dataSource={samples}
                    scroll={{ x: 1180 }}
                    pagination={{ current: samplePage, pageSize: sampleSize, total: sampleTotal,
                      showSizeChanger: true, pageSizeOptions: [10, 50, 100], showTotal: total => `共 ${total} 条`,
                      onChange: (page, size) => size === sampleSize ? void loadSamples(page) : setSampleSize(size) }}
                  />
                </div>
              ),
            },
          ]}
        />
      </Card>

      <Modal centered rootClassName="meter-dialog"
        open={meterModal.open}
        maskClosable={false} closable={!savingMeter} keyboard={!savingMeter} cancelButtonProps={{ disabled: savingMeter }}
        title={meterModal.row ? `编辑仪表 · ${meterModal.row.meterNo}` : '新增仪表'}
        width={880}
        onCancel={() => setMeterModal({ open: false })}
        onOk={() => void submitMeter()}
        confirmLoading={savingMeter}
        okText="保存"
        forceRender
      >
        <Form form={meterForm} disabled={savingMeter} layout="vertical" className="meter-form">
          <div className="meter-form-section"><DashboardOutlined /> 仪表信息</div>
          <Row gutter={16}>
            <Col span={8}><Form.Item name="meterNo" label="表号" rules={[{ required: true, whitespace: true, message: '请填表身钢印号/条码号' }]}><Input placeholder="表壳上的编号" maxLength={64} /></Form.Item></Col>
            <Col span={8}>
              <Form.Item name="meterType" label="表类型" rules={[{ required: true }]}>
                <Select options={TYPE_OPTIONS} onChange={(value: MeterType) => meterForm.setFieldsValue({ unit: TYPE_UNIT[value] })} />
              </Form.Item>
            </Col>
            <Col span={8}><Form.Item name="status" label="状态"><Select options={[{ value: 'active', label: '启用' }, { value: 'disabled', label: '停用（保留历史）' }]} /></Form.Item></Col>
            <Col span={24}><Form.Item name="name" label="名称"><Input placeholder="如 301室电表、1号楼总表" maxLength={120} /></Form.Item></Col>
            <Col span={8}><Form.Item name="spec" label="口径 / 规格"><Input placeholder="DN20 / 3×220/380V 1.5(6)A" /></Form.Item></Col>
            <Col span={8}><Form.Item name="manufacturer" label="厂家"><Input /></Form.Item></Col>
            <Col span={8}><Form.Item name="model" label="型号"><Input /></Form.Item></Col>
          </Row>
          <div className="meter-form-section"><ScanOutlined /> 计量与读数</div>
          <Alert type="info" showIcon style={{ marginBottom: 12 }}
            message="按表盘填写整数位和小数位。小数点错一位，读数会相差 10 倍。" />
          <Row gutter={16}>
            <Col span={6}><Form.Item name="multiplier" label="倍率" tooltip="经互感器的电表、大口径水表读数要乘这个系数"><InputNumber min={0.001} max={100000} precision={3} style={{ width: '100%' }} /></Form.Item></Col>
            <Col span={6}><Form.Item name="integerDigits" label="整数位"><InputNumber min={1} max={10} precision={0} style={{ width: '100%' }} /></Form.Item></Col>
            <Col span={6}><Form.Item name="decimalDigits" label="小数位" tooltip="电表液晶屏通常 6 位整数 + 2 位小数"><InputNumber min={0} max={4} precision={0} style={{ width: '100%' }} /></Form.Item></Col>
            <Col span={6}><Form.Item name="unit" label="计量单位"><Input placeholder="m³ / kWh" /></Form.Item></Col>
          </Row>

          <div className="meter-form-section"><EnvironmentOutlined /> 位置与使用人</div>
          <Row gutter={16}>
            <Col span={8}><Form.Item name="communityId" label="所属小区"><Select allowClear showSearch optionFilterProp="label" options={communityOptions} placeholder="选择小区" /></Form.Item></Col>
            <Col span={16}><Form.Item name="installAddress" label="安装地点"><Input placeholder="如 3号楼1单元水表井 / 负一层电表箱3号柜" maxLength={255} /></Form.Item></Col>
            <Col span={8}><Form.Item name="ownerName" label="使用人"><Input /></Form.Item></Col>
            <Col span={8}><Form.Item name="ownerPhone" label="使用人电话"><Input /></Form.Item></Col>
            <Col span={8}>
              <Form.Item label="现场定位">
                <Button block icon={<EnvironmentOutlined />} onClick={locate}>用当前位置填充经纬度</Button>
              </Form.Item>
            </Col>
            <Col span={24}>
              <Form.Item
                label="经纬度（GCJ-02）"
                tooltip="微信/高德使用 GCJ-02；后台浏览器定位已自动转换。也可从高德坐标拾取器复制"
                extra="不填也能抄表；填了后台可直接导航到表位"
              >
                <Space.Compact style={{ width: '100%' }}>
                  <Form.Item name="longitude" noStyle><InputNumber placeholder="经度，如 121.3921" precision={7} style={{ width: '50%' }} /></Form.Item>
                  <Form.Item name="latitude" noStyle><InputNumber placeholder="纬度，如 31.0865" precision={7} style={{ width: '50%' }} /></Form.Item>
                </Space.Compact>
              </Form.Item>
            </Col>
          </Row>

          <div className="meter-form-section"><WalletOutlined /> 计费</div>
          <Row gutter={16}>
            <Col span={6}><Form.Item name="unitPriceYuan" label="单价（元 / 单位）"><InputNumber min={0} max={10000} precision={2} style={{ width: '100%' }} suffix="元" /></Form.Item></Col>
            <Col span={6}><Form.Item name="billingEnabled" label="自动生成应收" valuePropName="checked" tooltip="关掉后仍可抄表留痕，只是不生成账单"><Switch checkedChildren="生成" unCheckedChildren="只抄表" /></Form.Item></Col>
            <Col span={6}><Form.Item name="initialReading" label="期初底数" tooltip="第一次抄表用它算用量；没填则第一次只记录读数"><InputNumber min={0} precision={3} style={{ width: '100%' }} /></Form.Item></Col>
            <Col span={6}><Form.Item name="initialReadingAt" label="期初日期"><DatePicker style={{ width: '100%' }} /></Form.Item></Col>
          </Row>

          <div className="meter-form-section"><CameraOutlined /> 备注与照片</div>
          <Row gutter={16}>
            <Col span={24}><Form.Item name="remark" label="备注"><Input.TextArea rows={2} maxLength={2000} /></Form.Item></Col>
            <Col span={24}>
              <Form.Item name="photoUrls" label="表具照片" extra="支持点击、拖拽、Ctrl+V 粘贴；建议拍清表号、铭牌和读数窗口">
                <PhotoUpload max={1} />
              </Form.Item>
            </Col>
          </Row>
        </Form>
      </Modal>

      <Drawer
        open={!!review}
        width={960}
        rootClassName="meter-sheet meter-audit"
        footer={review && (
          <div className="meter-foot">
            {canEdit && reviewEditing && review.status !== 'void' && (
              <Popconfirm okButtonProps={{ danger: true }} okText="确认作废" cancelText="取消" title="作废这条抄表记录？" description="只能作废最近一次抄表，账单会一并作废。" onConfirm={() => void voidReading()}>
                <Button danger icon={<DeleteOutlined />} disabled={reviewBusy}>作废</Button>
              </Popconfirm>
            )}
            <Button className="meter-return" disabled={reviewBusy} onClick={() => setReview(null)}>{detail ? '返回档案' : '关闭'}</Button>
            {canEdit && reviewEditing && review.status !== 'void' && (
              <Button type="primary" icon={<CheckOutlined />} loading={reviewBusy} onClick={() => void saveReview()} disabled={review.chargeStatus === 'paid'}>
                {review.status === 'pending' ? '确认复核' : '保存修正'}
              </Button>
            )}
            {canEdit && review.status === 'confirmed' && !reviewEditing && (
              <Button icon={<EditOutlined />} disabled={review.chargeStatus === 'paid'} onClick={() => setReviewEditing(true)}>修正读数</Button>
            )}
          </div>
        )}
        title={review ? `${review.status === 'pending' ? '复核抄表' : '抄表详情'} · ${review.meterNo}` : '抄表详情'}
        onClose={() => { if (!reviewBusy) setReview(null); }}
        extra={review ? (review.chargeStatus ? <ChargeTag status={review.chargeStatus} /> : <Tag>未计费</Tag>) : null}
      >
        {review && (
          <div className="meter-review">
            <div className="meter-review-photo">
              <div className="meter-group">
                <strong><CameraOutlined /> 现场原图</strong>
                {review.photoUrl && <Space size={4}>
                  {review.roi && <Button aria-label="显示识别框" title={showBox ? '隐藏识别框' : '显示识别框'} aria-pressed={showBox} type={showBox ? 'primary' : 'default'} icon={<ScanOutlined />} onClick={() => setShowBox(!showBox)} />}
                  <Button aria-label="放大原图" title="放大原图" icon={<FullscreenOutlined />} onClick={() => setPreviewOpen(true)} />
                </Space>}
              </div>
              {review.photoUrl
                ? (
                  <div className="meter-photo-scroll">
                    <div className="meter-review-frame">
                      <Image alt="本次抄表原图" preview={{ visible: previewOpen, onVisibleChange: setPreviewOpen }} src={imageSrc(review.photoUrl)} style={{ width: '100%', borderRadius: 8 }} />
                      {review.roi && showBox && (
                        <span
                          className="meter-roi"
                          style={{
                            left: `${review.roi.x * 100}%`,
                            top: `${review.roi.y * 100}%`,
                            width: `${review.roi.w * 100}%`,
                            height: `${review.roi.h * 100}%`,
                          }}
                        />
                      )}
                    </div>
                  </div>
                )
                : <div className="meter-review-no-photo">这条记录没有原图（人工补录）</div>}
              {review.photoUrl && <div className="meter-review-hint">点击原图放大{review.roi && showBox ? ' · 红框标出识别区域' : ''}</div>}
            </div>
            <div className="meter-review-side">
              <div className="meter-group">
                <strong className="meter-id" title={review.meterName || review.meterNo}>{review.meterName || review.meterNo}</strong>
                <Tag color={review.status === 'pending' ? 'orange' : review.status === 'confirmed' ? 'green' : 'default'}>
                  {METER_READING_STATUS_LABELS[review.status]}
                </Tag>
              </div>
              <div className="meter-byline"><ClockCircleOutlined /> {timeText(review.readAt)} <UserOutlined /> {review.operatorName || '—'}</div>
              <div className="meter-compare">
                <span>上次读数<b>{review.previousValue ?? '—'}</b></span>
                <span>本次读数<b>{review.readingValueText}</b></span>
                <span>记录用量（{review.unit}）<b>{review.usageValue ?? '首次'}</b></span>
              </div>
              {!!review.anomalyLabels?.length && <Alert type="warning" showIcon message={review.anomalyLabels.join(' · ')} />}
              {review.chargeStatus === 'paid' && <Alert type="info" showIcon message="账单已收款，修正读数前请先处理收款。" />}
              {canEdit && reviewEditing && review.status !== 'void' && (
                <div className="meter-review-edit">
                  <label htmlFor="meter-review-value" className="meter-review-label">核对后的读数 *</label>
                  <InputNumber ref={reviewInput} id="meter-review-value" aria-invalid={!!reviewValueError} aria-describedby="meter-review-value-error" status={reviewValueError ? 'error' : undefined} value={reviewValue} onChange={(value) => { setReviewValue(value); setReviewValueError(''); }} precision={3} min={0} style={{ width: '100%' }} suffix={review.unit} disabled={reviewBusy || review.chargeStatus === 'paid'} />
                  {reviewValueError && <div id="meter-review-value-error" role="alert" style={{ color: '#b42332' }}>{reviewValueError}</div>}
                  {review.status === 'pending' && <>
                    <label htmlFor="meter-review-price" className="meter-review-label">本次单价（元 / {review.unit}） *</label>
                    <InputNumber ref={reviewPriceInput} id="meter-review-price" value={reviewPrice} min={0} max={10000} precision={2} disabled={reviewBusy} status={reviewPriceError ? 'error' : undefined} aria-invalid={!!reviewPriceError} aria-describedby="meter-review-price-error" onChange={value => { setReviewPrice(value); setReviewPriceError(''); }} style={{width:'100%'}} />
                    {reviewPriceError && <div id="meter-review-price-error" role="alert" style={{color:'#b42332'}}>{reviewPriceError}</div>}
                    <Text type="secondary">只用于本次算账，不修改仪表档案单价。</Text>
                  </>}
                  <label htmlFor="meter-review-note" className="meter-review-label">复核备注</label>
                  <Input.TextArea id="meter-review-note" disabled={reviewBusy} rows={2} value={reviewNote} onChange={(e) => setReviewNote(e.target.value)} placeholder="改数原因、现场情况" />
                </div>
              )}
              <div className="meter-group"><strong><ScanOutlined /> 识别与计费</strong></div>
              <Descriptions size="small" column={1} bordered styles={{ label: { width: 92, whiteSpace: 'nowrap' } }}>
                <Descriptions.Item label="识别">
                  {confidenceText(review.ocrConfidence)} · {review.ocrProvider === 'sidecar' ? '本地 OCR' : review.ocrProvider === 'llm' ? '大模型' : '人工/无'}
                  {review.ocrMeterNo && <div className="meter-id" title={review.ocrMeterNo}>识别表号 {review.ocrMeterNo}</div>}
                  {review.orientation ? ` · 自动旋转 ${review.orientation}°` : ''}
                </Descriptions.Item>
                <Descriptions.Item label="定位来源">{captureLocationLabel(review.captureEvidence)}</Descriptions.Item>
                <Descriptions.Item label="照片拍摄时间">{captureTimeLabel(review.captureEvidence)}</Descriptions.Item>
                <Descriptions.Item label="本次计费单价">¥{money(review.billingUnitPriceCents)} / {review.unit}</Descriptions.Item>
                <Descriptions.Item label="GPS">
                  {review.latitude === null || review.longitude === null ? '未记录' : <Button icon={<EnvironmentOutlined />} shape="circle" aria-label="查看本次抄表定位" title="在地图上查看本次抄表位置" style={{ minWidth: 44, height: 44 }} onClick={() => setLocationReading(review)} />}
                </Descriptions.Item>
                <Descriptions.Item label="账单">
                  {review.receivableCents === null ? '未生成' : `应收 ¥${money(review.receivableCents)} / 已收 ¥${money(review.paidCents)}`}
                </Descriptions.Item>
                <Descriptions.Item label="备注">{review.note || '—'}</Descriptions.Item>
                {review.reviewNote && <Descriptions.Item label="复核备注">{review.reviewNote}</Descriptions.Item>}
              </Descriptions>

              {review.ocrText && (
                <details className="meter-ocr-text">
                  <summary>查看识别原始数据（排障用）</summary>
                  <pre>{review.ocrText}</pre>
                </details>
              )}

            </div>
          </div>
        )}
      </Drawer>

      <ReadingLocationMap reading={locationReading} onClose={() => setLocationReading(null)} />

      <Drawer
        rootClassName="meter-sheet meter-sample"
        footer={<div className="meter-foot"><Button className="meter-return" onClick={() => setSamplePreview(null)}>关闭</Button></div>}
        open={!!samplePreview}
        width={760}
        title={samplePreview ? `识别纠错样本 · ${samplePreview.meterNo}` : '识别纠错样本'}
        onClose={() => setSamplePreview(null)}
      >
        {samplePreview && (
          <div className="meter-review">
            <div className="meter-review-photo">
              {samplePreview.photoUrl ? (
                <div className="meter-photo-scroll"><div className="meter-review-frame">
                  <Image alt="纠错样本原图" src={imageSrc(samplePreview.photoUrl)} style={{ width: '100%', borderRadius: 8 }} />
                  {samplePreview.roi && (
                    <span
                      className="meter-roi"
                      style={{
                        left: `${samplePreview.roi.x * 100}%`,
                        top: `${samplePreview.roi.y * 100}%`,
                        width: `${samplePreview.roi.w * 100}%`,
                        height: `${samplePreview.roi.h * 100}%`,
                      }}
                    />
                  )}
                </div></div>
              ) : <div className="meter-review-no-photo">没有原图</div>}
              <div className="meter-review-hint">{samplePreview.photoUrl ? '点击原图放大核对。' : ''}加入训练集后，线上识别结果不会立即改变。</div>
            </div>
            <div className="meter-review-side">
              <strong className="meter-id" title={samplePreview.meterName || undefined}>{samplePreview.meterName || '未命名仪表'}</strong>
              <div className="meter-id" title={samplePreview.meterNo}>表号　{samplePreview.meterNo}</div>
              <div className="meter-compare">
                <span>初始识别<b>{samplePreview.predictedValue ?? '—'}</b></span>
                <span>人工纠正<b>{samplePreview.correctedValue ?? '—'}</b></span>
              </div>
              <Descriptions size="small" column={1} bordered>
                <Descriptions.Item label="位数">{samplePreview.integerDigits} 位整数 + {samplePreview.decimalDigits} 位小数</Descriptions.Item>
                <Descriptions.Item label="置信度 / 方向">{samplePreview.confidence ?? '—'}% / {samplePreview.orientation}°</Descriptions.Item>
                <Descriptions.Item label="状态"><Tag color={SAMPLE_STATUS[samplePreview.status]?.color}>{SAMPLE_STATUS[samplePreview.status]?.label || samplePreview.status}</Tag></Descriptions.Item>
                <Descriptions.Item label="纠正时间">{timeText(samplePreview.correctedAt)}</Descriptions.Item>
              </Descriptions>
              {samplePreview.ocrText && <details className="meter-ocr-text">
                <summary>查看识别原始数据（排障用）</summary>
                <pre className="meter-ocr-raw">{samplePreview.ocrText}</pre>
              </details>}
            </div>
          </div>
        )}
      </Drawer>

      <Drawer
        open={!review && (!!detail || detailLoading)}
        rootClassName="meter-sheet meter-archive"
        width={760}
        title={detail ? `仪表详情 · ${detail.meter.meterNo}` : '仪表详情'}
        onClose={() => { ++detailRequest.current; setDetail(null); setDetailLoading(false); }}
      >
        {detailLoading && <div className="meter-detail-loading">加载中…</div>}
        {detail && (
          <div className="meter-detail">
            <div className="meter-detail-head">
              <div>
                <TypeTag type={detail.meter.meterType} />
                <span className="meter-detail-no">{detail.meter.meterNo}</span>
                {detail.meter.status === 'active' ? <Tag color="green">启用</Tag> : <Tag>停用</Tag>}
              </div>
              <Space>
                <Button aria-label="表二维码" title="表二维码" icon={<QrcodeOutlined />} onClick={() => void openQr(detail.meter)} />
                <Button aria-label="导航到表位" title="导航到表位" icon={<EnvironmentOutlined />} onClick={() => openMap(detail.meter)} disabled={detail.meter.latitude === null || detail.meter.longitude === null} />
                {canEdit && <Button aria-label="编辑仪表" title="编辑仪表" icon={<EditOutlined />} onClick={() => { setDetail(null); openEdit(detail.meter); }} />}
              </Space>
            </div>
            <div className="meter-profile">
              {detail.meter.photoUrl && <Image alt="仪表档案照片" src={imageSrc(detail.meter.photoUrl)} width={88} height={88} style={{ borderRadius: 10, objectFit: 'cover' }} />}
              <div><strong className="meter-id" title={detail.meter.name || undefined}>{detail.meter.name || '未命名仪表'}</strong>
                <div><EnvironmentOutlined /> {[detail.meter.communityName, detail.meter.installAddress].filter(Boolean).join(' · ') || '未登记地点'}</div>
              </div>
              <div>上次读数 <small>{detail.meter.unit}</small><b>{detail.meter.lastReadingValueText || '—'}</b></div>
            </div>
            <div className="meter-compare">
              <span><HistoryOutlined /> 累计抄表（次）<b>{detail.stats.readingCount}</b></span>
              <span><LineChartOutlined /> 本年用量（{detail.meter.unit}）<b>{detail.stats.yearUsage}</b></span>
              <span><WalletOutlined /> 待收（元）<b>{money(detail.stats.unpaidCents)}</b></span>
            </div>
            <div className="meter-group"><strong><UserOutlined /> 使用人与表计参数</strong></div>
            <Descriptions size="small" column={{ xs: 1, sm: 2 }} bordered className="meter-detail-desc">
              <Descriptions.Item label="使用人">{detail.meter.ownerName || '—'}</Descriptions.Item>
              <Descriptions.Item label="电话">{detail.meter.ownerPhone || '—'}</Descriptions.Item>
              <Descriptions.Item label="单价">¥{money(detail.meter.unitPriceCents)} / {detail.meter.unit}</Descriptions.Item>
              <Descriptions.Item label="倍率">{detail.meter.multiplier}</Descriptions.Item>
              <Descriptions.Item label="位数">{detail.meter.integerDigits} 位整数 + {detail.meter.decimalDigits} 位小数</Descriptions.Item>
              <Descriptions.Item label="经纬度" span={2}>{detail.meter.latitude === null ? '未记录' : `${detail.meter.longitude}, ${detail.meter.latitude}`}</Descriptions.Item>
              <Descriptions.Item label="备注" span={2}>{detail.meter.remark || '—'}</Descriptions.Item>
            </Descriptions>
            <div className="meter-group">
              <strong><HistoryOutlined /> 最近抄表（{detail.readings.length} 条）</strong>
              <Button aria-pressed={pendingOnly} type={pendingOnly ? 'primary' : 'default'} onClick={() => { setPendingOnly(!pendingOnly); setHistoryPage(1); }}>只看待复核</Button>
            </div>
            <Table
              rowKey="id"
              size="small"
              pagination={{ current: historyPage, pageSize: historySize, showSizeChanger: true,
                pageSizeOptions: [10, 50, 100], hideOnSinglePage: detail.readings.length <= 10,
                onChange: (page, size) => { setHistoryPage(historySize === size ? page : 1); setHistorySize(size); } }}
              key={String(pendingOnly)}
              scroll={{ x: 610 }}
              dataSource={pendingOnly ? detail.readings.filter(row => row.status === 'pending') : detail.readings}
              columns={[
                { title: '时间', dataIndex: 'readAt', width: 140, render: (value: string) => timeText(value) },
                { title: '读数', dataIndex: 'readingValueText', width: 100 },
                { title: '用量', dataIndex: 'usageValue', width: 90, render: (value: number | null) => (value === null ? '首次' : value) },
                { title: '状态', dataIndex: 'status', width: 80, render: (value: string) => (value === 'pending' ? '待复核' : value === 'confirmed' ? '已复核' : '已作废') },
                { title: '原图', dataIndex: 'photoUrl', width: 70, render: (value: string) => (value ? <Image src={imageSrc(value)} width={38} height={38} style={{ objectFit: 'cover' }} /> : '—') },
                { title: '核对', key: 'review', fixed: 'right', width: 68, render: (_, row: MeterReadingRow) => (
                  <Button aria-label={`查看抄表记录 ${row.readingValueText}`} title={row.status === 'pending' && canEdit ? '复核' : '查看详情'}
                    icon={row.status === 'pending' && canEdit ? <ScanOutlined /> : <EyeOutlined />} onClick={() => openReview(row)} />
                ) },
              ]}
            />
          </div>
        )}
      </Drawer>

      <Modal centered rootClassName="meter-dialog"
        open={!!payTarget}
        title={payTarget ? `登记收款 · ${payTarget.meterNo} · ${payTarget.period}` : '登记收款'}
        onCancel={() => { if (!payBusy) setPayTarget(null); }}
        closable={!payBusy}
        maskClosable={false} cancelButtonProps={{ disabled: payBusy }}
        onOk={() => void submitPay()}
        confirmLoading={payBusy}
        okText={payPending ? "查询 / 重试本次登记" : "确认登记收款"}
        cancelText="取消"
        forceRender
      >
        {payTarget && (
          <Form form={payForm} layout="vertical" disabled={payBusy || payPending}>
            <div className="meter-charge-totals">
              <span>应收 <b>¥{money(payTarget.receivableCents)}</b></span>
              <span>已收 <b className="is-ok">¥{money(payTarget.paidCents)}</b></span>
              <span>待收 <b className="is-warn">¥{money(payTarget.outstandingCents)}</b></span>
            </div>
            {payPending && <Alert type="warning" showIcon message="本次登记结果待确认，请按原资料查询或重试；同一笔不会重复入账。" />}
            <Typography.Paragraph className="meter-payment-note">仅登记已收到的款项，不会发起微信或支付宝扣款。</Typography.Paragraph>
            <Form.Item name="amount" label="本次收款（元）" rules={[{ required: true, message: '请填收款金额' }, { type: 'number', min: 0.01, max: Math.min(payTarget.outstandingCents / 100, 1000000), message: '金额须大于0，且不能超过待收金额或100万元' }]}>
              <InputNumber min={0.01} max={payTarget.outstandingCents / 100} precision={2} style={{ width: '100%' }} suffix="元" />
            </Form.Item>
            <Form.Item name="method" label="收款方式" rules={[{ required: true, message: '请选择收款方式' }]}><PaymentMethods disabled={payBusy || payPending} /></Form.Item>
            <Form.Item name="receiptNo" label="票据号"><Input maxLength={60} placeholder="可空" /></Form.Item>
            <Form.Item name="note" label="备注"><Input.TextArea rows={2} maxLength={500} /></Form.Item>
          </Form>
        )}
      </Modal>

      <Modal centered rootClassName="meter-dialog"
        open={!!adjustTarget}
        maskClosable={false} closable={!adjustBusy} keyboard={!adjustBusy} cancelButtonProps={{ disabled: adjustBusy }}
        title={adjustTarget ? `调整应收 · ${adjustTarget.meterNo} · ${adjustTarget.period}` : '调整应收'}
        onCancel={() => setAdjustTarget(null)}
        onOk={() => void submitAdjust()}
        confirmLoading={adjustBusy}
        okText="保存"
        forceRender
      >
        {adjustTarget && (
          <Form form={adjustForm} name="meter-charge-adjust" layout="vertical" disabled={adjustBusy}>
            <Alert type="info" showIcon message={`当前应收 ¥${money(adjustTarget.receivableCents)}；调整金额填负数表示减免。`} />
            <Form.Item name="unitPriceYuan" label={`本次单价（元 / ${adjustTarget.unit}）`} rules={[{ required: true, message: '请填写本次单价' }, {type:'number',min:0,max:10000,message:'单价应为 0 至 10000 元'}]} extra={adjustTarget.paidCents > 0 ? '已有收款，单价不可修改' : '按本次用量重新算账，不修改仪表档案或其他账单。'}><InputNumber min={0} max={10000} precision={2} disabled={adjustBusy || adjustTarget.paidCents > 0} style={{width:'100%'}} /></Form.Item>
            <Form.Item noStyle shouldUpdate>{() => { const price=adjustForm.getFieldValue('unitPriceYuan'), adjustment=adjustForm.getFieldValue('adjustment'); return <p className="meter-calculation">本次用量 {adjustTarget.usageValue} {adjustTarget.unit} × ¥{price ?? '—'} + 调整 ¥{adjustment ?? '—'} = 应收 ¥{typeof price === 'number' && typeof adjustment === 'number' ? ((Math.round(adjustTarget.usageValue * Math.round(price * 100)) + Math.round(adjustment * 100)) / 100).toFixed(2) : '—'}</p>; }}</Form.Item>
            <Form.Item name="adjustment" label="调整金额（元）" rules={[{ required: true, message: "请填写调整金额" }]}><InputNumber precision={2} style={{ width: '100%' }} suffix="元" /></Form.Item>
            <Form.Item name="note" label="调整原因" rules={[{ required: true, whitespace: true, message: '请写清减免/补收原因' }]}><Input.TextArea rows={2} maxLength={500} /></Form.Item>
          </Form>
        )}
      </Modal>

      <Modal centered rootClassName="meter-dialog"
        open={!!qr}
        title={qr ? `表二维码 · ${qr.meterNo}` : '表二维码'}
        footer={qr && <>
          <Button onClick={() => setQr(null)}>关闭</Button>
            <Button type="primary"
              icon={<DownloadOutlined />}
              onClick={() => {
                const link = document.createElement('a');
                link.href = qr.labelDataUrl;
                link.download = meterQrFilename(qr);
                link.click();
              }}
            >
              下载二维码
            </Button>
        </>}
        onCancel={() => setQr(null)}
        width={420}
      >
        {qr && (
          <div className="meter-qr">
            <img src={qr.labelDataUrl} alt={`${qr.meterTypeLabel} ${qr.meterNo}，名称 ${qr.name || '未填写'}，安装地点 ${qr.installAddress || '未填写'} 的设备二维码标签`} />
            <p>用微信扫一扫打开员工小程序，进入这块表的抄表页。请使用有抄表权限的员工账号。</p>
            <p>设备码 <Text code>{qr.shortCode}</Text>，二维码下方已附表号、名称、安装地点，便于现场核对。</p>
          </div>
        )}
      </Modal>
    </div>
  );
}
