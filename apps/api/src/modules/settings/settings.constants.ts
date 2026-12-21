/**
 * 租户级开关，存在 tenant_configs（key/value jsonb）里。
 * 加新开关时：这里补一条 + 给个默认值，前后端都从这里取口径。
 */
export const TENANT_SETTING_KEYS = {
  /** 业主用微信手机号自动匹配名下房产 */
  OWNER_PHONE_AUTO_MATCH: 'owner_phone_auto_match',
  /** 微信订阅消息模板 id（业主端） */
  WX_SUBSCRIBE_TEMPLATES: 'wx_subscribe_templates',
  /** 完工后等待业主验收的时限，超时由系统自动验收 */
  AUTO_REVIEW_HOURS: 'auto_review_hours',
  /** 派单后多久没接单就升级提醒 */
  DISPATCH_ESCALATION: 'dispatch_escalation',
  /** 微信服务号（公众号）模板消息，用来给维修工发派单通知 */
  WX_SERVICE_ACCOUNT: 'wx_service_account',
  /** 采购审批链：办公室 / 经理 / 采购 各环节开关与金额阈值（2026-09-05） */
  PURCHASE_APPROVAL: 'purchase_approval',
  /** 大模型辅助识别（一句话报修的语义整理） */
  AI_ASSIST: 'ai_assist',
  /** 独立的抄表图像识别配置，不复用维修模型或密钥 */
  METER_VISION: 'meter_vision',
} as const;

export interface OwnerPhoneAutoMatchSetting {
  /** 关闭时匹配接口直接返回未匹配，前端也不显示入口 */
  enabled: boolean;
}

/**
 * 微信订阅消息模板 id。
 * 每家物业公司自己的小程序，模板 id 各不相同，所以必须按租户配、后台能改、
 * 改完立即生效 —— 写死在环境变量里就得为一家客户重新部署一次。
 * 留空 = 该事件不推微信，只写站内信。
 */
export interface WxSubscribeTemplatesSetting {
  /** 「已派单」通知业主：师傅已接单，准备上门 */
  orderDispatched: string;
  /** 「待验收」通知业主：修好了，去看看 */
  orderReview: string;
  /**
   * 「有新工单派给你」通知**维修工**（员工端小程序）。
   * 前两个是发给业主的，这一个发给员工 —— 两个小程序的模板 id 不通用，
   * 必须在员工端小程序的公众平台后台单独申请一个再填这里。
   */
  orderAssigned: string;
  /**
   * 「超时还没人接单」催办**维修工**（员工端小程序）。
   * 和上面那条分开：新工单是「来活了」，催办是「你那单还没接」，措辞和关键词都不一样；
   * 混用同一个模板，维修工分不清哪条是新单。留空 = 退回用 orderAssigned 那个模板发。
   */
  orderOverdue: string;
  /**
   * 「催修」：办公室在工单详情里点「发送催单通知」时发给维修工，催他在要求完成截止日期前修完。
   * 和 orderOverdue 不是一回事 —— 那个催的是「没人接单」，这个催的是「接了还没修完」。
   * 留空 = 退回用 orderOverdue / orderAssigned 的模板发。
   */
  orderUrge: string;
  familyCarPending: string;
}

export interface AutoReviewSetting {
  /** 允许 1～720 小时；默认 48 小时 */
  hours: number;
}

/**
 * 采购审批链（2026-09-05 Mike：派单、撤回、作废之后，审批链也要能配）。
 * 顺序固定：办公室 → 物业经理 → 采购部 → 通过；每一环可关，经理 / 采购可按金额跳过。
 * 默认值和改造前的行为完全一样：办公室只汇总、经理批、采购批、不按金额跳。
 */
export interface PurchaseApprovalSetting {
  /** summary 只汇总合并；approve 汇总并审批（记办公室审批人）；off 不经过办公室 */
  office: 'summary' | 'approve' | 'off';
  manager: boolean;
  purchaser: boolean;
  /** 预估金额（元）低于此值跳过经理审批；0 = 不跳 */
  skipManagerBelowYuan: number;
  /** 预估金额（元）低于此值跳过采购部审批；0 = 不跳 */
  skipPurchaserBelowYuan: number;
}

/**
 * 派单后迟迟没人接单时的升级提醒。
 *
 * 为什么需要它：任何一条推送都可能被漏看（微信订阅额度用完、手机静音、在忙）。
 * 与其把宝押在「通知一定送达」，不如让**漏看一条不再是终点** ——
 * 到点没接单就再催维修工一次，同时告诉办公室「这单还没人接」，办公室能兜住。
 */
export interface DispatchEscalationSetting {
  /** 总开关。关掉就完全不催 —— 以前靠 acceptMinutes=0 表达，现在有独立开关 */
  enabled: boolean;
  /** 派单（或进工单池）后多少分钟还没人接就催；允许 5～1440 */
  acceptMinutes: number;
  /**
   * 催办时段（HH:mm，服务器时区 Asia/Shanghai）。这个区间之外一条催办都不发 ——
   * 半夜把维修工震醒，第二天他会把整个提醒都关掉，比不催更糟。
   * 时段外到点的单不会被跳过，等窗口一开照样催（escalatedAt 还没打标记）。
   * 支持跨零点写法：startAt=20:00 endAt=08:00 表示只在夜里催。
   */
  startAt: string;
  endAt: string;
}

/**
 * 微信服务号（公众号）模板消息。
 *
 * 为什么要它：小程序订阅消息是「同意一次推一条」，额度用完就推不出去；
 * 服务号模板消息只要维修工**关注着**就能一直推，落在聊天列表的独立会话里，
 * 手机提醒和收到微信消息一样。这是「派单必达」唯一不花钱的路子。
 *
 * 三个前提，缺一条都推不出去（后台页面上写了操作步骤）：
 *   1. 已认证的服务号（企业主体，认证费 300 元/年）；
 *   2. 服务号和员工端小程序绑到**同一个微信开放平台账号**下 —— 只有这样
 *      小程序登录才拿得到 unionid，我们才能把「小程序里的这个维修工」
 *      和「服务号的这个粉丝」对上；
 *   3. 维修工本人关注这个服务号。
 *
 * appSecret 是密钥：只存库、只在服务端用，读接口一律脱敏，日志里绝不出现。
 */
export interface WxServiceAccountSetting {
  /** 服务号 AppID（wx 开头） */
  appId: string;
  /** 服务号 AppSecret。读出去时是脱敏预览，留空保存 = 保持不变 */
  appSecret: string;
  /** 「有新工单派给你」的模板 ID（在服务号后台「模板消息」里选一个行业模板） */
  templateOrderAssigned: string;
  /** 关掉时完全不走服务号，只走小程序订阅消息 */
  enabled: boolean;
}

/**
 * 大模型辅助识别（一句话报修 / 随手拍的语义整理）。
 *
 * 只做**语义**那一半：哪一段是地址、哪一段是故障、把口语理成一句通顺的话。
 * 门牌和电话仍然归规则 + 房产库管 —— 模型不知道你的房产库，它会编一个看着合理的房号，
 * 而地址编错的代价是师傅白跑一趟。所以模型给的地址一律拿回去撞库，撞不上就不采信
 * （见 repairs.service 的 aiParseRepairText）。
 *
 * 走 **OpenAI 兼容协议**（POST {baseUrl}/v1/chat/completions）：DeepSeek、通义、
 * 智谱、Moonshot、本地 ollama 都认这一套，**换服务商只改 baseUrl + model + apiKey，
 * 不用改一行代码**。
 *
 * apiKey 是密钥：只存库、只在服务端用，读接口一律脱敏，日志里绝不出现。
 */
export interface AiAssistSetting {
  /** 总开关。关掉整条 AI 路径根本不执行，行为和没接过一模一样 */
  enabled: boolean;
  /** 接口地址，填到 /v1 之前即可（DeepSeek：https://api.deepseek.com） */
  baseUrl: string;
  /** 模型名（DeepSeek 当前推荐低延迟抽取：deepseek-v4-flash） */
  model: string;
  /** API Key。读出去是脱敏预览，留空保存 = 保持不变 */
  apiKey: string;
  /**
   * 单次超时（毫秒）。超时或报错一律退回规则法的结果 —— 报修是现场业务，
   * 宁可少整理一次，也不能因为模型慢就让人交不了单。
   */
  timeoutMs: number;
  /**
   * 结果缓存天数：同一份提示词 + 同一句话在这段时间内直接复用上次结果，不再打服务商。
   * 0 = 关闭。默认 30 天（2026-09-05 为省费用加的，见 ai/ai-usage.service.ts）
   */
  cacheDays: number;
  /** 单价，元 / 百万 token，三档：输入未命中缓存、输入命中缓存、输出。0 = 没填，不估算费用 */
  priceInputMissPerM: number;
  priceInputHitPerM: number;
  priceOutputPerM: number;
}

export interface MeterVisionSetting {
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
}

export const DEFAULT_TENANT_SETTINGS: {
  ownerPhoneAutoMatch: OwnerPhoneAutoMatchSetting;
  wxSubscribeTemplates: WxSubscribeTemplatesSetting;
  autoReview: AutoReviewSetting;
  dispatchEscalation: DispatchEscalationSetting;
  wxServiceAccount: WxServiceAccountSetting;
  aiAssist: AiAssistSetting;
  meterVision: MeterVisionSetting;
  purchaseApproval: PurchaseApprovalSetting;
} = {
  // 默认关：业主档案没导手机号之前开着也匹配不到，反而让业主白点一次
  ownerPhoneAutoMatch: { enabled: false },
  // 默认空：没在公众平台申请模板之前推不出去，留空就只走站内信，不报错
  wxSubscribeTemplates: {
    orderDispatched: '',
    orderReview: '',
    orderAssigned: '',
    orderOverdue: '',
    orderUrge: '',
    familyCarPending: '',
  },
  autoReview: { hours: 48 },
  // 默认 60 分钟：比这更短会把「人正在路上还没点接单」也算成漏看，
  // 更长就失去了「当场兜住」的意义。默认只在 8:00~20:00 催，别打扰休息。后台都可改
  dispatchEscalation: { enabled: true, acceptMinutes: 60, startAt: '08:00', endAt: '20:00' },
  wxServiceAccount: { appId: '', appSecret: '', templateOrderAssigned: '', enabled: false },
  /* 默认关，但地址和模型名先填好 DeepSeek 的：管理员只要贴一个 key、打开开关就能用，
     不用先去查「接口地址该填什么」。6 秒超时是现场能忍的上限，超了就退回规则结果 */
  aiAssist: {
    enabled: false,
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-v4-flash',
    apiKey: '',
    timeoutMs: 6000,
    cacheDays: 30,
    priceInputMissPerM: 0,
    priceInputHitPerM: 0,
    priceOutputPerM: 0,
  },
  meterVision: { enabled: false, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen3-vl-plus', apiKey: '', timeoutMs: 15000 },
  purchaseApproval: {
    office: 'summary',
    manager: true,
    purchaser: true,
    skipManagerBelowYuan: 0,
    skipPurchaserBelowYuan: 0,
  },
};

export interface TenantSettings {
  ownerPhoneAutoMatch: OwnerPhoneAutoMatchSetting;
  wxSubscribeTemplates: WxSubscribeTemplatesSetting;
  autoReview: AutoReviewSetting;
  dispatchEscalation: DispatchEscalationSetting;
  wxServiceAccount: WxServiceAccountSetting;
  aiAssist: AiAssistSetting;
  meterVision: MeterVisionSetting;
  purchaseApproval: PurchaseApprovalSetting;
}
