// 页面注册表（与 packages/shared-types/src/pages.ts 同源，调整需双向同步）。
// pageKey 一经上线不要改：role_permissions / tenants.enabled_pages 按它存储。
//
// 两组：ADMIN_PAGE_KEYS = 网站后台菜单；STAFF_APP_PAGE_KEYS = 员工端小程序入口
// （`app:` 前缀）。同一张权限表管两端，「这个角色能看到什么」只有一处配置。

export type PermissionAction = 'view' | 'edit' | 'delete';

/** 企业端页面 key（参与角色权限矩阵与租户可用页面勾选） */
export const ADMIN_PAGE_KEYS = [
  'dashboard', // 工作台
  'reports', // 报表查询（工单 / 人员 / 库存 / 材料使用）
  'work-orders', // 工单管理
  'maintenance-orders', // 养护单（房屋修理养护任务单）：填单 / 打印
  'maintenance-inspect', // 养护单查验（物业经理签字），单独一格：填单的人不该能自己查验自己
  'experience-notes', // 维修经验总结（按管理处 + 报修类型共享）
  'business', // 前台收费
  'invoice-account', // 开票账号配置
  'hmpay', // 河马付账号配置
  'fees', // 物业费（账单 / 收费标准 / 欠费）
  'bills', // 账单与待缴（查询 / 跟进提醒 / 催缴通知）；独立页面权限，不再借用 fees
  'meters', // 抄表管理（仪表档案 / 抄表记录 / 水电费记账）
  'apartment-cashier', // 公寓收费台（收费 / 明细 / 报表 / 对账）
  'family-cars', // 亲情车管理（清册 / 登记 / 办公室审核）
  'family-cars-approve', // 亲情车经理审核，单独一格：登记的人不该能自己批准自己
  'patrol',
  'patrol-settings',
  'materials', // 材料 SKU 库
  'inventory', // 库存与采购
  'stocktakes', // 库存盘点（发起、报告、复核）
  'properties', // 房产与业主
  'owners', // 业主审核
  'users', // 用户管理
  'roles', // 角色管理
  'offices', // 管理处
  'qr', // 楼栋报修码
  'settings', // 系统设置
  'intranet', // 内网应用（独立页面权限，不再借 settings）
  'logs', // 日志管理、使用分析与异常监控
] as const;

export type AdminPageKey = (typeof ADMIN_PAGE_KEYS)[number];

/**
 * 页面分组的单一事实来源（与 packages/shared-types/src/pages.ts 的 PAGE_GROUPS 同源同序）：
 * 分组标题/顺序 = 首页菜单（neighbor-web Shell.tsx 的 GROUPS），权限界面按这里分组展示。
 * 新加后台页面必须登记进某个 pageKeys —— modules/access/role-template.test.ts 的
 * pages-registry 回归会拦住漏配，避免再出现「新页面不在权限矩阵里、没法授权」。
 */
export interface PageGroupDef {
  title: string;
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

/** 页面属于哪个分组；登记漏了返回 undefined，由回归测试兜住。 */
export const pageGroupOf = (pageKey: string) =>
  PAGE_GROUPS.find((group) => group.pageKeys.includes(pageKey))?.title;

/**
 * 员工端小程序的入口 key。哪个角色能看到哪几格、能不能动手，**只由角色矩阵决定** ——
 * 后端接口也按这些 key 鉴权，不再有「业务身份」那一层（详见 shared-types/src/pages.ts）。
 * 「我的」页人人可见，不参与勾选。
 */
export const STAFF_APP_PAGE_KEYS = [
  'app:staff-login',
  'app:patrol',
  'app:dispatch', // 派单台（派单）
  'app:order-rollback', // 撤回工单（勾中即生效；2026-09-05 从「派单」里拆出来单独授权）
  'app:order-void', // 作废工单（同上）
  'app:pool', // 工单池（接单）
  'app:my-orders', // 在手工单（派给本人、由本人处理）
  'app:maintenance-sign', // 养护单内部签字任务（填单人 / 修理人）
  'app:maintenance-inspect', // 养护单查验（物业经理查看、签字）
  'app:my-repairs', // 我的报修（本人提交的报修进度）
  'app:repair-create', // 报修
  'app:inventory', // 材料与库存（现场查存量、看采购进度）
  'app:stocktakes', // 库存盘点（现场扫码、提交复核）
  'app:materials', // 材料 SKU 库（看/改材料档案，单独一格）
  'app:approve-manager', // 采购审批（经理这一步）—— 旧 key，仅兼容已有授权（判断处新/旧任一命中）
  'app:approve-purchase-manager', // 采购·经理审核（采购单、调拨单的经理这一步）
  'app:approve-business-manager', // 收费·经理审核（亲情车登记待审、新办车牌待审）
  'app:approve-purchaser', // 采购审批（采购这一步）
  'app:messages', // 消息中心
  'app:experience-notes', // 维修经验总结（查看/编辑；默认维修工无需额外授权）
  'app:apartment-cashier', // 公寓收费工作台（按房间收电费/房租/停车费，出小票）
  'app:meters', // 抄表（拍照识别读数、提交记录、看历史）
  'app:family-car-approve', // 亲情车经理审批（看资料、通过后开通车库）
] as const;

export type StaffAppPageKey = (typeof STAFF_APP_PAGE_KEYS)[number];

/** 权限矩阵可勾选的全部页面 */
/**
 * 不受 tenants.enabled_pages 裁剪的后台页面：公司自己的配置项（订阅消息模板、
 * 自动验收时限），平台「可用页面」勾不勾都得能进 —— 勾漏了整家公司就配不了通知。
 */
export const ALWAYS_ENABLED_PAGES: string[] = ['settings', 'invoice-account', 'hmpay', 'logs', 'experience-notes'];

export const ALL_PAGE_KEYS = [...ADMIN_PAGE_KEYS, ...STAFF_APP_PAGE_KEYS] as const;

export const isStaffAppPageKey = (key: string) => key.startsWith('app:');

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
    remark: '派单、管材料与库存、提采购申请',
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
      'app:family-car-approve': 'e',
      'app:maintenance-inspect': 'v',
      'app:my-repairs': 'v',
      'app:repair-create': 'v',
      'app:messages': 'v',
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
  ALL = 'all', // 全公司
  OFFICES = 'offices', // 指定管理处（自动含其下全部小区）
  COMMUNITIES = 'communities', // 指定小区
}

// 角色、模板与实际登录必须按同一企业开通范围过滤。
export function tenantPageKeys(enabledPages:string[]|null):string[]{
  return enabledPages
      ? [
          ...ADMIN_PAGE_KEYS.filter((k) => enabledPages.includes(k) || ALWAYS_ENABLED_PAGES.includes(k) ||
            (k === 'patrol-settings' && enabledPages.includes('patrol')) ||
            // 亲情车是从「前台收费 / 停车」拆出来的新页面：开通了前台收费的公司默认可用，
            // 否则上线后存量公司的 enabled_pages 里没有这两个 key，菜单会整页消失
            ((k === 'family-cars' || k === 'family-cars-approve') && enabledPages.includes('business')) ||
            // 抄表同属收费业务：存量公司开通了物业费或前台收费就默认可见，
            // 平台仍可在「物业公司」页单独关掉
            (k === 'meters' && (enabledPages.includes('fees') || enabledPages.includes('business')))),
          ...STAFF_APP_PAGE_KEYS,
        ]
      : [...ALL_PAGE_KEYS];
}
