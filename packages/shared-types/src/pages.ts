// 页面注册表：权限矩阵、后台菜单过滤、员工端底部入口、租户可用页面勾选共用同一份 key。
// 新增页面时在这里登记，pageKey 一经上线不要改（数据库 role_permissions 按它存储）。
//
// 两组页面：
//   · ADMIN_PAGES —— 网站后台的菜单
//   · STAFF_APP_PAGES —— 员工端小程序的入口，key 一律 `app:` 前缀
// 合并成一份是因为「这个角色能看到什么」本来就是一件事：2026-08-26 之前后台矩阵
// 只管网站，小程序端另按身份硬编码，于是后台把人改成维修工、端上底部纹丝不动。

export type PermissionAction = 'view' | 'edit' | 'delete';

export interface AdminPageDef {
  /** 稳定标识，存库用 */
  key: string;
  /** 菜单/矩阵显示名 */
  label: string;
  /** 菜单分组名 */
  group: string;
  /** 权限矩阵里这一行的说明（不填就显示分组名） */
  hint?: string;
  /**
   * 勾中之后还能再细分的动作。不填 = 默认的「编辑（含新增）」+「删除」两档；
   * 空数组 = 这一格只有「给 / 不给」（如养护单查验：勾中就是能查验签字）。
   */
  actions?: Array<{ field: 'canEdit' | 'canDelete'; label: string; hint?: string }>;
}

/** 后台页面默认的两档细分动作 */
export const DEFAULT_ADMIN_PAGE_ACTIONS: NonNullable<AdminPageDef['actions']> = [
  { field: 'canEdit', label: '编辑（含新增）' },
  { field: 'canDelete', label: '删除' },
];

/** 企业端页面（参与角色权限矩阵与租户可用页面勾选） */
export const ADMIN_PAGES: AdminPageDef[] = [
  { key: 'dashboard', label: '工作台', group: '总览' },
  { key: 'reports', label: '报表查询', group: '分析' },
  {
    key: 'work-orders',
    label: '工单管理',
    group: '报修养护',
    hint: '办公室办理、派单、撤回与作废；永久删除仅系统管理员可用',
    actions: [
      {
        field: 'canEdit',
        label: '办理与调度（含新增、派单、撤回、作废）',
        hint: '作废会退回已领用库存并排除统计，但记录仍可筛选查看。小程序端的派单、撤回、作废在下面「邻修小程序页面权限」里分别勾',
      },
    ],
  },
  {
    key: 'maintenance-orders',
    label: '养护单',
    group: '报修养护',
    hint: '按工单开《房屋修理养护任务单》、打印',
    actions: [
      { field: 'canEdit', label: '编辑（含开单）' },
      {
        field: 'canDelete',
        label: '删除/作废养护单',
        hint: '从正常列表中排除并保留审计记录，允许原工单重新开养护单',
      },
    ],
  },
  {
    key: 'maintenance-inspect',
    label: '养护单查验（签字）',
    group: '报修养护',
    // 勾中即可查验，不再分档：这一格表达的就是「他是那个签字的人」（物业经理）。
    // 和「养护单」分开是有意的 —— 填单的人自己查验自己，三方签字就白签了。
    hint: '勾中 = 可以查验并手写签名（物业经理）',
    actions: [],
  },
  {
    key: 'experience-notes',
    label: '维修经验总结',
    group: '报修养护',
    hint: '按管理处和报修类别共享图文经验；角色权限仅在本角色数据范围内生效',
    actions: [
      { field: 'canEdit', label: '编辑笔记', hint: '新建、修改标题、正文、步骤、注意事项和图片' },
    ],
  },
  { key: 'business', label: '前台收费', group: '收费办理' },
  { key: 'invoice-account', label: '开票账号配置', group: '收费办理', actions: [{ field: 'canEdit', label: '办理' }] },
  { key: 'hmpay', label: '河马付账号配置', group: '收费办理', actions: [{ field: 'canEdit', label: '办理' }] },
  { key: 'fees', label: '物业费', group: '收费办理' },
  {
    key: 'bills',
    label: '账单与待缴',
    group: '收费办理',
    hint: '账单查询、跟进提醒与催缴通知（打印 / 短信）；独立页面权限，不再借用「物业费」',
    actions: [{ field: 'canEdit', label: '催缴 / 生成通知' }],
  },
  {
    key: 'meters',
    label: '抄表管理',
    group: '收费办理',
    hint: '仪表档案、拍照抄表、识别结果复核、水电费应收与收款记账',
    actions: [
      { field: 'canEdit', label: '建档 / 抄表 / 收款', hint: '新增和修改仪表、补录与修正读数、登记收款' },
      { field: 'canDelete', label: '作废记录', hint: '作废抄表记录和未收款账单；已收款账单不能直接删' },
    ],
  },
  { key: 'apartment-cashier', label: '公寓收费台', group: '收费办理', actions: [{ field: 'canEdit', label: '收费与红冲' }] },
  {
    key: 'family-cars',
    label: '亲情车管理',
    group: '车辆管理',
    hint: '亲情车清册、登记、资料上传、办公室审核、到期停用',
    actions: [{ field: 'canEdit', label: '登记与办公室审核', hint: '登记亲情车、上传资料、办公室审核、续登、提前停用' }],
  },
  {
    key: 'family-cars-approve',
    label: '亲情车经理审核',
    group: '车辆管理',
    // 和「亲情车管理」分开：登记的人不该能自己批准自己（同养护单查验）
    hint: '勾中 = 物业经理审核亲情车，通过后自动开通车库',
    actions: [{ field: 'canEdit', label: '审核通过 / 退回' }],
  },
  { key: 'patrol', label: '地点巡检', group: '安保巡检', actions: [{ field: 'canEdit', label: '班组和计划管理' }] },
  { key: 'patrol-settings', label: '巡检配置', group: '安保巡检', actions: [{ field: 'canEdit', label: '修改巡检配置' }] },
  { key: 'materials', label: '材料 SKU 库', group: '库存与盘点' },
  { key: 'inventory', label: '库存与采购', group: '库存与盘点' },
  {
    key: 'stocktakes',
    label: '库存盘点',
    group: '库存与盘点',
    hint: '发起盘点、查看报告并复核库存差异',
    actions: [
      { field: 'canEdit', label: '盘点与复核', hint: '发起盘点、录入实盘数量、提交和复核差异' },
    ],
  },
  { key: 'properties', label: '房产与业主', group: '档案' },
  { key: 'owners', label: '业主审核', group: '档案' },
  { key: 'users', label: '用户管理', group: '档案' },
  { key: 'roles', label: '业务角色', group: '档案' },
  { key: 'offices', label: '管理处', group: '档案' },
  { key: 'qr', label: '楼栋报修码', group: '系统' },
  { key: 'settings', label: '系统设置', group: '系统' },
  { key: 'intranet', label: '内网应用', group: '系统' },
  {
    key: 'logs',
    label: '日志管理',
    group: '系统',
    hint: '登录与重要操作日志、使用情况、负载和异常告警',
    actions: [],
  },
];

export const ADMIN_PAGE_KEYS = ADMIN_PAGES.map((p) => p.key);

/**
 * 页面分组的**单一事实来源**：分组标题与顺序和首页菜单（components/Shell.tsx 的 GROUPS）一致，
 * 权限模板 / 角色编辑界面直接按这里分组展示，不再各自维护一份。
 *
 * 新加后台页面必须登记进某个 pageKeys，否则 `pages-registry` 回归测试会失败 ——
 * 这是为了防止再出现「新页面没进权限矩阵、根本没法授权」。
 * pageKeys 的组内顺序 = 首页菜单里的组内顺序。
 */
export interface PageGroupDef {
  /** 分组标题，与 Shell.tsx 菜单分组一致 */
  title: string;
  /** 组内页面 key，顺序即展示顺序；空数组 = 该分组只有小程序入口，没有后台页面 */
  pageKeys: string[];
}

export const PAGE_GROUPS: PageGroupDef[] = [
  { title: '总览', pageKeys: ['dashboard'] },
  { title: '收费办理', pageKeys: ['business', 'invoice-account', 'hmpay', 'meters', 'apartment-cashier', 'bills', 'fees'] },
  { title: '车辆管理', pageKeys: ['family-cars', 'family-cars-approve'] },
  { title: '门禁管理', pageKeys: [] },
  { title: '报修养护', pageKeys: ['work-orders', 'maintenance-orders', 'maintenance-inspect', 'experience-notes'] },
  { title: '安保巡检', pageKeys: ['patrol', 'patrol-settings'] },
  { title: '库存与盘点', pageKeys: ['inventory', 'stocktakes', 'materials'] },
  { title: '分析', pageKeys: ['reports'] },
  { title: '档案', pageKeys: ['properties', 'owners', 'users', 'roles', 'offices'] },
  { title: '系统', pageKeys: ['qr', 'settings', 'intranet', 'logs'] },
];

/** 页面属于哪个分组（只对后台页面有意义）；登记漏了返回 undefined，由回归测试兜住。 */
export const pageGroupOf = (pageKey: string) =>
  PAGE_GROUPS.find((group) => group.pageKeys.includes(pageKey))?.title;

/**
 * 员工端小程序的入口。哪个角色看到哪几格，**只由这里的勾选决定**，端上不写死。
 *
 * 为什么「工单池」和「派单台」是两格、审批分两格：
 * 这些是真正不同的动作，不是同一个动作的两种叫法。维修工把单领到自己名下（接单），
 * 办公室把单指派给别人（派单）；采购申请要先过经理、再过采购。
 * 早先把它们并成一格、另设一个「角色类型」字段去区分，等于让配置的人多填一个字段
 * 才能表达本来勾一下就能表达的事 —— 2026-08-26 拆开，类型字段随之删除。
 *
 * 「我的」页不在此列：任何人都要能看到自己的资料和退出登录。
 * 「删除」一档对小程序没有意义，矩阵里只勾查看/操作两档。
 */
export const STAFF_APP_PAGES: StaffAppPageDef[] = [
  {
    key: 'app:staff-login', label: '员工 App 登录', hint: '允许用 PMS 员工账号登录 Android App',
  },
  { key: 'app:patrol', label: 'App 地点巡检', hint: '查看所在班组的巡检任务和报告', editLabel: '执行巡检' },
  {
    key: 'app:dispatch',
    label: '派单台',
    hint: '看待派单的活',
    editLabel: '派单',
    editHint: '把单指派给维修工、改期限',
  },
  {
    // 2026-09-05 Mike：派单、撤回、作废要能分别授权。原来撤回和作废都跟着「派单」走，
    // 想让某人能撤回但不能派单（或反过来）做不到。这两格勾中即生效，不分查看/操作。
    key: 'app:order-rollback',
    label: '撤回工单',
    hint: '勾中即可把处理错的工单退回上一步；退到哪一步、要不要退料由系统算好再确认',
  },
  {
    key: 'app:order-void',
    label: '作废工单',
    hint: '勾中即可作废工单：退回已领用库存、排除统计，记录仍可查',
  },
  {
    key: 'app:pool',
    label: '工单池',
    hint: '看还没人接的活',
    editLabel: '接单',
    editHint: '把单领到自己名下',
  },
  {
    key: 'app:my-orders',
    label: '在手工单',
    hint: '派给自己、由自己处理的工单',
    editLabel: '处理工单',
    editHint: '完工、报缺料、回填处理结果',
  },
  {
    key: 'app:maintenance-sign',
    label: '养护单签字任务',
    hint: '查看并签署指定给本人的填单人或修理人任务',
  },
  {
    key: 'app:maintenance-inspect',
    label: '养护单查验',
    hint: '勾中即可查看完整养护单、手写签名并提交查验',
  },
  {
    key: 'app:my-repairs',
    label: '我的报修',
    hint: '查看自己替住户或巡查提交的报修进度',
  },
  {
    key: 'app:repair-create',
    label: '报修',
    hint: '替住户提单',
  },
  {
    key: 'app:inventory',
    label: '材料与库存',
    hint: '查还有几个、看采购进度',
    editLabel: '改材料 / 提采购',
    editHint: '补 SKU 资料和照片、发起采购申请',
  },
  {
    key: 'app:stocktakes',
    label: '库存盘点',
    hint: '查看盘点任务和盘点报告',
    editLabel: '现场盘点 / 提交',
    editHint: '扫码录入实盘数量并提交办公室复核',
  },
  {
    // 和「材料与库存」分成两格：那一格是「现场查还有几个」，人人都该有；
    // 这一格是「改材料档案」—— 改错名称型号会影响全公司的编码和统计，
    // 所以谁能进材料 SKU 库要单独勾（2026-09-01 要求）
    key: 'app:materials',
    label: '材料 SKU 库',
    hint: '看全部材料档案：编码、型号、别名、参考成本',
    editLabel: '改 SKU',
    editHint: '改名称型号、补照片和参数、停用',
  },
  {
    // 2026-11 拆分：原来「采购审批（经理这一步）」一个 key 同时挂着采购和收费两条链，
    // 勾了采购就顺带能批停车续期 / 亲情车 / 新办车牌。现在按业务拆成两格，各自授权。
    key: 'app:approve-purchase-manager',
    label: '采购·经理审核',
    hint: '看待经理审批的采购单、调拨单',
    editLabel: '批 / 驳回',
    editHint: '采购申请要先过这一步',
  },
  {
    key: 'app:approve-business-manager',
    label: '收费·经理审核',
    hint: '看亲情车登记待审、新办车牌待审',
    editLabel: '通过 / 退回',
    editHint: '收费类业务要过经理这一步',
  },
  {
    // 兼容键：拆分前的旧 key。所有判断都写成「新 key 或旧 key 任一命中」，
    // 所以已经授权过的角色照旧能用。新角色不要再勾它（勾选列表里已隐藏）。
    key: 'app:approve-manager',
    legacy: true,
    label: '采购审批（经理这一步）',
    hint: '看待经理审批的采购单（旧键，仅兼容已有授权）',
    editLabel: '批 / 驳回',
    editHint: '采购申请要先过这一步',
  },
  {
    key: 'app:family-car-approve',
    label: '亲情车经理审批',
    hint: '看亲情车登记和资料，通过后自动开通车库并续期一年',
    editLabel: '通过 / 退回',
    editHint: '通过后立刻下发车库授权',
  },
  {
    key: 'app:approve-purchaser',
    label: '采购审批（采购这一步）',
    hint: '看经理批完、待采购确认的单',
    editLabel: '批 / 驳回',
    editHint: '经理批完之后的第二步',
  },
  {
    key: 'app:messages',
    label: '消息中心',
    hint: '派单通知、催办提醒',
  },
  {
    key: 'app:experience-notes',
    label: '维修经验总结',
    hint: '查看管理处与报修类别共享的图文经验；该类别默认维修工自动拥有查看权',
    editLabel: '编辑笔记',
    editHint: '新建、修改图文经验；该类别默认维修工自动拥有编辑权',
  },
  {
    key: 'app:apartment-cashier',
    label: '公寓收费工作台',
    hint: '按房间收电费、房租、停车费并出小票；只看自己数据范围内的小区',
    editLabel: '收款 / 红冲',
    editHint: '不勾只能查房间和历史缴费，收不了钱、红冲不了',
  },
  {
    key: 'app:meters',
    label: '抄表',
    hint: '查看仪表档案、历史读数和欠费；按数据范围只看自己小区',
    editLabel: '拍照抄表 / 提交',
    editHint: '现场拍照识别读数、核对原图后提交；不勾只能看历史',
  },
];

/**
 * 不受 tenants.enabled_pages 裁剪的后台页面：公司自己的配置项（订阅消息模板、
 * 自动验收时限），平台「可用页面」勾不勾都得能进 —— 勾漏了整家公司就配不了通知。
 */
export const ALWAYS_ENABLED_PAGES: string[] = ['settings', 'invoice-account', 'hmpay', 'logs', 'experience-notes'];

export const STAFF_APP_PAGE_KEYS = STAFF_APP_PAGES.map((p) => p.key);

/** 权限矩阵可勾选的全部页面（后台 + 员工端） */
export const ALL_PAGE_KEYS = [...ADMIN_PAGE_KEYS, ...STAFF_APP_PAGE_KEYS];

export const isStaffAppPageKey = (key: string) => key.startsWith('app:');

export interface StaffAppPageDef {
  /** 稳定标识，存库用；一律 `app:` 前缀 */
  key: string;
  /** 矩阵显示名 */
  label: string;
  /** 「查看」这一档在干什么 */
  hint: string;
  /** 「编辑」一档的叫法；不填 = 这一页没有操作权可分 */
  editLabel?: string;
  editHint?: string;
  /**
   * 已拆分的旧 key：留在目录里只是为了旧数据还能查到标签，
   * 权限勾选列表里不再出现（判断处一律「新 key 或旧 key 任一命中」）。
   */
  legacy?: boolean;
}

/**
 * 开箱即用的几个角色和它们的入口。**只是初始值** —— 名字、勾选、数据范围
 * 都可以在「业务角色」页随便改，改完不会被任何东西覆盖回去。
 *
 * 'v' = 只看，'e' = 看 + 能动手。
 */
export const DEFAULT_ROLE_TEMPLATES: {
  name: string;
  remark: string;
  appPages: Record<string, 'v' | 'e'>;
  adminPages?: Record<string, 'v' | 'e'>;
}[] = [
  {
    name: '维修工',
    remark: '接单、完工、报缺料；不进网站后台',
    appPages: {
      'app:pool': 'e',
      'app:my-orders': 'e',
      'app:my-repairs': 'v',
      'app:repair-create': 'v',
      'app:stocktakes': 'e',
      'app:maintenance-sign': 'v',
      'app:messages': 'v',
      'app:meters': 'e',
    },
  },
  {
    name: '物业办公室',
    remark: '派单、撤回、作废、管材料与库存、提采购申请',
    appPages: {
      'app:dispatch': 'e',
      'app:order-rollback': 'v',
      'app:order-void': 'v',
      'app:maintenance-sign': 'v',
      'app:inventory': 'e',
      'app:stocktakes': 'e',
      'app:materials': 'e',
      'app:my-repairs': 'v',
      'app:repair-create': 'v',
      'app:messages': 'v',
      'app:meters': 'e',
    },
    adminPages: {
      dashboard: 'v',
      'work-orders': 'e',
      'maintenance-orders': 'e',
      'experience-notes': 'e',
      materials: 'e',
      inventory: 'e',
      stocktakes: 'e',
      properties: 'v',
      qr: 'v',
      meters: 'e',
    },
  },
  {
    name: '物业经理',
    remark: '派单 + 采购审批（经理这一步）+ 后台各页',
    appPages: {
      'app:dispatch': 'e',
      'app:order-rollback': 'v',
      'app:order-void': 'v',
      'app:inventory': 'e',
      'app:stocktakes': 'e',
      'app:materials': 'e',
      'app:approve-purchase-manager': 'e',
      'app:approve-business-manager': 'e',
      'app:my-repairs': 'v',
      'app:repair-create': 'v',
      'app:messages': 'v',
      'app:maintenance-inspect': 'v',
      'app:meters': 'e',
    },
    adminPages: {
      dashboard: 'v',
      reports: 'v',
      'work-orders': 'e',
      'maintenance-orders': 'e',
      'experience-notes': 'e',
      'maintenance-inspect': 'v',
      business: 'e',
      fees: 'e',
      bills: 'e',
      meters: 'e',
      materials: 'e',
      inventory: 'e',
      stocktakes: 'e',
      properties: 'e',
      owners: 'e',
      qr: 'e',
      logs: 'v',
    },
  },
  {
    name: '采购经理',
    remark: '采购审批（采购这一步）+ 材料库存',
    appPages: {
      'app:inventory': 'e',
      'app:stocktakes': 'e',
      'app:materials': 'e',
      'app:approve-purchaser': 'e',
      'app:messages': 'v',
    },
    adminPages: { dashboard: 'v', materials: 'e', inventory: 'e', stocktakes: 'e' },
  },
  {
    name: '保安',
    remark: '只替住户报修，看自己报的单',
    appPages: {
      'app:repair-create': 'v',
      'app:my-repairs': 'v',
      'app:messages': 'v',
    },
  },
  {
    name: '居委会',
    remark: '只替住户报修，看自己报的单',
    appPages: {
      'app:repair-create': 'v',
      'app:my-repairs': 'v',
      'app:messages': 'v',
    },
  },
  {
    name: '业委会',
    remark: '只替住户报修，看自己报的单',
    appPages: {
      'app:repair-create': 'v',
      'app:my-repairs': 'v',
      'app:messages': 'v',
    },
  },
];

/** 角色数据范围类型 */
export enum RoleDataScope {
  /** 全公司 */
  ALL = 'all',
  /** 指定管理处（自动含其下全部小区，含之后新增的） */
  OFFICES = 'offices',
  /** 指定小区 */
  COMMUNITIES = 'communities',
}

export const ROLE_DATA_SCOPE_LABELS: Record<string, string> = {
  [RoleDataScope.ALL]: '全公司',
  [RoleDataScope.OFFICES]: '指定管理处',
  [RoleDataScope.COMMUNITIES]: '指定小区',
};

/** 单页三档权限 */
export interface PagePermission {
  pageKey: string;
  canView: boolean;
  canEdit: boolean;
  canDelete: boolean;
}

/** /auth/me 下发的后台访问能力（后端 ResolvedAccess 的裁剪版） */
export interface AdminAccess {
  isPlatformAdmin: boolean;
  isTenantAdmin: boolean;
  pages: Record<string, { view: boolean; edit: boolean; delete: boolean }>;
  scopeAll: boolean;
  communityIds: number[] | null;
  enabledPages: string[] | null;
  /** 可切换的管理处（顶栏切换器选项；按本体权限算，不受当前视角影响） */
  offices: Array<{ id: number; name: string }>;
  /** 生效中的管理处视角（x-acting-office-id）；null = 全部 */
  actingOfficeId: number | null;
}
