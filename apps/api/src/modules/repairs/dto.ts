import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsPhoneNumber,
  IsPositive,
  IsString,
  IsBoolean,
  MaxLength,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

export class AiAssistTraceDto {
  @IsString()
  @MaxLength(1000)
  sourceText: string;

  @IsObject()
  draft: Record<string, unknown>;
}

export class CreateRepairRequestDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  tenantId?: number;

  @Type(() => Number)
  @IsInt()
  communityId: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  buildingId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  houseId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  addressText?: string;

  /** 具体位置独立存储；不从完整地址、联系人等字段推断。 */
  @IsOptional()
  @Transform(({ value }) => typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : value)
  @IsString()
  @MaxLength(60)
  locationText?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  contactName?: string;

  @IsOptional()
  @IsPhoneNumber('CN')
  contactPhone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  repairType?: string;

  @IsString()
  content: string;

  /** 语音/一句话拆字段前的原文，供工单详情折叠查看。 */
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  originalContent?: string;

  @IsOptional()
  @IsArray()
  attachments?: string[];

  /**
   * 要求完成截止时间（办公室录入时勾选才填）。
   * 填了就用它，不填才落到报修类型规则里的默认时限。
   */
  @IsOptional()
  @IsDateString()
  slaDueAt?: string;
  /**
   * 端上自动判定的类型。人如果当场把它改成别的，两者就不一致 ——
   * 服务端据此落一条「负样本」（见 RepairTypeCorrection），
   * 让判定越用越准。不传 = 老版本端或没判出来。
   */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  predictedRepairType?: string;

  /**
   * 按紧急处理。端上从描述里认出「急修 / 加急 / 抢修」时会带 true 上来，
   * 人当场点掉就是 false —— 所以这里传了什么就听什么，不传才由服务端
   * 拿描述再判一次（老版本小程序、后台录入走的都是那条兜底）。
   */
  @IsOptional()
  @IsBoolean()
  urgent?: boolean;

  @IsOptional()
  @ValidateNested()
  @Type(() => AiAssistTraceDto)
  aiAssist?: AiAssistTraceDto;

  /** 只用于区分功能使用统计：随手拍 AI 入口 / 完整表单入口。 */
  @IsOptional()
  @IsIn(['quick_ai', 'form'])
  entryMode?: 'quick_ai' | 'form';
}

/** 办公室/管理员作废工单。确认字段防止前端误触或绕过二次确认。 */
export class VoidWorkOrderDto {
  @IsString()
  @MaxLength(500)
  reason: string;

  @IsBoolean()
  confirmReversal: boolean;
}

/** 系统管理员永久删除工单。与作废分离，删除后业务记录不可恢复。 */
export class DeleteWorkOrderDto {
  @IsString()
  @MaxLength(500)
  reason: string;

  @IsString()
  @IsIn(['永久删除'])
  confirmation: '永久删除';
}

/** 办公室/管理员把误操作的工单撤回一个处理节点。原因会原样进入时间轴。 */
export class RollbackWorkOrderDto {
  @IsString()
  @MaxLength(500)
  reason: string;
}

/** 随手拍：从描述文字里识别报修地址（「一期24号302」→ 库里真实的楼栋/房号） */
export class ParseRepairAddressDto {
  @IsString()
  @MaxLength(500)
  text: string;

  /** 报修人当前所在小区，用来在同名楼栋间优先选「他家附近」的那栋 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  communityId?: number;

  /**
   * lite = 填表报修边打字边识别用：先按规则撞库，撞到楼栋/房号就不再调大模型；
   * 撞不上或只到小区才调。语音报修不传，规则和模型并行（模型顺带整理描述、联系人）。
   * 2026-09-05 查费用：parse-address 占大模型调用的八成多，大头就是打字每停顿一次触发一次。
   */
  @IsOptional()
  @IsBoolean()
  lite?: boolean;
}

/**
 * 「按住说话」按了好几次：把这几段合成最终要提交的一句。
 * segments 按说话顺序排，后面的可能是在更正前面的（见 RepairSpeechMergeService）。
 */
export class MergeRepairSpeechDto {
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(8)
  segments: string[];
}

/**
 * 更正工单的报修地址（2026-09-15 Mike 要的）。
 *
 * 语音听岔、报修人说错门牌，往往是维修工到了现场才发现。原来只能作废重报 ——
 * 之前的进度、用料、照片全白做。改地址会连着工单所属小区一起换，
 * 所以要走完整的校验：楼栋必须属于这个小区、房号必须属于这栋楼。
 */
export class UpdateWorkOrderAddressDto {
  @Type(() => Number)
  @IsInt()
  communityId: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  buildingId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  houseId?: number;

  /** 公区位置（大门、楼道、门卫室）：没有房号时靠它说清具体在哪儿 */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  placeDetail?: string;

  /** 为什么改。会原样写进工单进度，维修工和业主都看得到 */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}

/** 未接单前更正报修录入信息。地址、描述、类型、联系人等一起保存，避免只改了一半。 */
export class UpdateWorkOrderIntakeDto {
  @Type(() => Number)
  @IsInt()
  communityId: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  buildingId?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  houseId?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  placeDetail?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  addressText?: string;

  @IsString()
  content: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  contactName?: string;

  @IsOptional()
  @IsPhoneNumber('CN')
  contactPhone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  repairType?: string;

  @IsOptional()
  @IsBoolean()
  urgent?: boolean;

  /** 为什么改。会写进时间轴；小程序可留空，服务端给默认文案。 */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}

/** 单独更正故障描述；保留原始报修原话，并将人工纠错送入 AI 学习链路。 */
export class UpdateWorkOrderDescriptionDto {
  @IsString()
  @MaxLength(2000)
  content: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}

/** 设定/取消工单的要求完成截止时间；不传 slaDueAt = 取消 */
export class UpdateWorkOrderSlaDto {
  @IsOptional()
  @IsDateString()
  slaDueAt?: string;
}

/** 后台更正工单类型；learnKeywords 里的词同时写进新类型的判定关键词（自学习） */
export class UpdateWorkOrderRepairTypeDto {
  @IsString()
  @MaxLength(60)
  repairType: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  learnKeywords?: string[];
}

export class WorkOrdersQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  tenantId?: number;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  communityId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  buildingId?: number;

  /** 同楼栋历史报修排序基准：同房号置顶，其余仍按报修时间倒序。 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  houseId?: number;

  /**
   * 小程序端取数范围：
   * - mine：业主=我提交的报修；维修工=派给我的工单
   * - pool：工单池。维修工看管理处内所有未开工的单
   * - dispatch：派单台。只看既没有负责人、也没有候选维修工的待派单
   * - done：已完结（待验收 / 已完成 / 已撤单）。办公室看管理处范围内全部；
   *   维修工看自己类别的单（类型规则里列了他的类型 + 派给他 / 候选有他的）
   * 后台角色不传则为全部（仍受租户隔离）
   */
  @IsOptional()
  @IsIn(['mine', 'pool', 'dispatch', 'reported', 'all', 'done'])
  scope?: 'mine' | 'pool' | 'dispatch' | 'reported' | 'all' | 'done';

  @IsOptional()
  @IsIn(['1'])
  activeOnly?: '1';

  /** 员工端显式报修正/倒序或小区楼栋序；旧Web/完成时间口径保持兼容。 */
  @IsOptional()
  @IsIn(['repair_time_desc', 'newest', 'reported_asc', 'reported_desc', 'address'])
  sort?: 'repair_time_desc' | 'newest' | 'reported_asc' | 'reported_desc' | 'address';

  /**
   * 关键词：单号 / 报修地址 / 故障描述。
   * 办公室在派单台上查「上次那单谁修的」，只能靠这几样想起来，
   * 不给搜索就只能一页页翻（列表还截断在 100 条）。
   */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  q?: string;
}

export class UpsertRepairTypeRuleDto {
  /** 归属管理处；不传 / null = 公司默认模板。改规则时忽略（归属不能改） */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  officeId?: number | null;

  @IsString()
  @MaxLength(60)
  repairType: string;

  @IsString()
  @MaxLength(120)
  label: string;

  /** 兼容老后台：只传一个人。新后台传 assigneeIds */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  assigneeId?: number | null;

  /** 默认维修工，可多人；不传 / 空数组 = 只进待派单 */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsInt({ each: true })
  assigneeIds?: number[];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(168)
  slaHours?: number | null;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  sortOrder?: number;

  /**
   * 「猜你想输」常用词，按数组顺序展示。
   * 公司模板那一页 = 全公司通用的模板词；管理处那一页只有老后台才会传它，
   * 服务端当成本处增补收下（见 RepairsService.dtoSuggestions）。
   */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  contentSuggestions?: string[];

  /** 管理处专用：本处自己加的词（模板词不用重复传） */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  extraSuggestions?: string[];

  /** 管理处专用：本处停用的模板词 */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  mutedSuggestions?: string[];
}

/** 管理处的「猜你想输」口径开关 */
export class UpdateOfficeSuggestionSettingsDto {
  /** office_first = 本处优先（本处数据不足用全公司补齐）；company = 直接用全公司 */
  @IsOptional()
  @IsIn(['office_first', 'company'])
  suggestionScope?: 'office_first' | 'company';

  /** 本处归纳出的高频词要不要进公司模板的候选池 */
  @IsOptional()
  @IsBoolean()
  suggestionFeedback?: boolean;
}

export class ReorderRepairTypeRulesDto {
  @IsArray()
  @IsInt({ each: true })
  ids: number[];
}

export class AssignWorkOrderDto {
  @Type(() => Number)
  @IsInt()
  assigneeId: number;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  skill?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  slaHours?: number;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  note?: string;
}

/** 维修中的过程记录：文字、照片至少填一项。 */
export class AddWorkOrderProgressDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(6)
  @IsString({ each: true })
  attachments?: string[];
}

/** 维修工无法继续处理时，退回所属管理处重新分类和派单。 */
export class RequestWorkOrderTransferDto {
  @IsString()
  @MaxLength(500)
  note: string;
}

/**
 * 办公室催单。备注选填，但填了就是这条催单里最要紧的一句话 ——
 * 维修工收到的微信和站内信正文都换成它（2026-09-09 Mike：催单要能写备注、消息里要看得到）。
 */
export class UrgeRepairDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}

export class MaterialUsageDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  materialId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  warehouseId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  @Type(() => Number)
  @IsPositive()
  qty: number;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  unit?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  unitCostCents?: number;

  /**
   * 这一项用料的备注（「原件锈死一并换掉」之类）。
   * 会原样印到养护单背面《材料领耗记录》的备注格里，所以别写内部黑话。
   */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  note?: string;
}

export class MaterialDraftRowDto extends MaterialUsageDto {
  @IsOptional() @IsString() @MaxLength(120) spec?: string;
  @IsOptional() @IsString() @MaxLength(100) code?: string;
  @IsOptional() @IsString() @MaxLength(120) warehouseName?: string;
  @IsOptional() @IsString() @MaxLength(1000) photoUrl?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(4) @IsString({ each: true }) @MaxLength(1000, { each: true }) photoUrls?: string[];
}

export class SaveMaterialDraftDto {
  @Type(() => Number) @IsInt() @Min(0) version: number;
  @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => MaterialDraftRowDto)
  rows: MaterialDraftRowDto[];
}

export class CompleteWorkOrderDto {
  @IsOptional()
  @IsString()
  @MaxLength(255)
  faultLocation?: string;

  @IsOptional()
  @IsString()
  faultSymptom?: string;

  @IsOptional()
  @IsString()
  repairContent?: string;

  @IsOptional()
  @IsArray()
  actionTags?: string[];

  @IsOptional()
  @IsString()
  actionNote?: string;

  @IsOptional()
  @IsArray()
  resultAttachments?: string[];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  feeCents?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MaterialUsageDto)
  materials?: MaterialUsageDto[];

  /** 只用于审计/学习；后端绝不据此覆盖 feeCents */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  feeRuleCode?: string;

  /**
   * 端上生成的一次性提交令牌（同一次填写复用同一个值）。
   * 连点两下、弱网自动重试时，服务端认出同一令牌直接返回上次结果，
   * 不会扣第二次库存——库存错账事后没人能对得回来。
   */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  idempotencyKey?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => AiAssistTraceDto)
  aiAssist?: AiAssistTraceDto;
}

export class MissingMaterialDto {
  /** 从材料库 SKU 选的才有；现场手填的留空，等办公室建完 SKU 再回来补关联 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  materialId?: number;

  /**
   * 这项材料是在哪个仓里判定为不足的。有 SKU 但本仓尚未管理时，
   * 服务端会建一条数量为 0 的仓库材料记录，不会再新建 SKU。
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  warehouseId?: number;

  @IsString()
  @MaxLength(120)
  name: string;

  @Type(() => Number)
  @IsPositive()
  qty: number;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  unit?: string;

  /** 型号 / 参数：申购材料库里没有的新材料时填，办公室建档、采购下单都靠它 */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  spec?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  note?: string;

  /** 样本照片，最多 3 张：拍下要买的那个东西，采购不用再打电话问长什么样 */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3)
  @IsString({ each: true })
  @MaxLength(500, { each: true })
  photoUrls?: string[];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  estUnitCostCents?: number;
}

export class NeedMaterialDto {
  @IsOptional() @IsInt() @Min(1) draftId?: number;
  @IsOptional() @IsInt() @Min(1) draftVersion?: number;

  // 只写 @IsArray() 时嵌套对象既不校验也不过滤，[{}] 这种脏数据会原样落库，
  // 办公室汇总时就看到一行空材料。ValidateNested + Type 才会逐项校验并剔除多余字段。
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MissingMaterialDto)
  missingMaterials: MissingMaterialDto[];

  /**
   * 同一次选择里有库存的部分：先领用并记出库，缺口再进入采购。
   * 两部分由服务层放在同一事务里，任何一步失败都不会留下半套库存账。
   */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MaterialUsageDto)
  usedMaterials?: MaterialUsageDto[];

  @IsOptional()
  @IsString()
  @MaxLength(255)
  note?: string;
}

/** 办公室补建 SKU 后回来更正缺料清单（不新开采购申请，改的是同一张） */
export class UpdateMissingMaterialsDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MissingMaterialDto)
  missingMaterials: MissingMaterialDto[];

  @IsOptional()
  @IsString()
  @MaxLength(255)
  note?: string;
}

export class CancelWorkOrderDto {
  /** 快选原因：wrong_info 填错了 / duplicate 重复提交 / self_resolved 已自行解决 / owner_cancel 业主取消 / other 其他 */
  @IsString()
  @MaxLength(30)
  reasonCode: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  note?: string;
}

export class ReviewWorkOrderDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating: number;

  @IsOptional()
  @IsString()
  comment?: string;

  @IsOptional()
  @IsArray()
  attachments?: string[];
}
