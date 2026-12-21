import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/current-user.decorator';
import {
  OWNER_APP_ROLES,
  UserRole,
} from '../../common/enums';
import { RequirePermission } from '../../common/require-permission.decorator';
import { Roles } from '../../common/roles.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ResolvedAccess } from '../access/access.service';
import { CurrentAccess } from '../access/current-access.decorator';
import { RolesOrPermissionGuard } from '../access/roles-or-permission.guard';
import {
  AssignWorkOrderDto,
  AddWorkOrderProgressDto,
  CancelWorkOrderDto,
  CompleteWorkOrderDto,
  CreateRepairRequestDto,
  DeleteWorkOrderDto,
  NeedMaterialDto,
  SaveMaterialDraftDto,
  MergeRepairSpeechDto,
  ParseRepairAddressDto,
  ReorderRepairTypeRulesDto,
  ReviewWorkOrderDto,
  RollbackWorkOrderDto,
  RequestWorkOrderTransferDto,
  UrgeRepairDto,
  UpdateMissingMaterialsDto,
  UpdateOfficeSuggestionSettingsDto,
  UpdateWorkOrderDescriptionDto,
  UpdateWorkOrderIntakeDto,
  UpdateWorkOrderRepairTypeDto,
  UpdateWorkOrderAddressDto,
  UpdateWorkOrderSlaDto,
  UpsertRepairTypeRuleDto,
  WorkOrdersQueryDto,
  VoidWorkOrderDto,
} from './dto';
import { RepairsService } from './repairs.service';

/**
 * 鉴权：员工侧一律看角色的权限矩阵（work-orders 是网站那格，app:* 是小程序那几格）。
 * @Roles 只剩 OWNER 一种用法 —— 业主没有角色可绑，只能按端放行。
 * 2026-08-26 起 users.role 不再表达「他在物业里干哪一行」，别再往 @Roles 里加东西
 * （存量账号有自动种的兼容角色，见 docs/rbac-design.md）。
 *
 * 业主端的接口必须放行整个 OWNER_APP_ROLES（业主 + 保安/居委会/业委会/
 * 物业工作人员）：代报身份用的就是业主端小程序，只写 OWNER 会把他们全部 403
 * （2026-08-21 实际踩过：业主档案里标成保安后小程序直接「没有权限」）。
 * 数据边界不靠这里：service 里按 submittedBy / 代报授权小区收敛。
 */
@Controller()
@UseGuards(JwtAuthGuard, RolesOrPermissionGuard)
export class RepairsController {
  constructor(private readonly repairsService: RepairsService) {}

  @Get('repair-location-suggestions')
  @RequirePermission('work-orders', 'view')
  locationSuggestions(
    @Query('communityId') communityId: string,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    // 保留词法输入，不能让 transform/ParseInt 接受 1e1、01、前后空白或重复参数。
    if (typeof communityId !== 'string' || !/^[1-9]\d*$/.test(communityId) || Number(communityId) > 2147483647) {
      throw new BadRequestException('communityId 必须为规范正整数');
    }
    return this.repairsService.locationSuggestions(Number(communityId), user, access);
  }

  /** 报修类型配置弹窗的管理处 Tab：按本人范围算。必须声明在 repair-type-rules/:id 之前 */
  @Get('repair-type-rules/offices')
  @RequirePermission('work-orders', 'view')
  listRuleOffices(@CurrentUser() user: AuthUser) {
    return this.repairsService.listRuleOffices(user);
  }

  /** 某个管理处的「猜你想输」口径开关。同样要排在 repair-type-rules/:id 之前 */
  @Patch('repair-type-rules/offices/:id/suggestion-settings')
  @RequirePermission('work-orders', 'edit')
  updateOfficeSuggestionSettings(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateOfficeSuggestionSettingsDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.updateOfficeSuggestionSettings(id, dto, user, access);
  }

  /** officeId 不传 = 公司默认模板；传了 = 该管理处那套（首次会从模板复制） */
  @Get('repair-type-rules')
  @RequirePermission('work-orders', 'view')
  listRepairTypeRules(
    @CurrentUser() user: AuthUser,
    @Query('officeId') officeId?: string,
    @CurrentAccess() access?: ResolvedAccess,
  ) {
    return this.repairsService.listRepairTypeRules(
      user,
      officeId ? Number(officeId) : null,
      access,
    );
  }

  @Post('repair-type-rules')
  @RequirePermission('work-orders', 'edit')
  createRepairTypeRule(
    @Body() dto: UpsertRepairTypeRuleDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.createRepairTypeRule(dto, user, access);
  }

  @Patch('repair-type-rules/:id')
  @RequirePermission('work-orders', 'edit')
  updateRepairTypeRule(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpsertRepairTypeRuleDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.updateRepairTypeRule(id, dto, user, access);
  }

  @Delete('repair-type-rules/:id')
  @RequirePermission('work-orders', 'delete')
  deleteRepairTypeRule(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.deleteRepairTypeRule(id, user, access);
  }

  @Post('repair-type-rules/reorder')
  @RequirePermission('work-orders', 'edit')
  reorderRepairTypeRules(
    @Body() dto: ReorderRepairTypeRulesDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.reorderRepairTypeRules(dto.ids, user, access);
  }

  /**
   * 报修类型（含关键词），任意登录角色可读。
   * 业主端用它渲染类型选项，并在「随手拍报修」里按关键词自动判定类型。
   * 只出启用中的类型，不下发派单规则（默认维修工 / 时限属于内部配置）。
   */
  @Get('repair-types')
  @Roles(...OWNER_APP_ROLES)
  @RequirePermission(
    ['work-orders', 'app:repair-create', 'app:pool', 'app:my-orders'],
    'view',
  )
  listPublicRepairTypes(
    @CurrentUser() user: AuthUser,
    @Query('communityId') communityId?: string,
    @CurrentAccess() access?: ResolvedAccess,
  ) {
    return this.repairsService.listPublicRepairTypes(
      user,
      communityId ? Number(communityId) : null,
      access,
    );
  }

  /**
   * 「猜你想输」。带 officeId / communityId 就按那个管理处的口径排序
   * （本处优先还是全公司，由管理处自己的开关决定）；都不带 = 全公司口径。
   */
  @Get('repair-suggestions')
  @RequirePermission('work-orders', 'view')
  listRepairSuggestions(
    @CurrentUser() user: AuthUser,
    @Query('officeId') officeId?: string,
    @Query('communityId') communityId?: string,
    @CurrentAccess() access?: ResolvedAccess,
  ) {
    return this.repairsService.listRepairSuggestions(user, {
      officeId: officeId ? Number(officeId) : null,
      communityId: communityId ? Number(communityId) : null,
    }, access);
  }

  /**
   * 维修说明的常用话术（维修工完工时点选）。
   * 维修工必须能读 —— 这就是给他们用的。
   */
  @Get('repair-action-suggestions')
  @RequirePermission(['work-orders', 'app:my-orders'], 'view')
  listActionSuggestions(@CurrentUser() user: AuthUser) {
    return this.repairsService.listActionSuggestions(user);
  }

  @Get('repair-history')
  @RequirePermission('work-orders', 'view')
  listRepairHistory(
    @Query() query: WorkOrdersQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.listRepairHistory(query, user, access);
  }

  /**
   * 随手拍：从描述文字里识别报修地址（「一期24号302」→ 真实楼栋/房号）。
   * 鉴权与提交报修完全同一套 —— 能提单的人才需要识别地址。
   */
  @Post('repair-requests/parse-address')
  @Roles(...OWNER_APP_ROLES)
  // 「报修」这一格在矩阵里只有查看档，勾了就是能报修，别要求它有 edit ——
  // 要了的话维修工/保安/居委会这些代报角色一个都过不去（2026-08-31 修）
  @RequirePermission([['work-orders', 'edit'], ['app:repair-create', 'view']], 'edit')
  parseRepairAddress(
    @Body() dto: ParseRepairAddressDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.parseRepairAddress(dto, user, access);
  }

  /**
   * 「按住说话」按了第二次、第三次：把几段口述合成最终要提交的一句，
   * 而不是把新的一段拼在后面 —— 后面说的往往是改口（「说错了是一期40号」），
   * 拼起来就是一句带好几个门牌、自相矛盾的话。合并口径见 RepairSpeechMergeService。
   * 鉴权和识别地址同一套：能报修的人才用得上。
   */
  @Post('repair-requests/merge-speech')
  @Roles(...OWNER_APP_ROLES)
  @RequirePermission([['work-orders', 'edit'], ['app:repair-create', 'view']], 'edit')
  mergeRepairSpeech(@Body() dto: MergeRepairSpeechDto, @CurrentUser() user: AuthUser) {
    return this.repairsService.mergeRepairSpeech(dto, user);
  }

  /** 两个小程序共用：业主端各身份 + 员工端（维修工/办公室巡查顺手报修） */
  @Post('repair-requests')
  @Roles(...OWNER_APP_ROLES)
  // 同上：代报角色靠 app:repair-create 的查看档提单
  @RequirePermission([['work-orders', 'edit'], ['app:repair-create', 'view']], 'edit')
  submitOwnerRepair(
    @Body() dto: CreateRepairRequestDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.submitOwnerRepair(dto, user, access);
  }

  @Post('repair-requests/office')
  @RequirePermission('work-orders', 'edit')
  submitOfficeRepair(
    @Body() dto: CreateRepairRequestDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.submitOfficeRepair(dto, user, access);
  }

  @Get('work-orders')
  @Roles(...OWNER_APP_ROLES)
  @RequirePermission(
    ['work-orders', 'app:pool', 'app:dispatch', 'app:my-orders', 'app:my-repairs'],
    'view',
  )
  listWorkOrders(
    @Query() query: WorkOrdersQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.listWorkOrders(query, user, access);
  }

  @Get('work-orders/stats')
  @RequirePermission('work-orders', 'view')
  getWorkOrderStats(
    @Query() query: WorkOrdersQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.getWorkOrderStats(query, user, access);
  }

  /**
   * 派单台的维修工清单。必须声明在 `work-orders/:id` 之前 ——
   * Nest 按声明顺序匹配，排在后面会被 :id 吃掉（ParseIntPipe 直接 400）。
   */
  @Get('work-orders/technicians')
  @RequirePermission(['work-orders', 'app:dispatch'], 'edit')
  listDispatchTechnicians(
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
    @Query('officeId') officeId?: string,
    @Query('scope') scope?: string,
    @Query('communityId') communityId?: string,
    @Query('skill') skill?: string,
  ) {
    // 报修类型配置用：scope=company 只列全公司范围的人；officeId=X 列范围覆盖 X 的人。都不传 = 全部能接单的人（派单用）
    const officeScope = scope === 'company' ? null : officeId ? Number(officeId) : undefined;
    return this.repairsService.listDispatchTechnicians(
      user,
      access,
      officeScope,
      communityId ? Number(communityId) : undefined,
      skill?.trim() || undefined,
    );
  }

  /** 工单池角标用：和 scope=pool 同一口径的条数。同样必须排在 :id 之前 */
  @Get('work-orders/pool-count')
  @RequirePermission(['app:pool', 'app:dispatch'], 'view')
  poolCount(@CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.repairsService.poolCount(user, access);
  }

  /** 底部 tab 角标一次拿齐（工单池 / 派单台 / 在手工单）。同样必须排在 :id 之前 */
  @Get('work-orders/badge-counts')
  @RequirePermission(['app:pool', 'app:dispatch', 'app:my-orders'], 'view')
  badgeCounts(@CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.repairsService.badgeCounts(user, access);
  }

  /** 工单详情卡片：同小区、同楼栋的历史报修数量和最近记录。必须声明在 :id 之前。 */
  @Get('work-orders/:id/building-history')
  @RequirePermission(['work-orders', 'app:pool', 'app:dispatch', 'app:my-orders'], 'view')
  getWorkOrderBuildingHistory(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.getWorkOrderBuildingHistory(id, user, access);
  }

  @Get('work-orders/:id')
  @Roles(...OWNER_APP_ROLES)
  @RequirePermission(
    ['work-orders', 'app:pool', 'app:dispatch', 'app:my-orders', 'app:my-repairs'],
    'view',
  )
  getWorkOrder(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.getWorkOrder(id, user, access);
  }

  /** 作废：记录仍在，可在调度台筛选。后台走「工单管理·办理」，小程序走「作废工单」那一格（勾中即可） */
  @Post('work-orders/:id/void')
  @RequirePermission(['work-orders', ['app:order-void', 'view']], 'edit')
  voidWorkOrder(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: VoidWorkOrderDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.voidWorkOrder(id, dto, user, access);
  }

  /** 系统管理员永久删除：不可恢复。服务层还会再次核验管理员身份。 */
  @Delete('work-orders/:id')
  @RequirePermission('work-orders', 'delete')
  deleteWorkOrder(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: DeleteWorkOrderDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.deleteWorkOrder(id, dto, user, access);
  }

  /** 更正类型弹窗用的关键词候选（从这单描述里挑「学进新类型」的词） */
  @Get('work-orders/:id/repair-type-hints')
  @RequirePermission('work-orders', 'edit')
  repairTypeCorrectionHints(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.repairTypeCorrectionHints(id, user, access);
  }

  /**
   * 办公室手动催修：催维修工在要求完成截止日期前修完。
   * 和定时的「超时没人接单」两回事 —— 那个催接单、系统发；这个催完成、人点发。
   */
  @Post('work-orders/:id/urge-repair')
  @RequirePermission(['work-orders', 'app:dispatch'], 'edit')
  urgeRepair(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UrgeRepairDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.urgeRepair(id, dto, user, access);
  }

  /** 设定/取消工单的要求完成截止时间（body 不带 slaDueAt = 取消） */
  @Patch('work-orders/:id/sla-due')
  @RequirePermission(['work-orders', 'app:dispatch'], 'edit')
  updateWorkOrderSlaDue(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateWorkOrderSlaDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.updateWorkOrderSlaDue(id, dto, user, access);
  }

  /**
   * 更正工单的报修地址。开工之后也允许改 —— 地址认错常常是维修工到现场才发现的，
   * 不给改就只能作废重报。完工后由服务端拦下（workOrderAddressLockReason）。
   */
  @Patch('work-orders/:id/address')
  @RequirePermission(['work-orders', 'app:dispatch'], 'edit')
  updateWorkOrderAddress(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateWorkOrderAddressDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.updateWorkOrderAddress(id, dto, user, access);
  }

  /** 员工端未接单前更正报修录入信息：地址、类型、描述、联系人、紧急标记。 */
  @Patch('work-orders/:id/intake')
  @RequirePermission(
    [
      ['work-orders', 'edit'],
      ['app:dispatch', 'edit'],
      ['app:repair-create', 'view'],
    ],
    'edit',
  )
  updateWorkOrderIntake(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateWorkOrderIntakeDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.updateWorkOrderIntake(id, dto, user, access);
  }

  /** 单独更正故障描述，并将原话 / 旧识别 / 人工结果写入 AI 纠错三联记录。 */
  @Patch('work-orders/:id/description')
  @RequirePermission('work-orders', 'edit')
  updateWorkOrderDescription(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateWorkOrderDescriptionDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.updateWorkOrderDescription(id, dto, user, access);
  }

  /** 后台更正工单类型；learnKeywords 同时写进新类型的判定关键词（自学习） */
  @Patch('work-orders/:id/repair-type')
  @RequirePermission('work-orders', 'edit')
  updateWorkOrderRepairType(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateWorkOrderRepairTypeDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.updateWorkOrderRepairType(id, dto, user, access);
  }

  @Post('work-orders/:id/assign')
  @RequirePermission(['work-orders', 'app:dispatch'], 'edit')
  assignWorkOrder(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AssignWorkOrderDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.assignWorkOrder(id, dto, user, access);
  }

  /**
   * 撤回预览：将退回哪个状态、会退哪些材料、会驳回哪张采购申请，全部由后端算。
   * 前端只负责显示，不许再自己推导目标状态（旁路节点上必错）。
   */
  @Get('work-orders/:id/rollback-preview')
  @RequirePermission(['work-orders', 'app:dispatch', 'app:order-rollback'], 'view')
  previewRollback(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.previewRollback(id, user, access);
  }

  /** 撤回：后台走「工单管理·办理」，小程序走「撤回工单」那一格（勾中即可），不再跟着派单权限 */
  @Post('work-orders/:id/rollback')
  @RequirePermission(['work-orders', ['app:order-rollback', 'view']], 'edit')
  rollbackWorkOrder(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RollbackWorkOrderDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.rollbackWorkOrder(id, dto, user, access);
  }

  /** 维修工从池子接单；办公室（工单管理·办理）可自己接，或代被派维修工确认接单 */
  @Post('work-orders/:id/accept')
  @RequirePermission(['app:pool', 'work-orders'], 'edit')
  acceptWorkOrder(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.acceptWorkOrder(id, user, access);
  }

  /** 维修工完工；办公室可代填（service 里 ensureAssigneeOrAdmin 已放行派单权限，时间轴记「办公室代填」） */
  @Post('work-orders/:id/complete')
  @RequirePermission(['app:my-orders', 'work-orders'], 'edit')
  completeWorkOrder(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CompleteWorkOrderDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.completeWorkOrder(id, dto, user, access);
  }

  @Post('work-orders/:id/need-material')
  @RequirePermission(['app:my-orders', 'work-orders'], 'edit')
  markNeedMaterial(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: NeedMaterialDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.markNeedMaterial(id, dto, user, access);
  }

  @Post('work-orders/:id/progress')
  @RequirePermission(['work-orders', 'app:my-orders', 'app:dispatch'], 'edit')
  addWorkOrderProgress(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AddWorkOrderProgressDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.addWorkOrderProgress(id, dto, user, access);
  }

  @Post('work-orders/:id/transfer-request')
  @RequirePermission(['work-orders', 'app:my-orders'], 'edit')
  requestWorkOrderTransfer(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RequestWorkOrderTransferDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.requestWorkOrderTransfer(id, dto, user, access);
  }

  @Get('work-orders/:id/material-draft')
  @RequirePermission(['work-orders', 'app:my-orders'], 'edit')
  getMaterialDraft(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.repairsService.getMaterialDraft(id, user, access);
  }

  @Patch('work-orders/:id/material-draft')
  @RequirePermission(['work-orders', 'app:my-orders'], 'edit')
  saveMaterialDraft(@Param('id', ParseIntPipe) id: number, @Body() dto: SaveMaterialDraftDto, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.repairsService.saveMaterialDraft(id, dto, user, access);
  }

  /** 微信请求层支持 PUT；保留 PATCH 兼容已存在的其他调用端。 */
  @Put('work-orders/:id/material-draft')
  @RequirePermission(['work-orders', 'app:my-orders'], 'edit')
  putMaterialDraft(@Param('id', ParseIntPipe) id: number, @Body() dto: SaveMaterialDraftDto, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.repairsService.saveMaterialDraft(id, dto, user, access);
  }

  @Post('work-orders/:id/material-draft/:draftId/issue/:version')
  @RequirePermission(['work-orders', 'app:my-orders'], 'edit')
  issueMaterialDraft(@Param('id', ParseIntPipe) id: number, @Param('draftId', ParseIntPipe) draftId: number,
    @Param('version', ParseIntPipe) version: number, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.repairsService.issueMaterialDraft(id, draftId, version, user, access);
  }

  @Delete('work-orders/:id/materials/:usageId')
  @RequirePermission(['work-orders', 'app:my-orders'], 'edit')
  removeWorkOrderMaterial(
    @Param('id', ParseIntPipe) id: number,
    @Param('usageId', ParseIntPipe) usageId: number,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.removeWorkOrderMaterial(id, usageId, user, access);
  }

  /**
   * 这张工单能领哪些料：默认本小区仓，本小区没配仓库时给到有货的仓。
   * 维修工必须能读 —— 「添加用料」就是给他用的；不传 warehouseId 时由工单反查默认仓，
   * 端上切仓库才带上它。
   */
  @Get('work-orders/:id/stock-options')
  @RequirePermission(['work-orders', 'app:my-orders', 'app:inventory'], 'view')
  listWorkOrderStockOptions(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
    @Query('warehouseId') warehouseId?: string,
  ) {
    const picked = Number(warehouseId);
    return this.repairsService.listWorkOrderStockOptions(
      id,
      user,
      access,
      Number.isFinite(picked) && picked > 0 ? picked : undefined,
    );
  }

  /**
   * 办公室在 web 端补建 SKU 后回来更正缺料清单（不新开采购申请）。
   * 维修工手填的名称只有办公室能对上库里的 SKU，所以这个入口不给 TECHNICIAN。
   */
  @Post('work-orders/:id/missing-materials')
  @RequirePermission('work-orders', 'edit')
  updateMissingMaterials(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateMissingMaterialsDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.updateMissingMaterials(id, dto, user, access);
  }

  @Post('work-orders/:id/review')
  @Roles(...OWNER_APP_ROLES)
  @RequirePermission(['work-orders', 'app:my-orders'], 'edit')
  reviewWorkOrder(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ReviewWorkOrderDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.reviewWorkOrder(id, dto, user, access);
  }

  @Post('work-orders/:id/cancel')
  @Roles(...OWNER_APP_ROLES)
  @RequirePermission(['work-orders', 'app:my-orders'], 'edit')
  cancelWorkOrder(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CancelWorkOrderDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.repairsService.cancelWorkOrder(id, dto, user, access);
  }

  @Post('work-orders/:id/urge')
  @Roles(...OWNER_APP_ROLES)
  @RequirePermission(['work-orders', 'app:my-orders'], 'edit')
  urgeWorkOrder(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
  ) {
    return this.repairsService.urgeWorkOrder(id, user);
  }
}
