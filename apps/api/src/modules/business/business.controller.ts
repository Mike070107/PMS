import {
  Inject,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/current-user.decorator';
import { RequirePermission } from '../../common/require-permission.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ResolvedAccess } from '../access/access.service';
import { CurrentAccess } from '../access/current-access.decorator';
import { PermissionsGuard } from '../access/permissions.guard';
import {
  BusinessRuleQueryDto,
  BusinessSearchDto,
  CompleteBusinessDto,
  EstimateBusinessDto,
  UpsertBusinessRuleDto,
  HouseholdParkingQueryDto,
  ReviewDecisionDto,
} from './dto';
import { AccessCardIssuanceService } from '../access-card-issuance/access-card-issuance.service';
import { ParkingRequestService } from '../fees/mis-parking-request.service';
import { BaiwangInvoiceService } from '../fees/baiwang-invoice.service';
import { BusinessService } from './business.service';
import { UpdateParkingSpaceDto } from './parking-space.dto';
import { BusinessExecutionService } from './business-execution.service';
import { scopeCommunityIds } from '../access/scope.util';

/** 前台收费（纯管理端页面），走页面权限矩阵。 */
@Controller('business')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class BusinessController {
  @Inject(ParkingRequestService) private readonly parkingRequests!: ParkingRequestService;
  @Inject(AccessCardIssuanceService) private readonly issuance!: AccessCardIssuanceService;

  constructor(
    private readonly businessService: BusinessService,
    private readonly execution: BusinessExecutionService,
    private readonly invoices: BaiwangInvoiceService,
  ) {}

  @Patch('parking-spaces/:id')
  @RequirePermission('business', 'edit')
  updateParkingSpace(
    // 联合类型避免全局 transform 在 ParseIntPipe 之前把 "1e0" 转成 1。
    @Param('id', ParseIntPipe) id: number | string,
    @Body() dto: UpdateParkingSpaceDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.businessService.updateParkingSpace(Number(id), dto, user, access);
  }

  @Get('parking-spaces')
  @RequirePermission('business', 'view')
  parkingSpaces(
    @Query('garage') garage: string,
    @Query('q') q: string,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.businessService.listParkingSpaces(garage, q, user, access);
  }

  @Get('communities')
  @RequirePermission('business', 'view')
  feeCommunities(@CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.businessService.feeCommunities(user, access);
  }

  @Get('rules')
  @RequirePermission('business', 'view')
  listRules(
    @Query() query: BusinessRuleQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.businessService.listRules(query, user, access);
  }

  @Post('rules')
  @RequirePermission('business', 'edit')
  createRule(
    @Body() dto: UpsertBusinessRuleDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.businessService.createRule(dto, user, access);
  }

  @Delete('rules/:id')
  @RequirePermission('business', 'edit')
  deleteRule(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.businessService.deleteRule(id, user, access);
  }

  @Patch('rules/:id')
  @RequirePermission('business', 'edit')
  updateRule(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpsertBusinessRuleDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.businessService.updateRule(id, dto, user, access);
  }

  /** 物业经理：待审核的非标准停车续期（收费类经理审核：新 key 或拆分前的旧 key 任一命中） */
  @Get('reviews')
  @RequirePermission(['app:approve-business-manager', 'app:approve-manager', 'business'], 'view')
  reviews(@CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.businessService.listReviews(user, access);
  }

  @Post('transactions/:id/approve')
  @RequirePermission(['app:approve-business-manager', 'app:approve-manager'], 'edit')
  approveReview(@Param('id', ParseIntPipe) id: number, @Body() dto: ReviewDecisionDto, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.businessService.decideReview(id, true, dto.reason, user, access);
  }

  @Post('transactions/:id/reject')
  @RequirePermission(['app:approve-business-manager', 'app:approve-manager'], 'edit')
  rejectReview(@Param('id', ParseIntPipe) id: number, @Body() dto: ReviewDecisionDto, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.businessService.decideReview(id, false, dto.reason, user, access);
  }

  /** 收银台：一户在各停车系统登记的车（德立云实时；本地库由前端发现场查询） */
  @Get('household-parking')
  @RequirePermission('business', 'view')
  householdParking(@Query() query: HouseholdParkingQueryDto, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.businessService.householdParking(query.houseId, user, access);
  }

  @Get('household-plate-spaces')
  @RequirePermission('business', 'view')
  householdPlateSpaces(@Query() query: HouseholdParkingQueryDto, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.businessService.householdPlateSpaces(query.houseId, (query.plates || '').split(','), user, access);
  }

  @Get('search')
  @RequirePermission('business', 'view')
  search(
    @Query() query: BusinessSearchDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.businessService.search(query, user, access);
  }

  @Post('estimate')
  @RequirePermission('business', 'view')
  estimate(@Body() dto: EstimateBusinessDto, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.businessService.estimate(dto, user, access);
  }

  @Post('complete')
  @RequirePermission('business', 'edit')
  async complete(
    @Body() dto: CompleteBusinessDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    const payment = await this.businessService.complete(dto, user, access);
    if (payment.serviceType === 'access_card' && payment.status === 'paid' && payment.amountCents > 0) {
      this.invoices.dispatchPreview(payment.id, user, access);
    }
    return payment;
  }

  @Get('transactions')
  @RequirePermission('business', 'view')
  listTransactions(@CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.businessService.listTransactions(user, access);
  }

  /** 停车目标目录：配置收费标准、收银台按小区选停车场 */
  @Get('parking-targets')
  @RequirePermission('business', 'view')
  parkingTargets() {
    return this.businessService.parkingTargets();
  }

  /** 执行层：待处理（排队/执行中/重试/转人工/失败/演练）的停车同步 */
  @Get('execution/pending-count')
  @RequirePermission(['business','family-cars','family-cars-approve','app:family-car-approve','app:approve-business-manager','app:approve-manager'], 'view')
  async pendingCount(@CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    const view = (...keys: string[]) => access.isPlatformAdmin || keys.some(key => access.pages[key]?.view);
    const business = view('business');
    const reviews = view('business','app:approve-business-manager','app:approve-manager');
    const base = this.execution.pendingCount(user.tenantId!, scopeCommunityIds(access), {
      intakes: view('business','family-cars','app:approve-business-manager','app:approve-manager'),
      families: view('family-cars','family-cars-approve','app:family-car-approve','app:approve-business-manager'),
      transactions: business, reviews,
    });
    const [queues, parking, cards, devices] = await Promise.all([
      base,
      reviews || view('fees') ? this.parkingRequests.pendingCount(user, access) : 0,
      business ? this.issuance.pendingIssueCount(user, access) : 0,
      business ? this.issuance.pendingDeviceCount(user) : 0,
    ]);
    return { count: queues.count + parking + cards + devices };
  }

  @Get('execution/pending')
  @RequirePermission('business', 'view')
  executionPending(@CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess, @Query('beforeId') beforeId?: string) {
    return this.execution.pending(user.tenantId!, scopeCommunityIds(access), Number(beforeId));
  }

  /** 执行层：当前同步模式（off / dry-run / on），前端据此提示 */
  @Get('execution/mode')
  @RequirePermission('business', 'view')
  executionMode() {
    return { mode: this.execution.mode() };
  }

  /** 执行层：人工重试一笔（转人工 / 失败 / 演练 → 重新排队） */
  @Post('transactions/:id/retry-sync')
  @RequirePermission('business', 'edit')
  retrySync(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.execution.retry(id, user, scopeCommunityIds(access));
  }

  @Get('plate-tags')
  @RequirePermission('business', 'view')
  plateTags(@Query('plates') plates: string, @CurrentUser() user: AuthUser) {
    return this.businessService.plateTags(String(plates || '').split(','), user);
  }

  @Get('plate-tags/list')
  @RequirePermission('business', 'view')
  listPlateTags(@Query('group') group: string, @Query('q') q: string, @CurrentUser() user: AuthUser) {
    return this.businessService.listPlateTags({ group, q }, user);
  }

  @Post('plate-tags')
  @RequirePermission('business', 'edit')
  setPlateTag(@Body() body: { plate: string; vehicleClass: string; houseId?: number | null }, @CurrentUser() user: AuthUser) {
    return this.businessService.setPlateTag(body?.plate, body?.vehicleClass ?? '', body?.houseId ?? null, user);
  }

  @Post('transactions/:id/manual-done')
  @RequirePermission('business', 'edit')
  manualDone(@Param('id', ParseIntPipe) id: number, @Body() body: { note?: string }, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.execution.markDone(id, body?.note, user, scopeCommunityIds(access));
  }
}
