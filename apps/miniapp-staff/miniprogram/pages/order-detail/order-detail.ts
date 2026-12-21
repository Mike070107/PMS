import { chooseRepairMedia } from '@pms/miniapp-ui';
import { address, ai, repairs, upload } from '@pms/api-client';
import { completionMediaState } from '../../utils/completion-media';
import { isVideoUrl, MAX_REPAIR_IMAGES, MAX_REPAIR_VIDEOS, MAX_REPAIR_VIDEO_SECONDS } from '@pms/shared-types';
import type { PublicRepairType } from '@pms/api-client/src/endpoints/repairs';
import { getSession } from '../../utils/session';
import { askOrderSubscribe } from '../../utils/unread';
import { markPoolTabTapped, rememberPoolMode } from '../../utils/tabbar';
import { goBack, swipeBackHandlers } from '../../utils/navigation';
import { customNavLayout, type CustomNavLayout } from '../../utils/custom-nav';
import {
  buildTimeline,
  createHoldToTalk,
  missingMaterialsText,
  speechErrorTip,
  statusLabel,
  type HoldToTalk,
  type TimelineRow,
} from '@pms/miniapp-ui';
import {
  formatDateTimeCn,
  type BuildingRepairHistoryItem,
  REPAIR_TYPE_LABELS,
  stayDaysText,
  stayTone,
  stayDays,
  workOrderStatusText,
  WorkOrderStatus,
  type WorkOrderStockOption,
  type WorkOrderStockWarehouse,
  type WorkOrderDetail,
  type WorkOrderMaterialUsageView,
} from '@pms/shared-types';
import { guideHandlers } from '../../utils/guide';
import { loadAddressBook } from '../../utils/address-picker';
import { appendCompletionOriginal, completionSummaryPreferenceKey, readCompletionSummaryPreference, writeCompletionSummaryPreference } from '../../utils/completion-summary';

type CompletionSummaryResult = Awaited<ReturnType<typeof ai.completionSummary>>;
interface CompletionSummaryCandidate {
  before: string;
  text: string;
  original: string;
  result?: CompletionSummaryResult;
}

interface PickedPlace {
  communityId: number;
  communityName: string;
  buildingId: number | null;
  buildingText: string;
  houseId: number | null;
  roomNo: string;
  fullText: string;
  isPublicArea: boolean;
  spotName?: string;
}

/**
 * 「维修结果」那张卡：维修工提交完工时填的东西，办公室和业主要能看到。
 * 原来这一屏只画了报修信息 + 进度，完工填的故障位置、用料、收费、完修时间
 * 一个都没渲染 —— 单子到了「待验收」，点进去还是和没修一样，验收的人无从判断。
 */
interface ResultRow {
  label: string;
  value: string;
}

interface BuildingHistoryRow extends BuildingRepairHistoryItem {
  createdAtText: string;
  statusText: string;
  typeLabel: string;
}

/**
 * 「添加用料」的一行。
 *
 * materialId 有值 = 从某个仓的库存里选的（warehouseId 记着是哪个），完工时按它扣库存、记出库流水；
 * 只有 name = 现场手填（仓里根本没有这东西），这种只能走缺料登记让办公室去采购。
 * stockQty 是选中那一刻的可用量，用来判断「够不够」——不够的行也允许留着，
 * 提交时会被拦下并提示改走缺料登记。
 */
interface MaterialRow {
  materialId: number | null;
  name: string;
  /** SKU 规格单独保存，卡片首行按「名称 · 规格」展示；提交时再与名称合并 */
  spec: string;
  qty: string;
  unit: string;
  photoUrl: string;
  /** 这条 SKU 的全部实物照片；点开大图要给整组才能左右滑 */
  photoUrls: string[];
  code: string;
  /** 选中那一刻所在仓的可用量；手填的行为 -1（= 仓里没有这个 SKU） */
  stockQty: number;
  reserved?: boolean;
  /** 从哪个仓领的（完工时按它扣库存）。手填的行为 null。
      必须一行一个：选料途中切过仓库，整单共用一个 warehouseId 就会扣错仓。 */
  warehouseId: number | null;
  /** 卡片上直接告诉维修工这份库存来自哪个仓，避免只看到一个孤零零的数量 */
  warehouseName: string;
  /** 这一项的备注（「原件锈死一并换掉」），会原样印到养护单背面的备注格 */
  note: string;
  /** 下面几个由 setMaterialRows 算好 —— wxml 里调不了函数 */
  hintText: string;
  hintShort: boolean;
  /** 这一行会进采购申请（无库存 / 不够 / 材料库里没有），卡片上打「申购」标 */
  purchase: boolean;
  /** 手填名称时从材料库匹配到的候选（最多 3 条），点一下直接换成 SKU 行 */
  suggestions: SkuSuggestion[];
}

interface SkuSuggestion {
  materialId: number;
  name: string;
  spec: string;
  unit: string;
  qty: number;
}

/**
 * 完工小结的语音识别。走微信官方「同声传译」插件（只支持普通话），
 * 插件没装时 speechManager 一直是 null，「按住说话」整个按钮不显示，打字照常可用。
 */
let speechManager: any = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  speechManager = requirePlugin('WechatSI').getRecordRecognitionManager();
} catch {
  speechManager = null;
}

/** 按住说话的按压状态机，bindSpeech() 里创建；插件不可用时一直是 null */
let hold: HoldToTalk | null = null;

/** 数量默认 1：缺料十有八九就是缺一个，让人少点一下 */
const DEFAULT_QTY = '1';
const MAX_QTY = 999;

/** 语音转文字追加到已有内容后面，保留维修工已经手工改过的字。 */
function appendSpeech(existing: string, spoken: string, separator = '；'): string {
  const before = existing.trim().replace(/[，,；;。]+$/, '');
  const after = spoken.trim();
  if (!before) return after;
  if (!after || before.includes(after)) return before;
  return `${before}${separator}${after}`;
}

// 撤回目标状态一律由后端 /rollback-preview 给出。
// 端上硬编码「维修中 → 已派单」在旁路节点上必错：维修中也可能来自主动认领、
// 等待材料接回，弹窗上写的和真正发生的事对不上（2026-09-03 改造）。

const compareStockOptionName = (a: WorkOrderStockOption, b: WorkOrderStockOption) =>
  a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' })
  || (a.spec || '').localeCompare(b.spec || '', 'zh-Hans-CN', { numeric: true, sensitivity: 'base' })
  || a.code.localeCompare(b.code, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });

const emptyMaterialRow = (): MaterialRow => ({
  materialId: null,
  name: '',
  spec: '',
  qty: DEFAULT_QTY,
  unit: '',
  photoUrl: '',
  photoUrls: [],
  code: '',
  stockQty: -1,
  warehouseId: null,
  warehouseName: '',
  note: '',
  hintText: '',
  hintShort: false,
  purchase: false,
  suggestions: [],
});

/**
 * 每行的库存提示：够 / 不够 / 材料库里没有，直接写成一句话贴在行里。
 * 2026-09-05 Mike：库存为 0 或材料库里没有的，就是「加入采购申请」，话要说成这个，
 * 不再说「走缺料登记」—— 维修工不知道那是同一件事。
 */
function decorateRow(row: MaterialRow): MaterialRow {
  const need = Number(row.qty) || 0;
  if (!row.materialId) {
    return row.name
      ? { ...row, purchase: true, hintText: '材料库里没有 · 提交后进采购申请；没实物可以不拍照，办公室后台补图建档', hintShort: true }
      : { ...row, purchase: false, hintText: '', hintShort: false };
  }
  if (!row.warehouseId) {
    return { ...row, purchase: true, hintText: '无可用仓库 · 提交采购申请', hintShort: true };
  }
  const warehouse = row.warehouseName || '所选仓库';
  if (row.stockQty <= 0) {
    return { ...row, purchase: true, hintText: `${warehouse} · 库存 0 · 提交后加入采购申请`, hintShort: true };
  }
  if (need > row.stockQty) {
    const short = Number((need - row.stockQty).toFixed(2));
    return {
      ...row,
      purchase: true,
      hintText: `${warehouse} · 只剩 ${row.stockQty}${row.unit}，缺 ${short}${row.unit} 加入采购申请`,
      hintShort: true,
    };
  }
  return { ...row, purchase: false, hintText: `${warehouse} · ${row.reserved ? '已锁定' : '可用'} ${row.stockQty}${row.unit}`, hintShort: false };
}

/** 表单行 → 提交用的数组（去空行、数量转数字）。name 是「名称 型号」拼好的展示名（养护单印它），plainName / spec 分开给采购申请 */
function collectRows(rows: MaterialRow[]) {
  return rows
    .map((row) => ({
      materialId: row.materialId ?? undefined,
      name: [row.name.trim(), row.spec.trim()].filter(Boolean).join(' '),
      plainName: row.name.trim(),
      spec: row.spec.trim() || undefined,
      qty: Number(row.qty),
      unit: row.unit || undefined,
      stockQty: row.stockQty,
      warehouseId: row.warehouseId ?? undefined,
      note: row.note?.trim() || undefined,
      // 样本照片只有申购新材料的手填行才有；SKU 行的 photoUrls 是材料库的图，不往采购申请里塞
      photoUrls: row.materialId ? undefined : (row.photoUrls || []).filter(Boolean).slice(0, 3),
    }))
    .filter((row) => row.name);
}

type CollectedMaterialRow = ReturnType<typeof collectRows>[number];

/**
 * 一行可能同时包含「现有库存」和「缺口」：例如要 5 个、仓里只有 2 个，
 * 就领用 2 个并提报缺 3 个。这里统一拆开，按钮文案和提交载荷使用同一口径。
 */
function splitMaterialRows(rows: CollectedMaterialRow[]) {
  const used: CollectedMaterialRow[] = [];
  const missing: CollectedMaterialRow[] = [];
  rows.forEach((row) => {
    if (!Number.isFinite(row.qty) || row.qty <= 0) return;
    const available =
      row.materialId && row.warehouseId && row.stockQty > 0
        ? Math.min(row.qty, row.stockQty)
        : 0;
    if (available > 0) used.push({ ...row, qty: available });
    const shortQty = Number((row.qty - available).toFixed(2));
    if (shortQty > 0) missing.push({ ...row, qty: shortQty });
  });
  return { used, missing };
}

interface PageData {
  /** 指导层：说明文字默认收起，见 utils/guide.ts */
  guide: boolean;
  /** 自定义导航按胶囊位置排（右侧留白 / 顶边 / 高度），见 utils/custom-nav.ts */
  nav: CustomNavLayout;
  id: string;
  detail: WorkOrderDetail | null;
  currentStatusText: string;
  typeLabel: string;
  createdAtText: string;
  /** 从业主提交那刻算起的停留天数，工单池里最该被看见的信息 */
  stayText: string;
  stayTone: string;
  /** 「报修时间」那一行日期后面的小标：「已等 3 天」 */
  stayBadge: string;
  /** 报修时说了「急修」，或压了 7 天以上：标题前挂「紧急」标签 */
  urgent: boolean;
  timeline: TimelineRow[];
  canAccept: boolean;
  canComplete: boolean;
  /** 缺料登记只在「维修中」开放：还没接单先接单，等待材料的单已经在池子里了 */
  canNeedMaterial: boolean;
  canAddProgress: boolean;
  canTransfer: boolean;
  canRedispatch: boolean;
  canRollback: boolean;
  /** 作废工单：「作废工单」那一格勾中且单子还没作废 */
  canVoid: boolean;
  /** 办公室能不能催这单（派单台那格权限，且单子还没结束） */
  canUrge: boolean;
  /** 未接单前允许办公室在员工端修正报修信息 */
  canEditIntake: boolean;
  editPickerOpen: boolean;
  completePickerOpen: boolean;
  completePlaceError: string;
  editBookLoading: boolean;
  editCommunityId: number | null;
  editBuildingId: number | null;
  editHouseId: number | null;
  editPlaceText: string;
  editShowSpot: boolean;
  editSpotText: string;
  editContent: string;
  editContactName: string;
  editContactPhone: string;
  editTypeIndex: number;
  editTypeLabels: string[];
  editTypeOptions: Array<{ value: string; label: string }>;
  editUrgent: boolean;
  editReason: string;
  /** page-container 关过一次后要 show 假→真一次才会再拦返回，用这个脉冲一下 */
  overlayPulse: boolean;
  voidNote: string;
  /** 作废前必须勾的确认：退回用料、从统计里排除 */
  voidConfirmed: boolean;
  /** 以下几项全部来自后端撤回预览，端上不做推导 */
  rollbackTargetText: string;
  rollbackLoading: boolean;
  rollbackBlocked: boolean;
  rollbackBlockedReason: string;
  rollbackActionLabel: string;
  /** 「本次完工扣的 3 项材料将退回 A 仓」这类后果，一行一条 */
  rollbackImpacts: string[];
  /** 已提报的缺料清单，等待材料时给接单的人看 */
  missingText: string;
  acceptText: string;
  /** 底部弹出的表单：'' 关闭 / material 缺料登记 / complete 完工提交 */
  panel: string;
  /** 进度默认只露最新一条，点开看全部。倒序，第 0 条就是最新的 */
  timelineOpen: boolean;
  buildingHistoryVisible: boolean;
  buildingHistoryOpen: boolean;
  buildingHistoryLoading: boolean;
  buildingHistoryTotal: number;
  buildingHistoryRows: BuildingHistoryRow[];
  buildingHistoryError: string;
  /** 原始语音/一句话是否展开。 */
  originalContentOpen: boolean;
  /** 维修结果（完工后才有）：故障位置/现象、维修说明、用料、收费、完修时间 */
  resultRows: ResultRow[];
  resultMaterials: string[];
  resultPhotos: string[];
  resultVideos: string[];
  completionMediaItems: { url: string; index: number; isVideo: boolean }[];
  completionImageRemaining: number;
  completionVideoRemaining: number;
  completionMediaError: string;
  mediaPosters: Record<string,string>;
  hasResult: boolean;
  /** 「王师傅」/「未派单」 */
  assigneeText: string;
  contactPhone: string;
  resultAttachments: string[];
  progressNote: string;
  progressAttachments: string[];
  transferNote: string;
  rollbackNote: string;
  /** 办公室催单的备注：维修工收到的微信和站内信正文就是它 */
  urgeNote: string;
  actionNote: string;
  /* ---- 完工小结：按住说一句，大模型理成规范的维修记录 ---- */
  /** 微信同声传译插件在不在。不在就整个隐藏「按住说话」，打字照常可用 */
  hasSpeech: boolean;
  recording: boolean;
  /** 手指按着、插件 onStart 还没回来的那一段（按下就变色，见 createHoldToTalk 的 onPressing） */
  pressing: boolean;
  /** 所有语音按钮共用一个录音器，用目标字段防止识别结果串到别的输入框。 */
  speechTarget: string;
  speechRowIndex: number;
  /** 识别中的实时文字，让人知道在听 */
  partial: string;
  /** 本机、当前租户和维修工的个人偏好；首次默认关闭。 */
  autoSummary: boolean;
  summaryPreferenceReady: boolean;
  aiSummaryPreview: string;
  aiSummaryDetails: string;
  summaryError: string;
  /** 正在让模型整理 */
  summarizing: boolean;
  /** 模型从话里听出的材料名 —— 只做提示，用料仍要自己从库存选 */
  materialHints: string[];
  /** AI 按真实收费规则给出的依据；金额仍可手工改，提交前必须由维修工确认 */
  feeSuggestionText: string;
  feeRuleCode: string;
  aiAssistTrace: { sourceText: string; draft: Record<string, unknown> } | null;
  faultLocation: string;
  faultSymptom: string;
  /** 上一次完工被撤回后的提示语（材料已退库，重新提交才会再扣）；空 = 不是返工 */
  completionDraftNotice: string;
  completionDraftReason: string;
  /** 收费金额（元，字符串便于输入）；提交时换算成分 */
  feeYuan: string;
  uploading: boolean;
  busy: boolean;
  errorMsg: string;
  /** 添加用料 */
  materialRows: Array<MaterialRow & { hintText: string; hintShort: boolean }>;
  /** 已经领用并实时扣库的用料，重新进单仍可见 */
  issuedMaterials: WorkOrderMaterialUsageView[];
  materialNote: string;
  materialError: string;
  /** 有一行库存不够或仓里没有 —— 面板底部要给「提报缺料」这条出路 */
  hasShortage: boolean;
  /** 至少有一部分可以立即从库存领用 */
  hasStockUsage: boolean;
  /** 根据全有货 / 全缺货 / 混合三种情况生成的唯一主按钮文案 */
  materialActionText: string;
  /** 库存选择器 */
  skuOpen: boolean;
  skuLoading: boolean;
  skuError: string;
  skuKeyword: string;
  completeAnchor: string;
  fromComplete: boolean;
  skuTotal: number;
  skuList: WorkOrderStockOption[];
  skuTargetIndex: number;
  /** 类别筛选条：只列这个仓真有的类别，-1 = 全部 */
  skuCategories: string[];
  skuCategoryIndex: number;
  warehouseName: string;
  /** 面板标题：没仓时要写明「未匹配到仓库」，不能还挂着一个仓名 */
  skuTitle: string;
  /** 当前在看的仓库；本单「小区 + 类型」没配、也没手动切时为 null */
  skuWarehouseId: number | null;
  /** 可手动切换的仓库，后台配好的那个排最前 */
  warehouses: WorkOrderStockWarehouse[];
  skuWarehouseNames: string[];
  skuWarehouseIndex: number;
  /** 没配仓库 / 当前仓空了的出路提示 */
  skuEmptyHint: string;
  /** 维修说明的常用话术（按本单报修类型给），点一下填进去 */
  phrases: Array<{ text: string; on: boolean }>;
}

Page<PageData, WechatMiniprogram.IAnyObject>({
  onShow() { this.syncGuide(); },
  ...guideHandlers(),
  data: {
    /** 指导层：说明文字默认收起，点右上角「?」展开，见 utils/guide.ts */
    guide: false,
    nav: { padRight: 0, top: 0, height: 0 },
    id: '',
    detail: null,
    currentStatusText: '',
    typeLabel: '',
    createdAtText: '',
    stayText: '',
    stayTone: 'normal',
    stayBadge: '',
    urgent: false,
    timeline: [],
    resultRows: [],
    resultMaterials: [],
    resultPhotos: [],
    resultVideos: [],
    completionMediaItems: [],
    completionImageRemaining: MAX_REPAIR_IMAGES,
    completionVideoRemaining: MAX_REPAIR_VIDEOS,
    completionMediaError: '',
    mediaPosters: {},
    hasResult: false,
    assigneeText: '未派单',
    canAccept: false,
    canComplete: false,
    canNeedMaterial: false,
    canAddProgress: false,
    canTransfer: false,
    canRedispatch: false,
    canRollback: false,
    canVoid: false,
    canUrge: false,
    canEditIntake: false,
    editPickerOpen: false,
    completePickerOpen: false,
    completePlaceError: '',
    editBookLoading: true,
    editCommunityId: null,
    editBuildingId: null,
    editHouseId: null,
    editPlaceText: '',
    editShowSpot: false,
    editSpotText: '',
    editContent: '',
    editContactName: '',
    editContactPhone: '',
    editTypeIndex: -1,
    editTypeLabels: [],
    editTypeOptions: [],
    editUrgent: false,
    editReason: '',
    overlayPulse: false,
    voidNote: '',
    voidConfirmed: false,
    rollbackTargetText: '上一处理节点',
    rollbackLoading: false,
    rollbackBlocked: false,
    rollbackBlockedReason: '',
    rollbackActionLabel: '',
    rollbackImpacts: [],
    missingText: '',
    acceptText: '接单',
    panel: '',
    timelineOpen: false,
    buildingHistoryVisible: false,
    buildingHistoryOpen: false,
    buildingHistoryLoading: false,
    buildingHistoryTotal: 0,
    buildingHistoryRows: [],
    buildingHistoryError: '',
    /** 原始语音/一句话默认折叠，避免抢掉地址和故障描述的主层级。 */
    originalContentOpen: false,
    contactPhone: '',
    resultAttachments: [],
    progressNote: '',
    progressAttachments: [],
    transferNote: '',
    rollbackNote: '',
    urgeNote: '',
    actionNote: '',
    /* ---- 完工小结：按住说一句，大模型理成规范的维修记录（2026-09-01 加） ----
       维修工是蹲在水管边单手拿手机，打字比说话慢十倍，「维修说明」常年只有「已修」两个字，
       回头对账、查保修全靠猜。语音走微信同声传译（只支持普通话），插件没装就隐藏按钮。 */
    hasSpeech: false,
    recording: false,
    /** 手指按着、插件 onStart 还没回来的那一段：按下就变色，不然人以为没按上 */
    pressing: false,
    /** 当前是哪一格在听。所有长文本共用一个录音器，靠这个值把识别结果写回正确字段。 */
    speechTarget: 'summary',
    speechRowIndex: -1,
    /** 识别中的实时文字，让人知道在听 */
    partial: '',
    autoSummary: false,
    summaryPreferenceReady: false,
    aiSummaryPreview: '',
    aiSummaryDetails: '',
    summaryError: '',
    /** 正在让模型整理 */
    summarizing: false,
    /** 模型从话里听出的材料名 —— 只做提示，用料仍要自己从库存选（要扣的是具体 SKU） */
    materialHints: [] as string[],
    feeSuggestionText: '',
    feeRuleCode: '',
    aiAssistTrace: null,
    faultLocation: '',
    faultSymptom: '',
    completionDraftNotice: '',
    completionDraftReason: '',
    feeYuan: '',
    uploading: false,
    busy: false,
    errorMsg: '',
    materialRows: [],
    issuedMaterials: [],
    materialNote: '',
    materialError: '',
    hasShortage: false,
    hasStockUsage: false,
    materialActionText: '记录用料',
    skuOpen: false,
    skuLoading: false,
    skuError: '',
    skuKeyword: '',
    completeAnchor: '', fromComplete: false, skuTotal: 0, skuList: [],
    skuTargetIndex: 0,
    skuCategories: [],
    skuCategoryIndex: -1,
    warehouseName: '',
    skuTitle: '选择材料',
    skuWarehouseId: null,
    warehouses: [],
    skuWarehouseNames: [],
    skuWarehouseIndex: 0,
    skuEmptyHint: '',
    phrases: [],
  },

  /** 当前仓库的库存清单放实例上，筛选在本地做，翻来翻去不用每次都请求 */
  allSkus: [] as WorkOrderStockOption[],
  /** 当前在看的仓库 id：从这里选中的行会把它记进 row.warehouseId */
  warehouseId: null as number | null,
  materialDraftId: 0,
  materialDraftVersion: 0,
  materialDraftReady: false,
  materialDraftDirty: false,
  materialDraftGeneration: 0,
  materialDraftSaving: null as Promise<void> | null,
  /** 已经回填过的完工草稿批次号：同一份草稿只回填一次，之后由维修工自己改 */
  appliedDraftBatchId: null as number | null,
  /** 本次完工提交的幂等令牌：连点两下或弱网重试都只扣一次库存 */
  completeIdempotencyKey: '',
  summaryPreferenceKey: '',
  summaryGeneration: 0,
  summaryDisposed: false,
  summaryPanelClosed: false,
  summarySpeechCancelled: false,
  summaryCandidate: null as CompletionSummaryCandidate | null,
  repairTypes: [] as PublicRepairType[],
  addressBook: [] as Awaited<ReturnType<typeof loadAddressBook>>,
  addressSpots: [] as Awaited<ReturnType<typeof address.communitySpots>>,

  onLoad(q: Record<string, string>) {
    this.setData({ nav: customNavLayout() });
    // Page 配置对象上的自定义字段可能跨页面实例残留，而 data 会恢复初始值。
    // 不清理就会出现「列表缓存还有、仓库 id 已空」的半旧状态，再打开选料只剩空面板。
    this.allSkus = [];
    this.warehouseId = null;
    this.materialDraftVersion = 0;
    this.materialDraftReady = false;
    this.materialDraftDirty = false;
    this.materialDraftGeneration = 0;
    this.materialDraftSaving = null;
    this.appliedDraftBatchId = null;
    this.completeIdempotencyKey = '';
    this.summaryDisposed = false;
    this.summaryPanelClosed = false;
    this.summarySpeechCancelled = false;
    this.summaryGeneration = 0;
    this.summaryCandidate = null;
    this.summaryPreferenceKey = '';
    this.setData({ id: q.id || '' });
    this.bindSpeech();
    void this.loadEditBook();
    void this.loadEditTypes();
    this.load();
  },

  // 从通知直接打开时页面栈只有这一页，navigateBack 无处可回；goBack 会退到该去的 tab 页。
  // 四个 onSwipeBack* 是「从左边缘往右滑」的返回手势（Android 没有系统手势），见 utils/navigation.ts
  async onBack() {
    if (!this.data.panel && this.materialDraftReady) {
      try { await this.flushMaterialDraft(); } catch { return; }
    }
    this.onEdgeBack();
  },
  /**
   * 返回按层退（2026-09-05 反馈：在材料库弹层里右滑直接退到了在手工单页）：
   * 材料库弹层 → 添加用料 / 完工 / 备注 / 转单 / 撤回 / 作废面板 → 页面本身。
   * 关面板不清草稿（和点「关闭」一样），再点开还在；只有完工提交成功才由业务代码跳回列表。
   */
  onEdgeBack() {
    if (this.data.completePickerOpen) {
      this.closeCompletePlacePicker();
      return;
    }
    if (this.data.skuOpen) {
      this.onCloseSku();
      return;
    }
    if (this.data.panel) {
      this.onClosePanel();
      return;
    }
    goBack();
  },

  /**
   * 系统级返回被 page-container 拦下（iOS 右滑、Android 物理返回、navigateBack）：
   * 和左边缘手势一样按层退 —— 先收材料库，再收面板。退完还有弹层开着，就把拦截器
   * 重新挂上（page-container 关过一次要 show 假→真一次才会再拦）。
   * 2026-09-05 Mike 反馈右滑「没变」：之前只接了自己画的手势，iOS 的系统右滑根本不经过它。
   */
  onOverlayLeave() {
    if (this.data.completePickerOpen) this.closeCompletePlacePicker();
    else if (this.data.skuOpen) this.onCloseSku();
    else if (this.data.panel) this.onClosePanel();
    this.setData({ overlayPulse: true }, () => this.setData({ overlayPulse: false }));
  },
  ...swipeBackHandlers(),

  async load() {
    if (!this.data.id) return;
    try {
      const [detail, session] = await Promise.all([
        repairs.detail(this.data.id),
        // 拿不到身份就当成「不是维修工」：宁可少给一个按钮（详情仍然能看），
        // 也不要画一个点下去必然 403 的接单按钮
        getSession(this).catch(() => null),
      ]);
      const status = detail.workOrder.status;
      const timelineLabels = {
        ...statusLabel,
        [WorkOrderStatus.CREATED]: detail.workOrder.candidateIds?.length ? '待接单' : '待派单',
      };
      const myId = session?.me?.id ?? 0;
      this.initCompletionSummaryPreference(session?.me ?? null);
      const previousBuildingId = this.data.detail?.request?.buildingId ?? null;
      const buildingId = detail.request?.buildingId ?? null;
      const buildingChanged = previousBuildingId !== buildingId;
      const buildingHistoryVisible =
        !!buildingId &&
        !!session &&
        (session.canSeePool || session.canSeeDispatch || session.canSeeMyOrders);
      // 缺料提报后工单会退回工单池（assigneeId 置空），所以「等待材料 + 没人认领」
      // 要给的是接单按钮而不是完工表单。存量数据里还有挂着人的等待材料单，那种仍按在手工单处理。
      const waitingInPool =
        status === WorkOrderStatus.WAITING_MATERIAL && !detail.workOrder.assigneeId;
      // 停留天数算一次给三处用（文案、色调、紧急标）——原来同一段表达式抄了两遍
      const stayedDays = stayDays(
        detail.workOrder.createdAt,
        detail.workOrder.completedAt ? new Date(detail.workOrder.completedAt) : new Date(),
      );
      this.setData({
        detail,
        currentStatusText: workOrderStatusText(status, detail.workOrder.candidateIds),
        // 中文类型名以后端为准，租户自建的类型端上认不出（会显示成 menjing 这种编码）
        typeLabel:
          detail.request?.repairTypeLabel ||
          REPAIR_TYPE_LABELS[detail.request?.repairType || ''] ||
          detail.request?.repairType ||
          '其它',
        createdAtText: formatDateTimeCn(detail.workOrder.createdAt),
        stayText: stayDaysText(
          detail.workOrder.createdAt,
          detail.workOrder.completedAt ? new Date(detail.workOrder.completedAt) : new Date(),
        ),
        stayTone: stayTone(stayedDays),
        // 和列表卡片同一句式：日期黑色，只有「已等 N 天」跟着状态上色
        stayBadge: `已等 ${stayedDays} 天`,
        // 和列表卡片同一口径：报单时说了「急修」，或者压了 7 天，都挂红标
        urgent: !!detail.request?.urgent || stayTone(stayedDays) === 'danger',
        timeline: buildTimeline(detail.logs, timelineLabels, { finished: [WorkOrderStatus.COMPLETED, WorkOrderStatus.CANCELLED, WorkOrderStatus.VOIDED].indexOf(status) >= 0 }),
        buildingHistoryVisible,
        buildingHistoryOpen: buildingChanged ? false : this.data.buildingHistoryOpen,
        ...(buildingHistoryVisible
          ? {}
          : {
              buildingHistoryLoading: false,
              buildingHistoryTotal: 0,
              buildingHistoryRows: [],
              buildingHistoryError: '',
            }),
        // 未指定人的公开池可以主动认领；定向派单只允许被派人确认接单。
        // 这里和服务端保持同一口径，避免别人从分享链接点进来看到一个必然报错的按钮。
        canAccept:
          !!session?.canAccept &&
          (status === WorkOrderStatus.CREATED ||
            (status === WorkOrderStatus.DISPATCHED && detail.workOrder.assigneeId === myId) ||
            waitingInPool),
        // 完工/缺料同理：只有这单真在自己手上才给表单
        canComplete:
          !!session?.canHandleOrders &&
          detail.workOrder.assigneeId === myId &&
          (status === WorkOrderStatus.IN_PROGRESS ||
            (status === WorkOrderStatus.WAITING_MATERIAL && !waitingInPool)),
        canNeedMaterial:
          !!session?.canHandleOrders &&
          detail.workOrder.assigneeId === myId &&
          status === WorkOrderStatus.IN_PROGRESS,
        canAddProgress:
          (!!session?.canHandleOrders &&
            detail.workOrder.assigneeId === myId &&
            status === WorkOrderStatus.IN_PROGRESS) ||
          (!!session?.canDispatch &&
            [WorkOrderStatus.DONE_PENDING_REVIEW, WorkOrderStatus.COMPLETED].includes(status)),
        canTransfer:
          !!session?.canHandleOrders &&
          detail.workOrder.assigneeId === myId &&
          status === WorkOrderStatus.IN_PROGRESS,
        canRedispatch:
          !!session?.canDispatch &&
          status === WorkOrderStatus.CREATED &&
          !(detail.workOrder.candidateIds || []).length,
        // 撤回 / 作废是两格独立权限（2026-09-05 从派单里拆出来），已作废的单两个入口都不给；
        // 待派单能不能撤（可能是误转单）由后端预览判定
        canRollback:
          !!session?.canRollback && status !== WorkOrderStatus.VOIDED,
        canVoid: !!session?.canVoid && status !== WorkOrderStatus.VOIDED,
        // 催单：办公室（派单台那格）催维修工在截止日期前修完；已经结束的单不用催
        canUrge:
          !!session?.canDispatch &&
          ![
            WorkOrderStatus.COMPLETED,
            WorkOrderStatus.CANCELLED,
            WorkOrderStatus.VOIDED,
          ].includes(status),
        canEditIntake:
          (!!session?.canDispatch ||
            (!!session?.canReport && detail.request?.submittedBy === myId)) &&
          [WorkOrderStatus.CREATED, WorkOrderStatus.DISPATCHED].includes(status),
        assigneeText: detail.workOrder.assigneeName || '未派单',
        ...this.buildResult(detail),
        missingText: missingMaterialsText(detail.workOrder.missingMaterials),
        acceptText: waitingInPool
          ? '材料到了，接回'
          : detail.workOrder.assigneeId && detail.workOrder.assigneeId !== myId
            ? '主动接单'
            : '接单',
        contactPhone: detail.request?.contactPhone || '',
        issuedMaterials: detail.materialUsages || [],
        // 故障位置/现象从报修信息带出来：业主已经说过一遍了，别让维修工再打一遍。
        // 带出来的只是初值，可以改、也可以清空 —— 现场看到的往往和业主说的不一样。
        faultLocation:
          this.data.faultLocation ||
          detail.workOrder.faultLocation ||
          detail.request?.addressText ||
          '',
        faultSymptom:
          this.data.faultSymptom ||
          detail.workOrder.faultSymptom ||
          detail.request?.content ||
          '',
        feeYuan:
          this.data.feeYuan || (detail.workOrder.feeCents ? String(detail.workOrder.feeCents / 100) : ''),
      });
      await this.applyCompletionDraft(detail);
      if (this.data.canComplete && !this.materialDraftReady) {
        const draft = await repairs.materialDraft(this.data.id);
        this.materialDraftId = draft.draftId || 0;
        this.materialDraftVersion = draft.version;
        if (draft.version > 0) {
          this.setMaterialRows(draft.rows.map((row) => ({
            ...emptyMaterialRow(), ...row,
            materialId: row.materialId || null,
            warehouseId: row.warehouseId || null,
            name: row.name || '', spec: row.spec || '', qty: String(row.qty), unit: row.unit || '',
            photoUrl: row.photoUrl || '', photoUrls: row.photoUrls || [], code: row.code || '',
            warehouseName: row.warehouseName || '', note: row.note || '', stockQty: Number(row.stockQty || 0), reserved: true,
          })), false);
        }
        this.materialDraftReady = true;
        if (!draft.version && this.data.materialRows.length) this.queueMaterialDraft();
      }
      if (buildingHistoryVisible) void this.loadBuildingHistory();
      if (this.data.canComplete) this.loadPhrases(detail.request?.repairType || '');
    } catch (e: any) {
      wx.showToast({ icon: 'none', title: e?.message || '加载失败' });
    }
  },

  /**
   * 完工被撤回后，把上一次提交的内容原样带回完工表单当草稿。
   *
   * 不带回来的结果是维修工面对一张空表，随手提交一个空的，把原来的照片和说明全冲掉。
   * 材料**只是草稿**：库存在撤回时已经退回去了，重新提交完工时才会按最终清单再次扣库。
   * 同一份草稿只回填一次（记 appliedDraftBatchId），之后由维修工自己删改。
   */
  async applyCompletionDraft(detail: WorkOrderDetail) {
    const draft = detail.completionDraft;
    if (!draft) {
      if (this.data.completionDraftNotice) {
        this.setData({ completionDraftNotice: '', completionDraftReason: '' });
      }
      return;
    }
    this.setData({
      completionDraftNotice: draft.notice,
      completionDraftReason: draft.reverseReason || '',
    });
    if (this.appliedDraftBatchId === draft.fromBatchId) return;
    this.appliedDraftBatchId = draft.fromBatchId;
    // 这是撤回后的重新填写，是一次**新的**提交，换个令牌，别被上一次的结果挡住
    this.completeIdempotencyKey = '';

    this.setData({
      faultLocation: draft.faultLocation || this.data.faultLocation,
      faultSymptom: draft.faultSymptom || this.data.faultSymptom,
      actionNote: draft.actionNote || draft.repairContent || this.data.actionNote,
      feeYuan: draft.feeCents != null ? String(draft.feeCents / 100) : this.data.feeYuan,
      ...completionMediaState(draft.resultAttachments?.length
        ? draft.resultAttachments
        : this.data.resultAttachments),
    });

    const lines = (draft.materials || []).filter((item) => item && (item.name || item.materialId));
    if (!lines.length) return;
    // 草稿里只有 id / 数量；可用量、规格、实物照片要按当前库存重新查一遍，
    // 直接拿旧值展示会让人以为还有货（撤回到现在别人可能已经领走了）。
    const stockByWarehouse = new Map<number, WorkOrderStockOption[]>();
    for (const warehouseId of [
      ...new Set(
        lines.map((item) => item.warehouseId).filter((id): id is number => !!id),
      ),
    ]) {
      try {
        const resp = await repairs.stockOptions(this.data.id, warehouseId);
        stockByWarehouse.set(warehouseId, resp.items || []);
        if (this.warehouseId === null) this.warehouseId = resp.warehouseId;
      } catch {
        // 查不到就按「仓里没有」处理，页面会提示走缺料登记，总比假装有货强
        stockByWarehouse.set(warehouseId, []);
      }
    }
    const rows: MaterialRow[] = lines.map((item) => {
      const sku = item.warehouseId
        ? (stockByWarehouse.get(item.warehouseId) || []).find(
            (option) => option.materialId === item.materialId,
          )
        : undefined;
      return {
        ...emptyMaterialRow(),
        materialId: item.materialId ?? null,
        name: sku?.name || item.name || '',
        spec: sku?.spec || '',
        qty: String(item.qty ?? ''),
        unit: sku?.unit || item.unit || '',
        photoUrl: sku?.photoUrl || '',
        photoUrls: (sku?.photoUrls?.length ? sku.photoUrls : [sku?.photoUrl || '']).filter(Boolean),
        code: sku?.code || '',
        stockQty: sku ? sku.qty : -1,
        warehouseId: item.warehouseId ?? null,
        warehouseName: sku ? this.data.warehouseName || '原仓库' : '原仓库',
        note: item.note || '',
      };
    });
    this.setMaterialRows(rows);
  },

  /**
   * 完工填的那些东西 → 详情页「维修结果」卡片。
   *
   * 只列真有值的行：一屏「故障位置：—、收费：—」全是破折号，比不显示还难读。
   * 一行都没有时整张卡不出现（hasResult=false）—— 还没修完的单本来就没有结果。
   */
  buildResult(detail: WorkOrderDetail) {
    const wo = detail.workOrder;
    const rows: ResultRow[] = [];
    const push = (label: string, value?: string | null) => {
      const text = (value ?? '').toString().trim();
      if (text) rows.push({ label, value: text });
    };

    push('故障位置', wo.faultLocation);
    push('故障现象', wo.faultSymptom);
    // 维修说明两个字段是同一件事的历史遗留：后台走 repairContent，小程序走 actionNote，
    // 哪个有值用哪个，不要两行都画出来
    push('维修说明', wo.actionNote || wo.repairContent);
    if (wo.feeCents > 0) push('收费金额', `¥${(wo.feeCents / 100).toFixed(2)}`);
    else if (wo.completedAt) push('收费金额', '未收费');
    push('完修时间', wo.completedAt ? formatDateTimeCn(wo.completedAt) : '');
    // 「维修工」不在这里重复：上面那张报修卡已经有一行，同一个值在一屏出现两次
    // 只会让人怀疑是不是两个不同的人

    const materials = (wo.usedMaterials || [])
      .filter((item) => item && (item.name || item.qty))
      .map((item) => `${item.name || '未命名材料'} ×${item.qty}${item.unit || ''}`);
    const attachments = wo.resultAttachments || [];
    const photos = attachments.filter((url) => !isVideoUrl(url));
    const videos = attachments.filter((url) => isVideoUrl(url));

    return {
      resultRows: rows,
      resultMaterials: materials,
      resultPhotos: photos,
      resultVideos: videos,
      hasResult: rows.length > 0 || materials.length > 0 || attachments.length > 0,
    };
  },

  /** 完工照片点开看大图：缩略图上看不出修没修好 */
  onPreviewResultImage(e: WechatMiniprogram.BaseEvent) {
    const urls = this.data.resultPhotos || [];
    if (!urls.length) return;
    wx.previewImage({ current: e.currentTarget.dataset.url, urls });
  },

  /** 常用话术拿不到不影响完工，静默失败即可，别弹一个红条吓人 */
  async loadPhrases(repairType: string) {
    try {
      const data = await repairs.actionSuggestions();
      // 这个类型还没积累出话术时用通用的兜底，别给一片空白
      const byType = data.byType?.[repairType] || [];
      const list = byType.length ? byType : data.general || [];
      this.setData({
        phrases: list.slice(0, 12).map((item) => ({
          text: item.text,
          on: this.data.actionNote.indexOf(item.text) >= 0,
        })),
      });
    } catch {
      this.setData({ phrases: [] });
    }
  },

  async loadEditTypes() {
    try {
      const types = await repairs.types();
      this.repairTypes = types;
      const currentType = this.data.detail?.request?.repairType;
      this.setData({
        editTypeOptions: types.map((item) => ({ value: item.repairType, label: item.label })),
        editTypeLabels: types.map((item) => item.label),
        editTypeIndex: currentType
          ? types.findIndex((item) => item.repairType === currentType)
          : -1,
      });
    } catch {
      // 类型列表拿不到时仍可看详情；打开编辑会提示刷新
    }
  },

  async loadBuildingHistory() {
    this.setData({ buildingHistoryLoading: true, buildingHistoryError: '' });
    try {
      const result = await repairs.buildingHistory(this.data.id);
      this.setData({
        buildingHistoryTotal: result.total,
        buildingHistoryRows: result.items.map((item) => ({
          ...item,
          createdAtText: formatDateTimeCn(item.createdAt),
          statusText: workOrderStatusText(item.status),
          typeLabel:
            item.repairTypeLabel ||
            REPAIR_TYPE_LABELS[item.repairType || ''] ||
            item.repairType ||
            '其它',
        })),
      });
    } catch (e: any) {
      this.setData({
        buildingHistoryTotal: 0,
        buildingHistoryRows: [],
        buildingHistoryError: e?.message || '历史报修加载失败',
      });
    } finally {
      this.setData({ buildingHistoryLoading: false });
    }
  },

  onToggleBuildingHistory() {
    if (this.data.buildingHistoryLoading) return;
    if (this.data.buildingHistoryError) {
      void this.loadBuildingHistory();
      return;
    }
    if (!this.data.buildingHistoryTotal) return;
    this.setData({ buildingHistoryOpen: !this.data.buildingHistoryOpen });
  },

  onOpenHistoryOrder(e: WechatMiniprogram.BaseEvent) {
    const id = Number(e.currentTarget.dataset.id);
    if (!id || String(id) === String(this.data.id)) return;
    wx.navigateTo({ url: `/pages/order-detail/order-detail?id=${id}` });
  },

  async loadEditBook() {
    this.setData({ editBookLoading: true });
    try {
      const [book, spots] = await Promise.all([loadAddressBook(undefined, 'staff:order-detail-edit'), address.communitySpots()]);
      this.addressBook = book;
      this.addressSpots = spots;
      this.setData({ editBookLoading: false }, () => this.syncEditPlacePicker());
    } catch {
      this.setData({ editBookLoading: false });
    }
  },

  syncEditPlacePicker() {
    const picker = this.selectComponent('#editPlacePicker') as
      | (WechatMiniprogram.Component.TrivialInstance & { setBook?: (book: unknown[], spots: unknown[]) => void })
      | null;
    picker?.setBook?.(this.addressBook, this.addressSpots);
  },

  async onOpenCompletePlace() {
    if (this.data.busy || this.data.editBookLoading || this.data.panel !== 'complete') return;
    this.setData({ completePlaceError: '' });
    if (!this.addressBook.length) await this.loadEditBook();
    if (this.data.panel !== 'complete') return;
    if (!this.addressBook.length) {
      this.setData({ completePlaceError: '房产列表暂未加载成功，请重试；也可直接填写实际位置' });
      return;
    }
    const picker = this.selectComponent('#completePlacePicker') as
      | (WechatMiniprogram.Component.TrivialInstance & {
          setBook?: (book: unknown[], spots: unknown[]) => void;
          onOpen?: () => void;
        })
      | null;
    picker?.setBook?.(this.addressBook, this.addressSpots);
    picker?.onOpen?.();
  },

  onCompletePlacePicked(e: WechatMiniprogram.CustomEvent<PickedPlace>) {
    this.setData({ faultLocation: e.detail.fullText, completePlaceError: '' });
  },

  onCompletePickerOpenChange(e: WechatMiniprogram.CustomEvent<{ open: boolean }>) {
    this.setData({ completePickerOpen: !!e.detail.open });
  },

  closeCompletePlacePicker() {
    const picker = this.selectComponent('#completePlacePicker') as
      | (WechatMiniprogram.Component.TrivialInstance & { onClose?: () => void })
      | null;
    picker?.onClose?.();
    this.setData({ completePickerOpen: false });
  },

  seedEditForm() {
    const request = this.data.detail?.request;
    if (!request) return;
    const typeIndex = this.data.editTypeOptions.findIndex((item) => item.value === request.repairType);
    const unknownRoom = !request.houseId && /未提供房号/.test(request.addressText || '');
    const isPublicArea = !request.houseId && !unknownRoom;
    const spotText = isPublicArea ? this.stripEditBaseAddress(request.addressText || '') : '';
    const placeText = spotText
      ? (request.addressText || '').slice(0, -(spotText.length)).trim()
      : request.addressText || '';
    this.setData({
      editCommunityId: request.communityId,
      editBuildingId: request.buildingId,
      editHouseId: request.houseId,
      editPlaceText: placeText,
      editShowSpot: isPublicArea,
      editSpotText: spotText,
      editContent: request.content || '',
      editContactName: request.contactName || '',
      editContactPhone: request.contactPhone || '',
      editTypeIndex: typeIndex,
      editUrgent: !!request.urgent,
      editReason: '',
      errorMsg: '',
    }, () => this.syncEditPlacePicker());
  },

  stripEditBaseAddress(addressText: string) {
    const text = addressText.trim();
    const place = text.split(/\s+/).pop() || '';
    return place && place !== text && place !== '公共区域' ? place : '';
  },

  onEditPlacePicked(e: WechatMiniprogram.CustomEvent<PickedPlace>) {
    const picked = e.detail;
    this.setData({
      editCommunityId: picked.communityId,
      editBuildingId: picked.buildingId,
      editHouseId: picked.houseId,
      editPlaceText: picked.fullText,
      editShowSpot: picked.isPublicArea,
      editSpotText: picked.isPublicArea ? picked.spotName || '' : '',
      errorMsg: '',
    });
  },

  onEditPickerOpenChange(e: WechatMiniprogram.CustomEvent<{ open: boolean }>) {
    this.setData({ editPickerOpen: !!e.detail.open });
  },

  onEditSpotText(e: WechatMiniprogram.Input) {
    this.setData({ editSpotText: e.detail.value, errorMsg: '' });
  },

  onEditContent(e: WechatMiniprogram.Input) {
    this.setData({ editContent: e.detail.value, errorMsg: '' });
  },

  onEditContactName(e: WechatMiniprogram.Input) {
    this.setData({ editContactName: e.detail.value, errorMsg: '' });
  },

  onEditContactPhone(e: WechatMiniprogram.Input) {
    this.setData({ editContactPhone: e.detail.value, errorMsg: '' });
  },

  onEditType(e: WechatMiniprogram.PickerChange) {
    this.setData({ editTypeIndex: Number(e.detail.value), errorMsg: '' });
  },

  onEditUrgent(e: WechatMiniprogram.BaseEvent) {
    this.setData({ editUrgent: e.currentTarget.dataset.urgent === '1', errorMsg: '' });
  },

  onEditReason(e: WechatMiniprogram.Input) {
    this.setData({ editReason: e.detail.value, errorMsg: '' });
  },

  async onSubmitEditIntake() {
    const communityId = this.data.editCommunityId;
    const content = this.data.editContent.trim();
    const phone = this.data.editContactPhone.trim();
    if (!communityId) return this.setData({ errorMsg: '请先选择报修位置' });
    if (content.length < 2) return this.setData({ errorMsg: '请填写至少 2 个字的故障描述' });
    if (phone && !/^1[3-9]\d{9}$/.test(phone)) return this.setData({ errorMsg: '联系电话请填写 11 位手机号' });
    if (this.data.editTypeIndex < 0 || !this.data.editTypeOptions[this.data.editTypeIndex]) {
      return this.setData({ errorMsg: '请选择报修类型' });
    }
    this.setData({ busy: true, errorMsg: '' });
    try {
      const addressText = [
        this.data.editPlaceText,
        this.data.editShowSpot ? this.data.editSpotText.trim() : '',
      ].filter(Boolean).join(' ');
      await repairs.updateWorkOrderIntake(this.data.id, {
        communityId,
        buildingId: this.data.editBuildingId,
        houseId: this.data.editHouseId,
        placeDetail: this.data.editShowSpot ? this.data.editSpotText.trim() || undefined : undefined,
        addressText: addressText || undefined,
        content,
        contactName: this.data.editContactName.trim() || undefined,
        contactPhone: phone || undefined,
        repairType: this.data.editTypeOptions[this.data.editTypeIndex].value,
        urgent: this.data.editUrgent,
        reason: this.data.editReason.trim() || undefined,
      });
      this.setData({ panel: '' });
      await this.load();
      wx.showToast({ title: '报修信息已更新', icon: 'none' });
    } catch (e: any) {
      this.setData({ errorMsg: e?.message || '保存失败' });
    } finally {
      this.setData({ busy: false });
    }
  },

  async onAccept() {
    this.setData({ busy: true, errorMsg: '' });
    try {
      await repairs.accept(this.data.id);
      wx.showToast({ title: '已接单，正在打开在手工单', icon: 'none', duration: 900 });
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
      await new Promise<void>((resolve) => {
        wx.switchTab({
          url: '/pages/my-orders/my-orders',
          success: () => resolve(),
          fail: () => resolve(),
        });
      });
    } catch (e: any) {
      this.setData({ errorMsg: e?.message || '接单失败' });
    } finally {
      this.setData({ busy: false });
    }
  },

  onCall() {
    const phone = this.data.contactPhone;
    if (!phone) {
      return wx.showToast({ icon: 'none', title: '该报修没有留联系电话' });
    }
    wx.makePhoneCall({ phoneNumber: phone });
  },

  onToggleOriginalContent() {
    this.setData({ originalContentOpen: !this.data.originalContentOpen });
  },

  onPreviewRequestImage(e: WechatMiniprogram.BaseEvent) {
    const urls = this.data.detail?.request?.attachments || [];
    if (!urls.length) return;
    wx.previewImage({ current: e.currentTarget.dataset.url, urls });
  },

  onPreviewProgressImage(e: WechatMiniprogram.BaseEvent) {
    const urls = (e.currentTarget.dataset.urls || []) as string[];
    if (!urls.length) return;
    wx.previewImage({ current: e.currentTarget.dataset.url || urls[0], urls });
  },

  onProgressNote(e: WechatMiniprogram.Input) {
    this.setData({ progressNote: e.detail.value, errorMsg: '' });
  },

  onTransferNote(e: WechatMiniprogram.Input) {
    this.setData({ transferNote: e.detail.value, errorMsg: '' });
  },

  async onChooseProgressPhoto() {
    if (this.data.uploading || this.data.progressAttachments.length >= 6) return;
    const res = await wx.chooseMedia({
      count: 6 - this.data.progressAttachments.length,
      mediaType: ['image'], sourceType: ['camera', 'album'], sizeType: ['compressed'],
    }).catch(() => null);
    if (!res?.tempFiles?.length) return;
    this.setData({ uploading: true });
    try {
      const uploaded = await upload.uploadTempFiles(res.tempFiles.map((item) => item.tempFilePath));
      this.setData({
        progressAttachments: [...this.data.progressAttachments, ...uploaded.map((item) => item.publicUrl)].slice(0, 6),
      });
    } catch (e: any) {
      this.setData({ errorMsg: e?.message || '照片上传失败' });
    } finally {
      this.setData({ uploading: false });
    }
  },

  onRemoveProgressPhoto(e: WechatMiniprogram.BaseEvent) {
    const next = this.data.progressAttachments.slice();
    next.splice(Number(e.currentTarget.dataset.index), 1);
    this.setData({ progressAttachments: next });
  },

  async onSubmitProgress() {
    const note = this.data.progressNote.trim();
    if (!note && !this.data.progressAttachments.length) {
      return this.setData({ errorMsg: '请填写备注或添加照片' });
    }
    this.setData({ busy: true, errorMsg: '' });
    try {
      await repairs.addProgress(this.data.id, { note: note || undefined, attachments: this.data.progressAttachments });
      this.setData({ panel: '', progressNote: '', progressAttachments: [] });
      await this.load();
      wx.showToast({ title: '备注已记录' });
    } catch (e: any) {
      this.setData({ errorMsg: e?.message || '备注保存失败' });
    } finally { this.setData({ busy: false }); }
  },

  async onSubmitTransfer() {
    const note = this.data.transferNote.trim();
    if (note.length < 2) return this.setData({ errorMsg: '请说明为什么需要转给其他人修' });
    this.setData({ busy: true, errorMsg: '' });
    try {
      await repairs.requestTransfer(this.data.id, { note });
      this.setData({ panel: '', transferNote: '' });
      wx.showModal({
        title: '已交回办公室',
        content: '工单类型和原维修工已清空，所属管理处会收到微信及站内提醒，重新分类派单。',
        showCancel: false,
        confirmText: '回工单池',
        success: () => wx.switchTab({ url: '/pages/pool/pool' }),
      });
    } catch (e: any) {
      this.setData({ errorMsg: e?.message || '转单失败' });
    } finally { this.setData({ busy: false }); }
  },

  onRollbackNote(e: WechatMiniprogram.Input) {
    this.setData({ rollbackNote: e.detail.value, errorMsg: '' });
  },

  onUrgeNote(e: WechatMiniprogram.Input) {
    this.setData({ urgeNote: e.detail.value, errorMsg: '' });
  },

  /**
   * 办公室催维修工在截止日期前修完（2026-09-09 Mike：后台有，小程序上没有）。
   * 备注选填，填了就是维修工收到的微信和站内信正文。服务端 5 分钟内只发一条，
   * 一个人都没催到也要说清为什么，不然办公室以为发出去了一直等。
   */
  async onSubmitUrge() {
    const note = this.data.urgeNote.trim();
    this.setData({ busy: true, errorMsg: '' });
    try {
      const res = await repairs.urgeRepair(this.data.id, { note: note || undefined });
      this.setData({ panel: '', urgeNote: '' });
      if (res?.notified > 0) {
        wx.showToast({ title: `已催单，通知 ${res.notified} 人`, icon: 'none' });
      } else {
        wx.showModal({
          title: '这单还没人可催',
          content: '既没派单，报修类型也没配默认维修工。先去派单台派给具体的人，再催。',
          showCancel: false,
          confirmText: '知道了',
        });
      }
      await this.load();
    } catch (e: any) {
      this.setData({ errorMsg: e?.message || '催单失败' });
    } finally {
      this.setData({ busy: false });
    }
  },

  async onSubmitRollback() {
    const reason = this.data.rollbackNote.trim();
    if (reason.length < 2) return this.setData({ errorMsg: '请填写至少 2 个字的撤回原因' });
    this.setData({ busy: true, errorMsg: '' });
    try {
      const result = await repairs.rollback(this.data.id, { reason });
      const lines = result?.rollback?.returnedMaterials?.length ?? 0;
      this.setData({ panel: '', rollbackNote: '' });
      wx.showToast({
        title: lines ? `已撤回，退料 ${lines} 项` : '已撤回上一步',
        icon: 'success',
      });
      await this.load();
    } catch (e: any) {
      this.setData({ errorMsg: e?.message || '撤回失败' });
    } finally {
      this.setData({ busy: false });
    }
  },

  onVoidNote(e: WechatMiniprogram.Input) {
    this.setData({ voidNote: e.detail.value, errorMsg: '' });
  },

  onToggleVoidConfirm() {
    this.setData({ voidConfirmed: !this.data.voidConfirmed, errorMsg: '' });
  },

  /** 作废：原因 + 明确勾过「退料、排除统计」才提交；服务端同样两道都拦 */
  async onSubmitVoid() {
    const reason = this.data.voidNote.trim();
    if (reason.length < 2) return this.setData({ errorMsg: '请填写至少 2 个字的作废原因' });
    if (!this.data.voidConfirmed) return this.setData({ errorMsg: '请先勾上「退回用料并从统计中排除」' });
    this.setData({ busy: true, errorMsg: '' });
    try {
      await repairs.voidWorkOrder(this.data.id, { reason, confirmReversal: true });
      this.setData({ panel: '', voidNote: '', voidConfirmed: false });
      wx.showToast({ title: '工单已作废', icon: 'success' });
      await this.load();
    } catch (e: any) {
      this.setData({ errorMsg: e?.message || '作废失败' });
    } finally {
      this.setData({ busy: false });
    }
  },

  onGoRedispatch() {
    const orderNo = this.data.detail?.workOrder.orderNo || '';
    rememberPoolMode('dispatch');
    try {
      wx.setStorageSync('pms.staff.open_order', JSON.stringify({ mainTab: 'pool', orderNo }));
    } catch { /* 搜索标记失败也能进入派单台 */ }
    wx.switchTab({ url: '/pages/pool/pool' });
  },

  setCompletionAttachments(urls: string[]) {
    this.setData(completionMediaState(urls));
  },

  async onChooseMedia() {
    if (this.data.uploading || this.data.busy) return;
    const state = completionMediaState(this.data.resultAttachments);
    const remaining = state.completionImageRemaining + state.completionVideoRemaining;
    if (remaining <= 0) return;
    // 在打开相册前锁定，防止连续点击开启多次选择以及此时直接提交完工。
    this.setData({ uploading: true, errorMsg: '', completionMediaError: '' });
    let loadingShown = false;
    try {
      const files = await chooseRepairMedia(this.data.resultAttachments);
      if (!files.length) return;
      loadingShown = true;
      wx.showLoading({ title: '上传中…', mask: true });
      // 单个成功立即落入本地草稿，后一个失败不能丢掉已上传成功的URL。
      for (const file of files) {
        const uploaded = await upload.uploadTempFiles([file.tempFilePath]);
        const url = uploaded[0]?.publicUrl;
        if (!url || isVideoUrl(url) !== file.isVideo) {
          throw new Error('附件上传结果无效，请重试');
        }
        if (file.isVideo && file.thumbTempFilePath) this.setData({ mediaPosters: { ...this.data.mediaPosters, [url]: file.thumbTempFilePath } });
        this.setCompletionAttachments([...this.data.resultAttachments, url]);
      }
    } catch (e: any) {
      const message = e?.message || '上传失败，已上传的附件已保留，请重试';
      this.setData({ errorMsg: message, completionMediaError: message });
    } finally {
      if (loadingShown) wx.hideLoading();
      this.setData({ uploading: false });
    }
  },

  onPreviewCompletionImage(e: WechatMiniprogram.BaseEvent) {
    const urls = this.data.resultAttachments.filter((url: string) => !isVideoUrl(url));
    const current = String(e.currentTarget.dataset.url || '');
    if (urls.includes(current)) wx.previewImage({ current, urls });
  },

  onRemoveMedia(e: WechatMiniprogram.BaseEvent) {
    if (this.data.uploading || this.data.busy) return;
    const idx = Number((e as WechatMiniprogram.CustomEvent<{index:number}>).detail.index);
    const next = this.data.resultAttachments.slice();
    if (!Number.isInteger(idx) || idx < 0 || idx >= next.length) return;
    next.splice(idx, 1);
    this.setCompletionAttachments(next);
  },

  // ---------------- 完工小结：说一句，模型理成维修记录 ----------------

  bindSpeech() {
    if (!speechManager) return;
    this.setData({ hasSpeech: true });
    hold = createHoldToTalk(speechManager, {
      // 按下 / 松开立刻反映到界面，不等插件的 onStart（那一步要起录音器，首次还要等授权）
      onPressing: (pressing) => this.setData({ pressing }),
    });
    speechManager.onStart = () => {
      this.setData({ recording: true, partial: '' });
      // 首次授权时 touchend 被授权框吃掉，这里替它补 stop（见 createHoldToTalk 的注释）
      hold?.started();
    };
    speechManager.onRecognize = (res: { result: string }) => {
      this.setData({ partial: res.result || '' });
    };
    speechManager.onStop = (res: { result: string }) => {
      hold?.ended();
      if (this.summaryDisposed) return;
      const text = (res.result || this.data.partial || '').trim();
      this.setData({ recording: false, partial: '' });
      if (!text) return;
      if (this.data.speechTarget === 'summary') {
        this.summarize(text, !this.summarySpeechCancelled);
      } else {
        this.applySpeechText(text);
      }
    };
    speechManager.onError = (err: { msg?: string; retcode?: number }) => {
      hold?.ended();
      this.setData({ recording: false, partial: '' });
      speechErrorTip(err).then((tip) => wx.showToast({ icon: 'none', title: tip }));
    };
  },

  onStartRecord(event?: WechatMiniprogram.BaseEvent) {
    const dataset = event?.currentTarget?.dataset || {};
    this.summarySpeechCancelled = false;
    this.setData({
      speechTarget: String(dataset.speechTarget || 'summary'),
      speechRowIndex: dataset.rowIndex === undefined ? -1 : Number(dataset.rowIndex),
      errorMsg: '',
      materialError: '',
    });
    // 立刻交给按压状态机记录“手指仍按着”，首次授权弹窗吞掉 touchend 时也能自动收尾。
    hold?.press();
  },

  /** touchend 和 touchcancel 都指到这里：手指滑出按钮、被来电打断也要收尾 */
  onStopRecord() {
    hold?.release();
  },

  /** 按住时手指微动不算翻页：WXML 用 catchtouchmove 截住，页面不滚就不会派 touchcancel 把这一段作废 */
  onHoldMove() {},

  /** 普通备注只做语音转文字；完工总述才交给大模型拆成位置、现象、收费和用料。 */
  applySpeechText(spoken: string) {
    const target = this.data.speechTarget;
    if (target === 'progress') {
      this.setData({ progressNote: appendSpeech(this.data.progressNote, spoken) });
      return;
    }
    if (target === 'transfer') {
      this.setData({ transferNote: appendSpeech(this.data.transferNote, spoken) });
      return;
    }
    if (target === 'rollback') {
      this.setData({ rollbackNote: appendSpeech(this.data.rollbackNote, spoken) });
      return;
    }
    if (target === 'urge') {
      this.setData({ urgeNote: appendSpeech(this.data.urgeNote, spoken) });
      return;
    }
    if (target === 'void') {
      this.setData({ voidNote: appendSpeech(this.data.voidNote, spoken) });
      return;
    }
    if (target === 'materialNote') {
      this.setData({ materialNote: appendSpeech(this.data.materialNote, spoken) });
      return;
    }
    if (target === 'faultLocation') {
      this.setData({ faultLocation: appendSpeech(this.data.faultLocation, spoken, '，') });
      return;
    }
    if (target === 'faultSymptom') {
      this.setData({ faultSymptom: appendSpeech(this.data.faultSymptom, spoken) });
      return;
    }
    if (target === 'materialRowNote') {
      const index = this.data.speechRowIndex;
      const rows = this.data.materialRows.slice();
      if (!rows[index]) return;
      rows[index] = { ...rows[index], note: appendSpeech(rows[index].note, spoken) };
      this.setMaterialRows(rows);
      return;
    }
    // 新增入口即使忘了补分支，也不能丢掉维修工刚说完的话。
    this.setData({ actionNote: appendSpeech(this.data.actionNote, spoken) }, () => this.syncPhraseState());
  },

  /** 默认不调用AI；主动开启后也只生成候选，原文先保留，明确采用后才补充空白字段。 */
  initCompletionSummaryPreference(user: { tenantId: number | null; id: number } | null) {
    const key = completionSummaryPreferenceKey(user);
    if (key === this.summaryPreferenceKey) return;
    this.invalidateSummary();
    this.summaryPreferenceKey = key;
    this.setData({ autoSummary: readCompletionSummaryPreference(key), summaryPreferenceReady: !!key });
  },

  invalidateSummary() {
    this.summaryGeneration += 1;
    this.summaryCandidate = null;
    this.setData({ summarizing: false, aiSummaryPreview: '', aiSummaryDetails: '', summaryError: '' });
  },

  onAutoSummaryChange(e: WechatMiniprogram.CustomEvent<{ value: boolean }>) {
    if (!this.summaryPreferenceKey || this.data.busy) return;
    const enabled = e.detail.value === true;
    this.invalidateSummary();
    this.setData({ autoSummary: enabled });
    if (!writeCompletionSummaryPreference(this.summaryPreferenceKey, enabled)) {
      wx.showToast({ icon: 'none', title: '设置未能保存，仅本次生效' });
    }
  },

  /** 原文先落入可编辑字段。即使AI失败/关闭/迟到，已经说的话也不再靠回调补写。 */
  async summarize(text: string, allowAi = true) {
    if (!text || this.summaryDisposed || this.data.busy) return;
    this.invalidateSummary();
    const before = this.data.actionNote;
    const original = appendCompletionOriginal(before, text);
    this.setData({ actionNote: original }, () => this.syncPhraseState());
    if (!allowAi || !this.data.autoSummary || this.summaryPanelClosed) return;
    this.summaryCandidate = { before, text, original };
    await this.requestCompletionSummary();
  },

  async requestCompletionSummary() {
    const candidate = this.summaryCandidate;
    if (!candidate || !this.data.autoSummary || this.data.busy || this.summaryDisposed) return;
    const generation = ++this.summaryGeneration;
    const orderId = this.data.id;
    const current = () => generation === this.summaryGeneration && !this.summaryDisposed
      && this.data.autoSummary && this.data.id === orderId;
    this.setData({ summarizing: true, summaryError: '', aiSummaryPreview: '' });
    try {
      const res = await ai.completionSummary({ text: candidate.text, workOrderId: Number(orderId) });
      if (!current()) return;
      if (!res?.ok || !res.actionNote?.trim()) throw new Error('未生成小结');
      candidate.result = res;
      const details = [
        res.faultLocation ? `故障位置：${res.faultLocation}` : '',
        res.faultSymptom ? `故障现象：${res.faultSymptom}` : '',
        res.feeSuggestion ? `建议收费：${res.feeSuggestion.feeCents / 100}元（${res.feeSuggestion.basis}）` : '',
        res.materials?.length ? `用料提醒：${res.materials.join('、')}` : '',
      ].filter(Boolean).join('\n');
      this.setData({ aiSummaryPreview: res.actionNote, aiSummaryDetails: details });
    } catch {
      if (current()) this.setData({ summaryError: '整理失败，已保留原文' });
    } finally {
      if (current()) this.setData({ summarizing: false });
    }
  },

  async onRetrySummary() {
    if (this.data.summarizing || this.data.busy) return;
    if (!this.summaryCandidate || this.data.actionNote !== this.summaryCandidate.original) {
      this.invalidateSummary();
      return;
    }
    await this.requestCompletionSummary();
  },

  onKeepOriginal() { this.invalidateSummary(); },

  onUseSummary() {
    const candidate = this.summaryCandidate;
    const res = candidate?.result;
    if (this.data.busy || !this.data.autoSummary || !candidate || !res?.actionNote) return;
    if (this.data.actionNote !== candidate.original) {
      this.invalidateSummary();
      wx.showToast({ icon: 'none', title: '说明已修改，已保留当前原文' });
      return;
    }
    const patch: Record<string, unknown> = {
      actionNote: appendCompletionOriginal(candidate.before, res.actionNote),
      materialHints: res.materials || [],
    };
    if (!this.data.faultLocation && res.faultLocation) patch.faultLocation = res.faultLocation;
    if (!this.data.faultSymptom && res.faultSymptom) patch.faultSymptom = res.faultSymptom;
    if (!this.data.feeYuan && res.feeSuggestion) {
      patch.feeYuan = String(res.feeSuggestion.feeCents / 100);
      patch.feeRuleCode = res.feeSuggestion.ruleCode;
      patch.feeSuggestionText = `${res.feeSuggestion.basis}，请核对`;
    }
    const previousTrace = this.data.aiAssistTrace;
    patch.aiAssistTrace = {
      sourceText: [previousTrace?.sourceText, candidate.text].filter(Boolean).join('；'),
      draft: {
        ...(res.draft || {}),
        actionNote: patch.actionNote,
        faultLocation: patch.faultLocation ?? this.data.faultLocation,
        faultSymptom: patch.faultSymptom ?? this.data.faultSymptom,
        materials: [...new Set([...(this.data.materialHints || []), ...(res.materials || [])])],
        feeRuleCode: patch.feeRuleCode ?? this.data.feeRuleCode,
      },
    };
    this.invalidateSummary();
    this.setData(patch, () => this.syncPhraseState());
  },

  onUnload() {
    this.summaryDisposed = true;
    this.summaryGeneration += 1;
    this.summaryCandidate = null;
    hold?.release();
  },

  onNote(e: WechatMiniprogram.Input) {
    this.invalidateSummary();
    this.setData({ actionNote: e.detail.value, errorMsg: '' }, () => this.syncPhraseState());
  },

  /**
   * 点话术：没填过就追加到维修说明末尾，已填过就撤掉这一句。
   * 追加而不是覆盖 —— 一次维修常常是「更换阀芯」＋「重新缠生料带止漏」两件事，
   * 点完还能自己接着补细节，文本框始终可编辑。
   */
  onTapPhrase(e: WechatMiniprogram.BaseEvent) {
    const text = String(e.currentTarget.dataset.text || '');
    if (!text) return;
    this.invalidateSummary();
    const note = this.data.actionNote;
    let next: string;
    if (note.indexOf(text) >= 0) {
      next = note
        .split(/[，,；;]/)
        .map((part) => part.trim())
        .filter((part) => part && part !== text)
        .join('，');
    } else {
      next = note.trim() ? `${note.trim().replace(/[，,；;]+$/, '')}，${text}` : text;
    }
    this.setData({ actionNote: next, errorMsg: '' }, () => this.syncPhraseState());
  },

  syncPhraseState() {
    const note = this.data.actionNote;
    this.setData({
      phrases: this.data.phrases.map((item) => ({ ...item, on: note.indexOf(item.text) >= 0 })),
    });
  },

  onFaultInput(e: WechatMiniprogram.Input) {
    const field = e.currentTarget.dataset.field as 'faultLocation' | 'faultSymptom';
    this.setData({ [field]: e.detail.value });
  },

  // ---------------- 底部弹出面板 ----------------

  /**
   * 缺料登记和完工提交都做成底部面板，而不是直接铺在详情页里。
   * 铺在页面里的后果是：一进详情就看见两张表单、一堆输入框，
   * 主线（这单现在该干嘛）被淹掉。现在页面只讲「是什么、到哪一步」，
   * 要动手时才从底部拉出对应的表单。
   */
  onJumpComplete(e: WechatMiniprogram.BaseEvent) {
    const anchor = String(e.currentTarget.dataset.anchor);
    this.setData({ completeAnchor: '' }, () => this.setData({ completeAnchor: anchor }));
  },

  onOpenPanel(e: WechatMiniprogram.BaseEvent) {
    const panel = String(e.currentTarget.dataset.panel || '');
    if ((panel === 'material' || panel === 'complete') && this.data.canComplete && !this.materialDraftReady) {
      wx.showToast({ icon: 'none', title: '用料尚未加载，请稍后重试' });
      return;
    }
    if (panel === 'complete') this.summaryPanelClosed = false;
    if (panel === 'material' && (this.data.busy || this.data.recording || this.data.pressing || this.data.uploading)) return;
    const fromComplete = panel === 'material' && this.data.panel === 'complete';
    this.setData({ panel, fromComplete, completeAnchor: '', materialError: '', errorMsg: '' });
    if (panel === 'material' && !this.data.materialRows.length && !this.data.issuedMaterials.length) {
      this.setData({ skuOpen: true, skuTargetIndex: -1, skuKeyword: '', skuCategoryIndex: -1 });
      void this.loadSkus(true, this.warehouseId ?? undefined);
    }
    if (panel === 'rollback') void this.loadRollbackPreview();
    if (panel === 'editIntake') {
      if (!this.data.editTypeOptions.length) void this.loadEditTypes();
      if (!this.addressBook.length) void this.loadEditBook();
      this.seedEditForm();
    }
  },

  /**
   * 撤回预览：会退回哪个状态、退哪些材料、驳回哪张采购申请，全部由后端算。
   * 办公室在点「确认撤回」之前就知道后果，不是点完才发现材料被退了。
   */
  async loadRollbackPreview() {
    this.setData({
      rollbackLoading: true,
      rollbackBlocked: false,
      rollbackBlockedReason: '',
      rollbackImpacts: [],
    });
    try {
      const preview = await repairs.rollbackPreview(this.data.id);
      const impacts: string[] = [];
      if (preview.restoreAssigneeName) impacts.push(`维修工将恢复为：${preview.restoreAssigneeName}`);
      if (preview.willReturnMaterials && preview.materialLines.length) {
        impacts.push(
          `本次完工扣除的 ${preview.materialLines.length} 项材料（共 ${preview.materialTotalQty} 件）将退回原仓库，并生成撤回还料流水`,
        );
        preview.materialLines.forEach((line) => {
          impacts.push(`· ${line.name} ×${line.qty}（${line.warehouseName}）`);
        });
        impacts.push('原完工内容会保留为草稿，重新提交完工时才会再次扣库');
      }
      // 采购申请按三档处理（整单驳回 / 只划掉本工单的行 / 不动），话由后端写好；老接口只有 willReject
      (preview.purchaseRequests || [])
        .filter((item) => (item.effect ? item.effect !== 'none' : item.willReject))
        .forEach((item) => impacts.push(item.note || `采购申请 ${item.requestNo} 将同步驳回`));
      if (preview.maintenanceOrder?.willVoid) impacts.push('关联的草稿养护单将同步作废');
      if (preview.reviewWillReverse) {
        impacts.push('原验收评价将失效（不再计入评分统计），历史记录仍可查看');
      }
      if (preview.allowed && !preview.usedSnapshot) {
        impacts.push('这一步是本次改造前记录的，只能恢复状态；撤回后请核对负责人与时限');
      }
      this.setData({
        rollbackLoading: false,
        rollbackBlocked: !preview.allowed,
        rollbackBlockedReason: preview.blockedReason || '',
        rollbackActionLabel: preview.actionLabel || '上一步',
        rollbackTargetText: preview.targetStatusLabel || '上一处理节点',
        rollbackImpacts: impacts,
      });
    } catch (e: any) {
      this.setData({
        rollbackLoading: false,
        rollbackBlocked: true,
        rollbackBlockedReason: e?.message || '撤回预览加载失败，请稍后再试',
      });
    }
  },

  async onClosePanel() {
    if (this.data.busy || this.data.uploading || this.confirmingMaterials) return;
    if (this.data.panel === 'material' && this.materialDraftReady) {
      try { await this.flushMaterialDraft(); } catch { return; }
    }
    if (this.data.fromComplete) {
      if (this.data.recording) hold?.release();
      this.setData({ panel: 'complete', completeAnchor: 'materialsStep', fromComplete: false, recording: false, partial: '' });
      return;
    }
    if (this.data.completePickerOpen) this.closeCompletePlacePicker();
    this.invalidateSummary();
    this.summaryPanelClosed = true;
    if ((this.data.recording || this.data.pressing) && this.data.speechTarget === 'summary') {
      this.summarySpeechCancelled = true;
    }
    // 维修工按着语音键时也可能直接点关闭。先结束录音，避免面板关了麦克风还在工作。
    if (this.data.recording) hold?.release();
    this.setData({ panel: '', recording: false, partial: '' });
  },

  /** 面板内容区滚动时不要把底下的页面也带着滚 */
  noop() {},

  onToggleTimeline() {
    this.setData({ timelineOpen: !this.data.timelineOpen });
  },

  /**
   * 用料行统一走这里写回：顺手算好每行的库存提示和「有没有缺料」，
   * wxml 里调不了函数，这些都得先算成字段。
   */
  setMaterialRows(rows: MaterialRow[], persist = true) {
    const decorated = rows.map(decorateRow);
    const parts = splitMaterialRows(collectRows(decorated));
    const hasStockUsage = parts.used.length > 0;
    const hasShortage = parts.missing.length > 0;
    this.setData({
      materialRows: decorated,
      hasShortage,
      hasStockUsage,
      materialActionText:
        hasStockUsage && hasShortage
          ? `扣库并申购缺少的 ${parts.missing.length} 项`
          : hasShortage
            ? `提交申购 ${parts.missing.length} 项`
            : '确认领用并扣库',
      materialError: '',
    });
    if (persist && this.materialDraftReady) this.queueMaterialDraft();
  },

  queueMaterialDraft() {
    this.materialDraftDirty = true;
    this.materialDraftGeneration += 1;
    void this.flushMaterialDraft().catch(() => undefined);
  },

  async flushMaterialDraft() {
    if (!this.materialDraftReady) {
      this.setData({ materialError: '用料草稿未加载完成，请检查网络并重新打开工单' });
      throw new Error('用料草稿尚未加载完成');
    }
    if (this.materialDraftSaving) return this.materialDraftSaving;
    const save = async () => {
      while (this.materialDraftDirty) {
        this.materialDraftDirty = false;
        const generation = this.materialDraftGeneration;
        const rows = this.data.materialRows.filter((row) => row.name.trim()).map((row) => ({
          materialId: row.materialId || undefined, warehouseId: row.warehouseId || undefined,
          name: row.name.trim(), spec: row.spec || undefined, qty: Number(row.qty), unit: row.unit || undefined,
          note: row.note || undefined, code: row.code || undefined, warehouseName: row.warehouseName || undefined,
          photoUrl: row.photoUrl || undefined, photoUrls: row.photoUrls || [],
        }));
        try {
          let result: repairs.MaterialDraft;
          try {
            result = await repairs.saveMaterialDraft(this.data.id, { version: this.materialDraftVersion, rows });
          } catch (error) {
            // 请求结果未知时先查询，避免成功后重试误报版本冲突或重复写入。
            const current = await repairs.materialDraft(this.data.id).catch(() => null);
            const comparable = (items: repairs.MaterialDraftRow[]) => JSON.stringify(items.map((row) => [
              row.materialId || 0, row.warehouseId || 0, row.name || '', row.spec || '', Number(row.qty),
              row.unit || '', row.note || '', row.code || '', row.warehouseName || '', row.photoUrl || '', row.photoUrls || [],
            ]));
            if (!current || current.version !== this.materialDraftVersion + 1 || comparable(current.rows) !== comparable(rows)) throw error;
            result = current;
          }
          this.materialDraftId = result.draftId || 0;
          this.materialDraftVersion = result.version;
          if (generation === this.materialDraftGeneration) {
            const current = this.data.materialRows.slice();
            let index = 0;
            for (let i = 0; i < current.length; i += 1) {
              if (!current[i].name.trim()) continue;
              current[i] = { ...current[i], stockQty: Number(result.rows[index++]?.stockQty || 0), reserved: true };
            }
            this.setMaterialRows(current, false);
          }
        } catch (error: any) {
          this.materialDraftDirty = true;
          this.setData({ materialError: error?.message || '用料保存失败，请检查网络后重试' });
          throw error;
        }
      }
    };
    this.materialDraftSaving = save().finally(() => { this.materialDraftSaving = null; });
    return this.materialDraftSaving;
  },

  onMaterialInput(e: WechatMiniprogram.Input) {
    const index = Number(e.currentTarget.dataset.index);
    const field = e.currentTarget.dataset.field as 'name' | 'qty' | 'note' | 'spec';
    const rows = this.data.materialRows.slice();
    rows[index] = { ...rows[index], [field]: e.detail.value };
    // 库存行的名称一旦被手改，就不再是库存里那一项了：关联 id 必须跟着摘掉，
    // 否则完工时按 id 扣的是另一样东西，而办公室看到的名字还是维修工写的这个。
    // 申购新材料的手填行本来就没有 id，型号和样本照片是人填的，改名字不能清掉它们。
    if (field === 'name' && !rows[index].materialId) {
      rows[index] = { ...rows[index], suggestions: this.suggestSkus(e.detail.value) };
      // 材料库还没拉过（没点开过选料弹层）就拉一次，回来再算一遍候选
      if (!this.allSkus.length && !this.data.skuLoading) {
        void this.loadSkus().then(() => {
          const current = this.data.materialRows[index];
          if (!current || current.materialId) return;
          const next = this.data.materialRows.slice();
          next[index] = { ...current, suggestions: this.suggestSkus(current.name) };
          this.setMaterialRows(next);
        });
      }
    }
    if (field === 'name' && rows[index].materialId) {
      rows[index].materialId = null;
      rows[index].spec = '';
      rows[index].unit = '';
      rows[index].photoUrl = '';
      rows[index].photoUrls = [];
      rows[index].code = '';
      rows[index].stockQty = -1;
    }
    this.setMaterialRows(rows);
  },

  /**
   * 数量步进 ±1。现场戴着手套调数字，弹数字键盘再点一下比按一下加号麻烦得多；
   * 输入框仍然可以直接改（要 20 个就别按 19 次）。
   */
  onStepQty(e: WechatMiniprogram.BaseEvent) {
    const index = Number(e.currentTarget.dataset.index);
    const step = Number(e.currentTarget.dataset.step);
    const rows = this.data.materialRows.slice();
    const current = Number(rows[index]?.qty);
    const base = Number.isFinite(current) && current > 0 ? current : 1;
    // 小数是从材料库带出来的（0.5 米这种），步进只加整数，不把小数抹掉
    const next = Math.min(MAX_QTY, Math.max(1, Number((base + step).toFixed(2))));
    rows[index] = { ...rows[index], qty: String(next) };
    this.setMaterialRows(rows);
  },

  /** 手填名称 → 材料库候选（名称 / 规格 / 编码 / 别名都匹配），有货的排前面，最多 3 条 */
  suggestSkus(name: string): SkuSuggestion[] {
    const kw = (name || '').trim().toLowerCase();
    if (kw.length < 1) return [];
    return (this.allSkus as WorkOrderStockOption[])
      .filter((item) =>
        [item.name, item.spec, item.code, ...(item.aliases || [])]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
          .includes(kw),
      )
      .sort((a, b) => (b.qty > 0 ? 1 : 0) - (a.qty > 0 ? 1 : 0) || compareStockOptionName(a, b))
      .slice(0, 3)
      .map((item) => ({
        materialId: item.materialId,
        name: item.name,
        spec: item.spec || '',
        unit: item.unit,
        qty: item.qty,
      }));
  },

  /** 点候选：这一行换成材料库里那条 SKU（数量、备注保留），不用再填型号拍照 */
  onUseSuggestion(e: WechatMiniprogram.BaseEvent) {
    const index = Number(e.currentTarget.dataset.index);
    const materialId = Number(e.currentTarget.dataset.materialId);
    const sku = (this.allSkus as WorkOrderStockOption[]).find((item) => item.materialId === materialId);
    const rows = this.data.materialRows.slice();
    const row = rows[index];
    if (!sku || !row) return;
    rows[index] = {
      ...emptyMaterialRow(),
      materialId: sku.materialId,
      name: sku.name,
      spec: sku.spec || '',
      unit: sku.unit,
      photoUrl: sku.photoUrl || '',
      photoUrls: (sku.photoUrls && sku.photoUrls.length ? sku.photoUrls : [sku.photoUrl || '']).filter(Boolean),
      code: sku.code,
      stockQty: sku.qty,
      warehouseId: this.warehouseId,
      warehouseName: this.data.warehouseName,
      qty: row.qty,
      note: row.note,
    };
    this.setMaterialRows(rows);
  },

  /** 申购新材料：材料库里根本没有这东西时手填一行，提交后作为新材料进采购申请 */
  onAddMaterialRow(e?: WechatMiniprogram.BaseEvent) {
    if (this.data.materialRows.length >= 10 && this.data.skuTargetIndex < 0) return;
    const name = String(e?.currentTarget?.dataset?.name || '').trim();
    const rows = this.data.materialRows.slice();
    const target = this.data.skuTargetIndex;
    const row = { ...emptyMaterialRow(), name, suggestions: this.suggestSkus(name) };
    if (target >= 0 && rows[target]) rows[target] = { ...row, qty: rows[target].qty, note: rows[target].note };
    else rows.push(row);
    this.setMaterialRows(rows);
  },

  /** 材料库里搜不到：从选料弹层直接带着搜索词新建一行申购，不用关掉再找按钮 */
  onAddPurchaseFromSku(e: WechatMiniprogram.BaseEvent) {
    const keyword = String(e.currentTarget.dataset.name || '').trim();
    if (!keyword) return wx.showToast({ icon: 'none', title: '请先输入材料名称' });
    this.setData({ skuOpen: false });
    this.onAddMaterialRow(e);
  },

  /** 申购新材料的样本照片：拍下要买的那个东西，最多 3 张 */
  async onChooseRowPhoto(e: WechatMiniprogram.BaseEvent) {
    const index = Number(e.currentTarget.dataset.index);
    const row = this.data.materialRows[index];
    if (!row || row.materialId || this.data.uploading) return;
    const have = (row.photoUrls || []).filter(Boolean);
    if (have.length >= 3) return;
    const res = await wx
      .chooseMedia({
        count: 3 - have.length,
        mediaType: ['image'],
        sourceType: ['camera', 'album'],
        sizeType: ['compressed'],
      })
      .catch(() => null);
    if (!res?.tempFiles?.length) return;
    this.setData({ uploading: true, materialError: '' });
    try {
      const uploaded = await upload.uploadTempFiles(res.tempFiles.map((item) => item.tempFilePath));
      const rows = this.data.materialRows.slice();
      const current = rows[index];
      if (!current) return;
      const photoUrls = [...have, ...uploaded.map((item) => item.publicUrl)].slice(0, 3);
      rows[index] = { ...current, photoUrls, photoUrl: photoUrls[0] || '' };
      this.setMaterialRows(rows);
    } catch (err: any) {
      this.setData({ materialError: err?.message || '样本照片上传失败' });
    } finally {
      this.setData({ uploading: false });
    }
  },

  onRemoveRowPhoto(e: WechatMiniprogram.BaseEvent) {
    const index = Number(e.currentTarget.dataset.index);
    const photoIndex = Number(e.currentTarget.dataset.photoIndex);
    const rows = this.data.materialRows.slice();
    const row = rows[index];
    if (!row) return;
    const photoUrls = (row.photoUrls || []).filter((_, i) => i !== photoIndex);
    rows[index] = { ...row, photoUrls, photoUrl: photoUrls[0] || '' };
    this.setMaterialRows(rows);
  },

  onRemoveMaterialRow(e: WechatMiniprogram.BaseEvent) {
    this.setMaterialRows(
      this.data.materialRows.filter((_, i) => i !== Number(e.currentTarget.dataset.index)),
    );
  },

  /** 已领用的料不是端上草稿：删除要走服务端退库，不能只从界面上抹掉。 */
  onRemoveIssuedMaterial(e: WechatMiniprogram.BaseEvent) {
    const usageId = Number(e.currentTarget.dataset.id);
    const row = this.data.issuedMaterials.find((item) => item.id === usageId);
    if (!row || this.data.busy) return;
    wx.showModal({
      title: '删除并退回库存？',
      content: `${row.name} ×${row.qty}${row.unit || ''}将退回${row.warehouseName}，并留一条退料流水。`,
      success: async (res) => {
        if (!res.confirm) return;
        this.setData({ busy: true, materialError: '' });
        try {
          await repairs.removeUsedMaterial(this.data.id, usageId);
          wx.showToast({ title: '已删除并退库' });
          await this.load();
        } catch (error: any) {
          this.setData({ materialError: error?.message || '退料失败' });
        } finally {
          this.setData({ busy: false });
        }
      },
    });
  },

  onMaterialNote(e: WechatMiniprogram.Input) {
    this.setData({ materialNote: e.detail.value });
  },

  // ---------------- 小区库存选择器 ----------------

  /** 不带 index = 新加一行（从库存挑），带 index = 给这一行换材料 */
  onOpenSku(e: WechatMiniprogram.BaseEvent) {
    if (this.data.busy || this.data.uploading) return;
    const raw = e.currentTarget.dataset.index;
    const index = raw === undefined || raw === '' ? -1 : Number(raw);
    if (index < 0 && this.data.materialRows.length >= 10) {
      return wx.showToast({ icon: 'none', title: '每次最多添加 10 项' });
    }
    this.setData({ skuOpen: true, skuTargetIndex: index, skuKeyword: '', skuCategoryIndex: -1 });
    void this.loadSkus(true, this.warehouseId ?? undefined);
  },

  onCloseSku() {
    this.setData({ skuOpen: false });
  },

  skuRequest: 0,
  async loadSkus(force = false, warehouseId?: number) {
    if (
      this.allSkus.length &&
      !force &&
      this.warehouseId !== null &&
      this.data.skuWarehouseId === this.warehouseId
    ) {
      return this.applySkuFilter();
    }
    const sequence = ++this.skuRequest;
    this.setData({ skuLoading: true, skuError: '' });
    try {
      const resp = await repairs.stockOptions(this.data.id, warehouseId);
      if (sequence !== this.skuRequest) return;
      this.allSkus = resp.items;
      this.warehouseId = resp.warehouseId;
      // 分类与搜索覆盖同一份启用材料库，包括本仓零库存项。
      const seen: string[] = [];
      resp.items.forEach((item) => {
        const name = (item.category || '').trim() || '未分类';
        if (!seen.includes(name)) seen.push(name);
      });
      // 旧版接口没有 warehouses（灰度期间可能撞上），当成「不能切」处理，别在这里炸
      const warehouses = resp.warehouses || [];
      const stocked = warehouses.filter((item) => item.hasStock && item.id !== resp.warehouseId);

      this.setData({
        warehouseName: resp.warehouseName || '',
        skuTitle: resp.warehouseName ? `${resp.warehouseName}库存` : '未匹配到仓库',
        skuWarehouseId: resp.warehouseId,
        warehouses,
        skuWarehouseNames: warehouses.map(
          (item) =>
            `${item.name}${item.own ? '（本单默认）' : ''}${item.hasStock ? '' : '（暂无库存）'}`,
        ),
        skuWarehouseIndex: Math.max(0, warehouses.findIndex((item) => item.id === resp.warehouseId)),
        skuCategories: seen,
        skuCategoryIndex: -1,
        // 没仓 / 仓空都得说清是哪种，否则一屏「无货」看着就是坏了
        // 仓库按工单所在小区 / 管理处自动匹配（同小区仓 → 同管理处仓 → 公司总仓），
        // 匹配不到 = 仓都挂在别的管理处名下：请办公室在「库存与采购」给本管理处建仓，急用自己挑
        skuEmptyHint: !resp.warehouseId
          ? warehouses.length ? '请先选仓库核对库存。' : '暂无可用仓库，选中材料后可申购。'
          : resp.items.every(item => item.qty <= 0) && stocked.length
            ? `本仓暂无库存，可切换至「${stocked[0].name}」查看。` : '',
      });
      this.applySkuFilter();
    } catch (e: any) {
      if (sequence === this.skuRequest) this.setData({ skuError: e?.message || '库存加载失败' });
    } finally {
      if (sequence === this.skuRequest) this.setData({ skuLoading: false });
    }
  },

  onRetrySku() {
    this.loadSkus(true, this.warehouseId ?? undefined);
  },

  /**
   * 手动挑仓库。
   * 默认仓按工单所在小区 / 管理处自动匹配，匹配不到 / 匹配到的那个仓空了，
   * 维修工照样得能领到料 —— 不给这个口子，人就只能停在这儿等办公室。
   */
  onSwitchWarehouse(e: WechatMiniprogram.PickerChange) {
    const list = this.data.warehouses;
    if (this.data.skuLoading || !list.length) return;
    const value = e?.detail?.value;
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return;
    const index = Number(value);
    if (!Number.isInteger(index) || index < 0 || index >= list.length) return;
    const picked = list[index];
    if (!picked || picked.id === this.data.skuWarehouseId) return;
    this.allSkus = [];
    this.setData({ skuKeyword: '' });
    return this.loadSkus(true, picked.id);
  },

  onPickSkuCategory(e: WechatMiniprogram.BaseEvent) {
    const index = Number(e.currentTarget.dataset.index);
    this.setData({ skuCategoryIndex: this.data.skuCategoryIndex === index ? -1 : index }, () =>
      this.applySkuFilter(),
    );
  },

  applySkuFilter() {
    const kw = this.data.skuKeyword.trim().toLowerCase();
    const category =
      this.data.skuCategoryIndex >= 0 ? this.data.skuCategories[this.data.skuCategoryIndex] : '';
    const source = this.allSkus as WorkOrderStockOption[];
    const all = source.filter(
      (item) => !category || ((item.category || '').trim() || '未分类') === category,
    );
    const terms = kw.split(/\s+/);
    const matched = !kw ? all : all.filter(item => {
      const text = [item.name, item.spec, item.code, item.category, ...(item.aliases || [])]
        .filter(Boolean).join(' ').toLowerCase();
      return terms.every(term => text.includes(term));
    });
    this.filteredSkus = matched.slice().sort((a,b) =>
      Number(b.qty > 0) - Number(a.qty > 0) || compareStockOptionName(a,b));
    this.setData({ skuList: this.filteredSkus.slice(0, 30), skuTotal: matched.length });
  },

  filteredSkus: [] as WorkOrderStockOption[],
  onMoreSkus() {
    const start = this.data.skuList.length;
    if (start >= this.filteredSkus.length) return;
    const patch: Record<string, WorkOrderStockOption> = {};
    this.filteredSkus.slice(start, start + 30).forEach((row: WorkOrderStockOption,i: number) => { patch[`skuList[${start+i}]`] = row; });
    this.setData(patch);
  },

  onSkuKeyword(e: WechatMiniprogram.Input) {
    const skuKeyword = e.detail.value;
    // 搜索要覆盖全材料库，不能被刚才点过的「有货类别」悄悄挡住。
    this.setData({ skuKeyword, skuCategoryIndex: skuKeyword.trim() ? -1 : this.data.skuCategoryIndex }, () =>
      this.applySkuFilter(),
    );
  },

  /**
   * 照片点开看大图。urls 给整组才能左右滑 —— 一条 SKU 有正面/侧面/铭牌/包装，
   * 只给当前这张的话，现场想看铭牌确认型号就滑不出来。
   */
  onPreviewSkuPhoto(e: WechatMiniprogram.BaseEvent) {
    const url = String(e.currentTarget.dataset.url || '');
    const urls = ((e.currentTarget.dataset.urls || []) as string[]).filter(Boolean);
    const list = urls.length ? urls : url ? [url] : [];
    if (!list.length) return;
    wx.previewImage({ current: url || list[0], urls: list });
  },

  onPickSku(e: WechatMiniprogram.BaseEvent) {
    const sku = this.data.skuList[Number(e.currentTarget.dataset.index)];
    if (!sku || this.data.skuLoading) return;
    if (!this.warehouseId && this.data.warehouses.length) {
      return wx.showToast({ icon: 'none', title: '请先选仓库核对库存' });
    }
    const rows = this.data.materialRows.slice();
    const picked: MaterialRow = {
      ...emptyMaterialRow(),
      materialId: sku.materialId,
      name: sku.name,
      spec: sku.spec || '',
      unit: sku.unit,
      photoUrl: sku.photoUrl || '',
      photoUrls: (sku.photoUrls && sku.photoUrls.length ? sku.photoUrls : [sku.photoUrl || '']).filter(Boolean),
      code: sku.code,
      stockQty: sku.qty,
      warehouseId: this.warehouseId,
      warehouseName: this.data.warehouseName,
    };
    const index = this.data.skuTargetIndex;
    if (index < 0 || !rows[index]) {
      rows.push(picked);
    } else {
      rows[index] = { ...picked, qty: rows[index].qty };
    }
    this.setData({ skuOpen: false });
    this.setMaterialRows(rows);
  },

  /**
   * 提报缺料：只把「仓里没有 / 不够」的那几行报上去。
   * 够用的料不该混进采购申请 —— 办公室会照单去买本来就有的东西。
   */
  async onSubmitMaterial() {
    if (this.data.busy) return;
    try { await this.flushMaterialDraft(); } catch { return; }
    if (this.data.busy) return;
    const rows = collectRows(this.data.materialRows);
    if (!rows.length) {
      return this.setData({ materialError: '先添加至少一项材料' });
    }
    const bad = rows.find((row) => !Number.isFinite(row.qty) || row.qty <= 0);
    if (bad) {
      return this.setData({ materialError: `「${bad.name}」的数量要填大于 0 的数字` });
    }
    const { used, missing: shortage } = splitMaterialRows(rows);
    if (!shortage.length) {
      return this.setData({
        materialError: '这些料仓库里都够用，直接完工提交即可，不用报缺料',
      });
    }
    const applicationReason = this.data.materialNote.trim() || '现场维修材料不足，申请采购本单所缺材料';
    this.setData({ busy: true, materialError: '' });
    try {
      await repairs.needMaterial(this.data.id, {
        draftId: this.materialDraftId || undefined,
        draftVersion: this.materialDraftId ? this.materialDraftVersion : undefined,
        usedMaterials: used.map((row) => ({
          materialId: row.materialId,
          warehouseId: row.warehouseId,
          name: row.name,
          qty: row.qty,
          unit: row.unit,
          note: row.note,
        })),
        missingMaterials: shortage.map((row) => ({
          materialId: row.materialId,
          warehouseId: row.materialId ? row.warehouseId ?? undefined : undefined,
          // 申购行名称和型号分开给：办公室建档要分别落到 SKU 的名称和规格
          name: row.plainName,
          spec: row.materialId ? undefined : row.spec,
          qty: row.qty,
          unit: row.unit,
          note: row.note,
          photoUrls: row.photoUrls,
        })),
        note: applicationReason,
      });
      this.setData({ panel: '', fromComplete: false, materialNote: '' });
      this.materialDraftReady = false;
      this.setMaterialRows([], false);
      wx.showToast({ title: '已提交采购申请', icon: 'success' });
      wx.switchTab({ url: '/pages/my-orders/my-orders' });
    } catch (e: any) {
      this.setData({ materialError: e?.message || '提报失败' });
    } finally {
      this.setData({ busy: false });
    }
  },

  async onConfirmMaterial() {
    if (this.data.busy) return;
    const id = this.data.id;
    if (!this.materialDraftId) {
      return this.setData({ materialError: '当前服务尚未支持即时领用，已保留草稿，可随完工提交扣库。' });
    }
    this.setData({ busy: true, materialError: '' });
    try {
      const result = await repairs.issueMaterialDraft(id, this.materialDraftId, this.materialDraftVersion);
      this.materialDraftVersion = result.version;
      this.setMaterialRows([], false);
      this.allSkus = [];
      this.setData({ materialNote: '' });
      const detail = await repairs.detail(id);
      this.setData({ issuedMaterials: detail.materialUsages || [], panel: this.data.fromComplete ? 'complete' : '', completeAnchor: this.data.fromComplete ? 'materialsStep' : '', fromComplete: false });
      wx.showToast({ title: '已领用并扣库' });
    } catch (error: any) {
      const draft = await repairs.materialDraft(id).catch(() => null);
      if (draft && !draft.rows.length) {
        this.materialDraftId = draft.draftId || 0;
        this.materialDraftVersion = draft.version;
        this.setMaterialRows([], false);
        const detail = await repairs.detail(id).catch(() => null);
        if (detail) this.setData({ issuedMaterials: detail.materialUsages || [] });
        this.setData({ materialError: '草稿已清空，请核对已领用清单，勿重复领用。' });
      } else this.setData({ materialError: error?.message || '领用结果未确认，请刷新核对' });
    } finally { this.setData({ busy: false }); }
  },

  async onMaterialPrimaryAction() {
    if (this.data.busy || this.confirmingMaterials || this.data.uploading) return;
    this.confirmingMaterials = true;
    try {
      if (!this.data.materialRows.length || this.data.materialRows.some(r => !r.name.trim() || !(Number(r.qty) > 0))) {
        return this.setData({ materialError: '请补全材料名称和数量' });
      }
      const normalize = (v?: string | null) => (v || '').trim().toLowerCase();
      for (const [index,row] of this.data.materialRows.entries()) {
        if (row.materialId) continue;
        if (!this.allSkus.length) await this.loadSkus(true, this.warehouseId ?? undefined);
        if (this.data.skuError) return this.setData({materialError: '材料库加载失败，请重试后再申购'});
        const exact = (this.allSkus as WorkOrderStockOption[]).find(sku =>
          normalize(sku.code) === normalize(row.name) ||
          (normalize(sku.name) === normalize(row.name) && normalize(sku.spec) === normalize(row.spec)));
        if (exact) {
          this.setData({skuTargetIndex: index, skuOpen: true, skuKeyword: exact.code || exact.name, skuCategoryIndex: -1});
          this.applySkuFilter();
          return this.setData({materialError: '已匹配到同名同规格材料，请选择已有 SKU'});
        }
      }
      const expected = this.data.hasShortage;
      const preview = JSON.stringify(splitMaterialRows(collectRows(this.data.materialRows)));
      try { await this.flushMaterialDraft(); } catch { return; }
      if (expected !== this.data.hasShortage || (expected &&
          preview !== JSON.stringify(splitMaterialRows(collectRows(this.data.materialRows))))) {
        return this.setData({ materialError: '库存已更新，请核对领用和申购数量后再确认' });
      }
      if (!this.data.hasShortage) return await this.onConfirmMaterial();
      const generation = this.materialDraftGeneration;
      const choice = await wx.showModal({
        title: '提交采购申请？',
        content: (this.data.hasStockUsage ? '有货部分立即扣库，缺少部分申购。' : '') +
          '工单将退回工单池等待到货，本次不会提交完工。未提交的完工内容将丢失。',
        confirmText: '确认申购', cancelText: '继续修改',
      });
      if (choice.confirm && generation === this.materialDraftGeneration) await this.onSubmitMaterial();
    } finally { this.confirmingMaterials = false; }
  },
  confirmingMaterials: false,

  onFeeInput(e: WechatMiniprogram.Input) {
    this.setData({
      feeYuan: e.detail.value,
      feeRuleCode: '',
      feeSuggestionText: '',
      errorMsg: '',
    });
  },

  async onComplete() {
    if (this.data.busy || this.data.uploading) return;
    if (this.data.hasShortage || this.data.materialRows.some(r => !r.name.trim())) {
      this.setData({ panel: 'material', fromComplete: true, materialError: '请先处理缺料或移除未使用的材料' });
      return;
    }
    this.invalidateSummary();
    const fee = this.data.feeYuan.trim();
    if (fee && (!Number.isFinite(Number(fee)) || Number(fee) < 0)) {
      return this.setData({ errorMsg: '收费金额填写不正确' });
    }
    // 微信订阅授权需要在点击事件内发起，不能放在保存草稿的 await 后。
    const subscribeSettled = askOrderSubscribe().catch(() => false);
    if (this.materialDraftReady) {
      try { await this.flushMaterialDraft(); } catch { return this.setData({ errorMsg: '用料尚未保存，请返回用料记录重试' }); }
    }
    if (this.data.busy || this.data.uploading) return;
    const shortage = this.data.materialRows.find((row) => {
      const qty = Number(row.qty);
      return !row.materialId || !Number.isFinite(qty) || qty <= 0 || qty > row.stockQty;
    });
    if (shortage) {
      return this.setData({
        errorMsg: `“${shortage.name}”当前库存不足，请在第 3 步核对用料。`,
      });
    }
    // 从库存领的料才带 warehouseId：后端按它扣库存、记出库流水；
    // 用的是「这一行选中时所在的仓」——选料途中切过仓库，共用一个 id 会扣到别的仓去。
    // 手填的（仓里没有）不带，只留个名字在维修记录里
    const used = collectRows(this.data.materialRows)
      .filter((row) => Number.isFinite(row.qty) && row.qty > 0)
      .map((row) => ({
        materialId: row.materialId,
        warehouseId: row.materialId ? row.warehouseId ?? undefined : undefined,
        name: row.name,
        qty: row.qty,
        unit: row.unit,
        note: row.note,
      }));

    /*
     * 刚干完一单，正等着下一单 —— 这时补订阅额度同意率最高。
     * 必须在这次点击里同步发起，放到 complete 请求之后微信就不认了（见 utils/unread.ts）。
     *
     * **但要拿住这个 Promise**：它弹的是微信自己的授权框，而微信同一时刻只显示一个弹窗，
     * 提交成功后紧接着 wx.showModal 会被它吞掉 —— 面板还开着、按钮又能按，
     * 在维修工看来就是「点了没反应」，于是连点，第二第三次各挨一个 400
     * （2026-09-04 线上日志：45 号单 01:18:01 成功、:07 与 :31 各一次 400）。
     * 所以成功后先关面板给出可见反馈，再等授权框收场才弹结果。
     */
    // 同一次填写复用同一个令牌：连点两下、弱网自动重试时服务端只认第一次，
    // 不会再扣一遍库存（库存错账事后没人对得回来）
    if (!this.completeIdempotencyKey) {
      this.completeIdempotencyKey = `staff-${this.data.id}-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 8)}`;
    }
    this.setData({ busy: true, errorMsg: '' });
    try {
      await repairs.complete(this.data.id, {
        idempotencyKey: this.completeIdempotencyKey,
        actionNote: this.data.actionNote || undefined,
        repairContent: this.data.actionNote || undefined,
        faultLocation: this.data.faultLocation.trim() || undefined,
        faultSymptom: this.data.faultSymptom.trim() || undefined,
        feeCents: fee ? Math.round(Number(fee) * 100) : undefined,
        feeRuleCode: this.data.feeRuleCode || undefined,
        aiAssist: this.data.aiAssistTrace || undefined,
        materials: used.length ? used : undefined,
        resultAttachments: this.data.resultAttachments,
      });
      const orderNo = this.data.detail?.workOrder.orderNo || '';
      /**
       * **令牌不能在这里清掉**：清了之后再点一次「提交完工」会生成新令牌，
       * 服务端认不出是同一次提交，走到状态校验直接 400
       * （2026-09-04 线上日志：45 号单 01:18:01 成功、:07 和 :31 各挨了一次 400）。
       * 留着它，重复点只会原样返回上次结果。真正换单/撤回后重填时才换新的（见 load）。
       * 同时立刻收起面板，让人看不到那个还能再按一次的按钮。
       */
      this.appliedDraftBatchId = null;
      // 先收面板：哪怕后面所有提示都被订阅授权框吞掉，也一定看得出这一步结束了
      this.setData({ panel: '', busy: false });
      /*
       * 提交完就**自动**回工单池，不要再让人在弹窗上点一下「返回」
       * （2026-09-04 反馈：提交完还停在完工界面）。缺料那条路早就是这么做的。
       * 等订阅授权框收场再跳：微信同一时刻只显示一个弹窗，抢在它前面跳会两头都闪。
       */
      await subscribeSettled;
      rememberPoolMode('pool');
      // 让工单池落在「工单池」那一档，而不是他上次停留的「已完结」
      markPoolTabTapped();
      wx.switchTab({
        url: '/pages/pool/pool',
        complete: () => wx.showToast({ title: '已提交完工', icon: 'success' }),
      });
    } catch (e: any) {
      const message = String(e?.message || '');
      this.setData({
        errorMsg: /stock(?: lot)? is insufficient/i.test(message)
          ? '所选材料的实时库存不足，请返回用料记录重新选择，或联系办公室核对库存。'
          : message || '提交失败',
      });
    } finally {
      this.setData({ busy: false });
    }
  },
});
