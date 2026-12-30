import { CreateParkingFeeDetailDto } from './dto';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UploadedFile,
  UploadedFiles,
  UseInterceptors,
  UseGuards,
} from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import { AuthUser, CurrentUser } from '../../common/current-user.decorator';
import { RequirePermission } from '../../common/require-permission.decorator';
import { CurrentAccess } from '../access/current-access.decorator';
import { ResolvedAccess } from '../access/access.service';
import { PermissionsGuard } from '../access/permissions.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AccessCardIssuanceService } from './access-card-issuance.service';
import {
  AgentHeartbeatDto,
  AgentReportDto,
  AccessPermissionReportDto,
  AccessCardAuthorizationReportDto,
  CardPreflightDto,
  CreateAccessCardIssueDto,
  CreateAccessCardAuthorizationDto,
  CreateAccessCardControllerUploadDto,
  CreateAccessDoorOperationDto,
  OpenAccessDoorDto,
  CheckDoorOnlineDto,
  ApplyLegacyCardMdbDto,
  GrantLegacyCardBoardsDto,
  CreateAccessCardLifecycleDto,
  EnrollAccessCardAgentDto,
  LegacyCardCheckReportDto,
  LegacyHistoryReportDto,
  CreateParkingQueryDto,
  CreateParkingMovementQueryDto,
  CreateParkingFeeReportDto,
  RenewDeliyunVehicleDto,
  ChangeDeliyunPlateDto,
  SetDeliyunCivilDefenseAuthorizationDto,
  CreateParkingOwnerUpdateDto,
  CreateParkingProofUploadDto,
  ReviewParkingProofDto,
  ParkingRatesDto,
  ParkingQueryReportDto,
  ParkingOwnerUpdateReportDto,
  ParkingHistoryQueryDto,
  CreateParkingOperationDto,
  ParkingOperationReportDto,
} from './dto';
import { ParkingProofService } from './parking-proof.service';
import { bearerToken } from './agent-auth';

@Controller('access-card-issuance')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class AccessCardIssuanceController {
  constructor(
    private readonly service: AccessCardIssuanceService,
    private readonly parkingProof: ParkingProofService,
  ) {}

  @Post('desk/offices')
  @RequirePermission('business','view')
  deskOffices(@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.deskCommand('offices',{},user,access);
  }

  @Post('desk/settings')
  @RequirePermission('business','view')
  deskSettings(@Body() body:Record<string,unknown>,@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.deskCommand('settings',body,user,access);
  }

  @Post('desk/:op')
  @RequirePermission('business','edit')
  desk(@Param('op') op:string,@Body() body:Record<string,unknown>,@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.deskCommand(op,body,user,access);
  }

  @Post('plate-reviews')
  @RequirePermission('business','edit')
  submitPlateReview(@Body() body: {plate:string;newPlate:string;sourceQueryId:number;batchId:string}, @CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.submitPlateReview(body,user,access);
  }
  @Get('plate-reviews')
  @RequirePermission(['business','app:approve-manager','app:approve-business-manager'],'view')
  plateReviews(@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) { return this.service.plateReviews(user,access); }
  @Get('plate-reviews/:id/billing-choice')
  @RequirePermission(['app:approve-manager','app:approve-business-manager'],'edit')
  plateBillingOptions(@Param('id',ParseIntPipe) id:number,@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.plateBillingChoice(id,user,access);
  }
  @Post('plate-reviews/:id/billing-choice')
  @RequirePermission(['app:approve-manager','app:approve-business-manager'],'edit')
  savePlateBillingChoice(@Param('id',ParseIntPipe) id:number,@Body() body:{vehicleClass:string;revision:string},@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.plateBillingChoice(id,user,access,{vehicleClass:body?.vehicleClass,revision:body?.revision});
  }
  @Post('plate-reviews/:id/confirm')
  @RequirePermission(['app:approve-manager','app:approve-business-manager'],'edit')
  confirmPlateReview(@Param('id',ParseIntPipe) id:number,@Body() body:{note:string},@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.confirmPlateReview(id,body.note,user,access);
  }
  @Get('plate-reviews/:id/steps')
  @RequirePermission(['business','app:approve-manager','app:approve-business-manager'],'view')
  plateReviewSteps(@Param('id',ParseIntPipe) id:number,@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.plateReviewSteps(id,user,access);
  }
  @Post('plate-reviews/:id/recheck')
  @RequirePermission(['app:approve-manager','app:approve-business-manager'],'edit')
  recheckPlateReview(@Param('id',ParseIntPipe) id:number,@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.recheckPlateReview(id,user,access);
  }
  @Post('plate-reviews/:id/revise')
  @RequirePermission(['app:approve-manager','app:approve-business-manager'],'edit')
  revisePlateReview(@Param('id',ParseIntPipe) id:number,@Body() body:{previousPlate:string;newPlate:string},@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.revisePlateReview(id,body,user,access);
  }
  @Post('plate-reviews/:id/decision')
  @RequirePermission(['app:approve-manager','app:approve-business-manager'],'edit')
  decidePlateReview(@Param('id',ParseIntPipe) id:number,@Body() body:{approve:boolean;newPlate?:string},@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.decidePlateReview(id,body.approve,user,access,body.newPlate);
  }

  @Get('readiness')
  @RequirePermission('business', 'view')
  readiness(@CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.readiness(user, access);
  }

  @Get('shops/:shopId/cards')
  @RequirePermission('business', 'view')
  shopCards(@Param('shopId', ParseIntPipe) shopId: number, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.shopCards(shopId, user, access);
  }

  @Post('shops/:shopId/cards/:cardId')
  @RequirePermission('business', 'edit')
  bindShopCard(@Param('shopId', ParseIntPipe) shopId: number, @Param('cardId', ParseIntPipe) cardId: number,
    @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.bindShopCard(shopId, cardId, user, access);
  }

  @Post('agents/:key/remove')
  @RequirePermission('business', 'edit')
  removeOfflineAgent(@Param('key') key: string, @Body() body: { revision?: string },
    @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.removeOfflineAgent(key, body, user, access);
  }

  @Post('agents')
  @RequirePermission('business', 'edit')
  enrollAgent(@Body() dto: EnrollAccessCardAgentDto, @CurrentUser() user: AuthUser) {
    return this.service.enrollAgent(dto, user);
  }

  @Get('parking/space-choices')
  @RequirePermission('business', 'view')
  parkingSpaceChoices(@CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.parkingSpaceChoices(user, access);
  }

  @Post('parking/queries')
  @RequirePermission('business', 'view')
  createParkingQuery(@Body() dto: CreateParkingQueryDto, @CurrentUser() user: AuthUser) {
    return this.service.createParkingQuery(dto, user);
  }

  @Get('parking/queries/:id')
  @RequirePermission('business', 'view')
  getParkingQuery(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser) {
    return this.service.getParkingQuery(id, user);
  }

  @Get('parking/deliyun/movements')
  @RequirePermission('business', 'view')
  findDeliyunMovements(@Query('plate') plate: string, @Query('startDate') start: string, @Query('endDate') end: string, @CurrentUser() user: AuthUser) {
    return this.service.findDeliyunMovements(plate, start, end, user);
  }

  @Get('parking/deliyun/vehicles')
  @RequirePermission('business', 'view')
  findDeliyunVehicles(@Query('plate') plate: string, @CurrentUser() user: AuthUser) {
    return this.service.findDeliyunVehicles(plate || '', user);
  }

  @Post('parking/deliyun/renewals')
  @RequirePermission('business', 'edit')
  renewDeliyunVehicle(@Body() dto: RenewDeliyunVehicleDto, @CurrentUser() user: AuthUser) {
    return this.service.renewDeliyunVehicle(dto, user);
  }

  @Post('parking/deliyun/plate-changes')
  @RequirePermission('business', 'edit')
  changeDeliyunPlate(@Body() dto: ChangeDeliyunPlateDto, @CurrentUser() user: AuthUser) {
    return this.service.changeDeliyunPlate(dto, user);
  }

  @Post('parking/deliyun/civil-defense-authorizations')
  @RequirePermission('business', 'edit')
  setDeliyunCivilDefenseAuthorization(@Body() dto: SetDeliyunCivilDefenseAuthorizationDto, @CurrentUser() user: AuthUser) {
    return this.service.setDeliyunCivilDefenseAuthorization(dto, user);
  }

  @Post('parking/deregistrations')
  @RequirePermission('business', 'edit')
  finalizeDeregistration(@Body() body: {queryId: number; cloudOperationKey: string}, @CurrentUser() user: AuthUser) {
    return this.service.finalizeDeregistration(body?.queryId, body?.cloudOperationKey, user);
  }

  @Post('parking/movements/queries')
  @RequirePermission('business', 'view')
  createParkingMovementQuery(@Body() dto: CreateParkingMovementQueryDto, @CurrentUser() user: AuthUser) {
    return this.service.createParkingMovementQuery(dto, user);
  }

  @Get('parking/movements/queries/:id')
  @RequirePermission('business', 'view')
  getParkingMovementQuery(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser) {
    return this.service.getParkingMovementQuery(id, user);
  }

  @Post('parking/fees/queries')
  @RequirePermission('reports', 'view')
  createParkingFeeReport(@Body() dto: CreateParkingFeeReportDto, @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess) {
    return this.service.createParkingFeeReport(dto, user, access);
  }

  @Get('parking/fees/queries/:id')
  @RequirePermission('reports', 'view')
  getParkingFeeReport(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess) {
    return this.service.getParkingFeeReport(id, user, access);
  }

  @Post('parking/fees/details/queries')
  @RequirePermission('reports', 'view')
  createParkingFeeDetail(@Body() dto: CreateParkingFeeDetailDto, @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess) {
    return this.service.createParkingFeeDetail(dto, user, access);
  }

  @Get('parking/fees/details/queries/:id')
  @RequirePermission('reports', 'view')
  getParkingFeeDetail(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess) {
    return this.service.getParkingFeeDetail(id, user, access);
  }

  @Post('parking/owners/updates')
  @RequirePermission('business', 'edit')
  createParkingOwnerUpdate(@Body() dto: CreateParkingOwnerUpdateDto, @CurrentUser() user: AuthUser) {
    return this.service.createParkingOwnerUpdate(dto, user);
  }

  @Get('parking/owners/updates/:id')
  @RequirePermission('business', 'view')
  getParkingOwnerUpdate(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser) {
    return this.service.getParkingOwnerUpdate(id, user);
  }

  @Get('parking/pending-renewals')
  @RequirePermission('business','view')
  pendingRenewals(@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.pendingStandaloneRenewals(user,access);
  }
  @Post('parking/pending-renewals/:id/continue')
  @RequirePermission('business','edit')
  continueRenewal(@Param('id',ParseIntPipe) id:number,@Body() body:{queryId?:number},@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.continueStandaloneRenewal(id,body.queryId,user,access);
  }

  @Get('parking/pending-garages')
  @RequirePermission('business','view')
  pendingGarages(@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.pendingGarageAdjustments(user,access);
  }
  @Post('parking/pending-garages/:id/continue')
  @RequirePermission('business','edit')
  continueGarage(@Param('id',ParseIntPipe) id:number,@Body() body:{room?:string;space?:string;queryId?:number},@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.continueGarageAdjustment(id,body,user,access);
  }

  @Post('parking/operations')
  @RequirePermission('business', 'edit')
  createParkingOperation(@Body() dto: CreateParkingOperationDto, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.createParkingOperation(dto, user, access);
  }

  @Get('parking/operations/:id')
  @RequirePermission('business', 'view')
  getParkingOperation(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser) {
    return this.service.getParkingOperation(id, user);
  }

  @Post('parking/operations/:id/rollback')
  @RequirePermission('business', 'edit')
  rollbackParkingOperation(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser) {
    return this.service.rollbackParkingOperation(id, user);
  }

  @Get('parking/history')
  @RequirePermission('business', 'view')
  getParkingHistory(@Query() query: ParkingHistoryQueryDto, @CurrentUser() user: AuthUser) {
    return this.service.getParkingHistory(query, user);
  }

  @Post('parking/proof-uploads')
  @RequirePermission('business', 'edit')
  createParkingProof(@Body() dto: CreateParkingProofUploadDto, @CurrentUser() user: AuthUser) {
    return this.parkingProof.create(dto, user);
  }

  @Get('parking/proof-uploads/by-plate')
  @RequirePermission('business', 'view')
  parkingProofByPlate(@Query('plate') plate: string, @CurrentUser() user: AuthUser) {
    return this.parkingProof.latestByPlate(plate || '', user);
  }

  @Get('parking/proof-uploads/:id')
  @RequirePermission('business', 'view')
  parkingProofStatus(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser) {
    return this.parkingProof.status(id, user);
  }

  @Post('parking/proof-uploads/:id/review')
  @RequirePermission('business', 'edit')
  reviewParkingProof(@Param('id', ParseIntPipe) id: number, @Body() dto: ReviewParkingProofDto, @CurrentUser() user: AuthUser) {
    return this.service.reviewParkingProof(id, dto.decision, dto.reason, user);
  }

  @Get('parking/fee-rates')
  @RequirePermission('business', 'view')
  parkingRates(@CurrentUser() user: AuthUser) { return this.parkingProof.rates(user); }

  @Post('parking/fee-rates')
  @RequirePermission('business', 'edit')
  saveParkingRates(@Body() dto: ParkingRatesDto, @CurrentUser() user: AuthUser) { return this.parkingProof.saveRates(dto.rates, user); }

  @Get('houses/:houseId/context')
  @RequirePermission('business', 'view')
  houseContext(
    @Param('houseId', ParseIntPipe) houseId: number,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.getHouseContext(houseId, user, access);
  }

  @Get('recent-cards')
  @RequirePermission('business', 'view')
  recentCards(
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.getRecentCards(user, access);
  }

  @Post('recent-legacy-cards/queries')
  @RequirePermission('business', 'view')
  requestRecentLegacyCards(@CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.requestRecentLegacyCards(user, access);
  }

  @Get('recent-legacy-cards/queries')
  @RequirePermission('business', 'view')
  getRecentLegacyCards(@CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.getRecentLegacyCards(user, access);
  }

  @Post('recent-legacy-cards/:personId/access-database')
  @RequirePermission('business', 'edit')
  addRecentLegacyCardToAccessDatabase(
    @Param('personId', ParseIntPipe) personId: number,
    @Body() dto: CreateAccessCardControllerUploadDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.operateRecentLegacyCard(personId, 'access_database_only', dto, user, access);
  }

  @Post('recent-legacy-cards/:personId/controller')
  @RequirePermission('business', 'edit')
  sendRecentLegacyCardToController(
    @Param('personId', ParseIntPipe) personId: number,
    @Body() dto: CreateAccessCardControllerUploadDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.operateRecentLegacyCard(personId, 'controller_upload', dto, user, access);
  }

  @Post('batches')
  @RequirePermission('business', 'edit')
  create(
    @Body() dto: CreateAccessCardIssueDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.create(dto, user, access);
  }

  @Get('cards/history')
  @RequirePermission('business', 'view')
  legacyCardHistory(
    @Query('communityId') communityId: string | undefined,
    @Query('address') address: string | undefined,
    @Query('roomKey') roomKey: string | undefined,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    if (!communityId || !/^\d+$/.test(communityId)) throw new BadRequestException('communityId 不合法');
    if (!address && !roomKey) throw new BadRequestException('请提供 address 或 roomKey');
    return this.service.getLegacyCardHistory(Number(communityId), address, roomKey, user, access);
  }

  @Get('cards/recent')
  @RequirePermission('business', 'view')
  legacyCardRecent(
    @Query('limit') limit: string | undefined,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    if (limit != null && limit !== '' && !/^\d+$/.test(limit)) throw new BadRequestException('limit 不合法');
    return this.service.getLegacyCardRecent(user, access,
      limit == null || limit === '' ? 30 : Number(limit));
  }

  @Post('cards/lifecycle')
  @RequirePermission('business', 'edit')
  requestCardLifecycle(@Body() dto: CreateAccessCardLifecycleDto, @CurrentUser() user: AuthUser) {
    return this.service.requestCardLifecycle(dto, user);
  }

  @Get('cards/:id')
  @RequirePermission('business', 'view')
  legacyCard(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.getLegacyCard(id, user, access);
  }

  /** 发卡页「授权楼栋」候选：该卡所在小区的二期联网门禁门栋 + 默认本楼栋。 */
  @Get('cards/:id/grant-options')
  @RequirePermission('business', 'view')
  legacyCardGrantOptions(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.getLegacyCardGrantOptions(id, user, access);
  }

  @Post('cards/:id/apply-mdb')
  @RequirePermission('business', 'edit')
  applyLegacyCardMdb(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ApplyLegacyCardMdbDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.applyLegacyCardMdb(id, dto, user, access);
  }

  @Post('cards/:id/grant-boards')
  @RequirePermission('business', 'edit')
  grantLegacyCardBoards(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: GrantLegacyCardBoardsDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.grantLegacyCardBoards(id, dto, user, access);
  }

  /** 只读 .88 Access 权限表读回该卡授权（不写 Access 库/控制器），用于页面二次验证。 */
  @Post('cards/:id/verify-grant')
  @RequirePermission('business', 'view')
  verifyLegacyCardGrant(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.verifyLegacyCardGrant(id, user, access);
  }

  @Post('houses/:houseId/history/:historyId/authorizations')
  @RequirePermission('business', 'edit')
  createHistoryAuthorization(
    @Param('houseId', ParseIntPipe) houseId: number,
    @Param('historyId', ParseIntPipe) historyId: number,
    @Body() dto: CreateAccessCardAuthorizationDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.createHistoryAuthorization(houseId, historyId, dto, user, access);
  }

  @Post('houses/:houseId/history/:historyId/revocations')
  @RequirePermission('business', 'edit')
  revokeHistoryAuthorization(
    @Param('houseId', ParseIntPipe) houseId: number,
    @Param('historyId', ParseIntPipe) historyId: number,
    @Body() dto: CreateAccessCardAuthorizationDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.revokeHistoryAuthorization(houseId, historyId, dto, user, access);
  }

  @Post('houses/:houseId/history/:historyId/upload-controller')
  @RequirePermission('business', 'edit')
  uploadHistoryCardToController(
    @Param('houseId', ParseIntPipe) houseId: number,
    @Param('historyId', ParseIntPipe) historyId: number,
    @Body() dto: CreateAccessCardControllerUploadDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.uploadHistoryCardToController(houseId, historyId, dto, user, access);
  }

  @Post('houses/:houseId/history/:historyId/access-database')
  @RequirePermission('business', 'edit')
  addHistoryCardToAccessDatabase(
    @Param('houseId', ParseIntPipe) houseId: number,
    @Param('historyId', ParseIntPipe) historyId: number,
    @Body() dto: CreateAccessCardControllerUploadDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.addHistoryCardToAccessDatabase(houseId, historyId, dto, user, access);
  }

  @Post('door/open')
  @RequirePermission('business', 'edit')
  openDoor(
    @Body() dto: OpenAccessDoorDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.openDoor(dto, user, access);
  }

  @Get('door/task/:id')
  @RequirePermission('business', 'view')
  doorTask(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.getDoorTask(id, user, access);
  }

  @Get('door/controllers')
  @RequirePermission('business', 'view')
  doorControllers(
    @Query('communityId') communityId: string | undefined,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    if (communityId != null && communityId !== '' && !/^\d+$/.test(communityId)) {
      throw new BadRequestException('communityId 不合法');
    }
    return this.service.listDoorControllers(user, access,
      communityId == null || communityId === '' ? undefined : Number(communityId));
  }

  @Post('door/check-online')
  @RequirePermission('business', 'edit')
  checkDoorOnline(
    @Body() dto: CheckDoorOnlineDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.checkDoorOnline(dto, user, access);
  }

  @Post('houses/:houseId/door-operations')
  @RequirePermission('business', 'edit')
  createDoorOperation(
    @Param('houseId', ParseIntPipe) houseId: number,
    @Body() dto: CreateAccessDoorOperationDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.createDoorOperation(houseId, dto, user, access);
  }

  @Post('door-operations')
  @RequirePermission('business', 'edit')
  createStandaloneDoorOperation(
    @Body() dto: CreateAccessDoorOperationDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.createStandaloneDoorOperation(dto, user, access);
  }

  @Get('history-authorizations/:id')
  @RequirePermission('business', 'view')
  historyAuthorization(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser) {
    return this.service.getHistoryAuthorization(id, user);
  }

  @Post('history-authorizations/:id/retry')
  @RequirePermission('business', 'edit')
  retryHistoryAuthorization(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.retryHistoryAuthorization(id, user, access);
  }

  @Get('batches/pending')
  @RequirePermission('business', 'view')
  pendingIssues(@CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.pendingIssues(user, access);
  }

  @Get('batches/:id')
  @RequirePermission('business', 'view')
  getBatch(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.getBatch(id, user, undefined, access);
  }

  @Post('batches/:batchId/items/:itemId/review/:attempt')
  @RequirePermission('business','edit')
  reviewOriginal(@Param('batchId',ParseIntPipe) batch:number,@Param('itemId',ParseIntPipe) item:number,
    @Param('attempt',ParseIntPipe) attempt:number,@CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.reviewOriginal(batch,item,attempt,user,access);
  }

  @Post('batches/:batchId/items/:itemId/retry-write/:attempt')
  @RequirePermission('business', 'edit')
  retryCardWrite(
    @Param('batchId', ParseIntPipe) batchId: number,
    @Param('itemId', ParseIntPipe) itemId: number,
    @Param('attempt', ParseIntPipe) attempt: number,
    @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.retryCardWrite(batchId, itemId, attempt, user, access);
  }

  @Post('batches/:batchId/items/:itemId/retry-access')
  @RequirePermission('business', 'edit')
  retryAccessUpload(
    @Param('batchId', ParseIntPipe) batchId: number,
    @Param('itemId', ParseIntPipe) itemId: number,
    @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.service.retryAccessUpload(batchId, itemId, user, access);
  }

  @Post('batches/:batchId/items/:itemId/retry-legacy')
  @RequirePermission('business','edit')
  retryLegacy(@Param('batchId',ParseIntPipe) batchId:number,@Param('itemId',ParseIntPipe) itemId:number,
    @CurrentUser() user:AuthUser,@CurrentAccess() access:ResolvedAccess) {
    return this.service.retryLegacyArchive(batchId,itemId,user,access);
  }

  @Post('batches/:id/simulate-next')
  @RequirePermission('business', 'edit')
  simulateNext(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser) {
    return this.service.simulateNext(id, user);
  }

  @Post('batches/:id/simulate-legacy-sync')
  @RequirePermission('business', 'edit')
  simulateLegacySync(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser) {
    return this.service.simulateLegacySync(id, user);
  }
}

/** 手机扫码上传页：短期随机 token 是唯一凭据，只能给指定车牌提交一份证明。 */
@Controller('parking-proof')
export class ParkingProofController {
  constructor(private readonly service: ParkingProofService) {}

  @Get('session')
  session(@Query('token') token: string) {
    return this.service.session(token || '');
  }

  @Post('submit')
  @UseInterceptors(FilesInterceptor('file', 10, { limits: { fileSize: 20 * 1024 * 1024 } }))
  submit(@Query('token') token: string, @UploadedFiles() files?: Express.Multer.File[], @Body() body?: Record<string, unknown>) {
    return this.service.submit(token || '', files, body);
  }
}

/** Windows 本地代理专用入口：不用员工 JWT，只接受一次性注册后保存的代理凭据。 */
@Controller('access-card-agent')
export class AccessCardAgentController {
  constructor(private readonly service: AccessCardIssuanceService) {}

  @Post('pair')
  pair(@Headers('x-agent-id') id: string, @Headers('authorization') authorization: string, @Body('deviceToken') deviceToken: unknown) {
    return this.service.pairIssuer(id, bearerToken(authorization), deviceToken);
  }

  @Post('heartbeat')
  heartbeat(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
    @Body() dto: AgentHeartbeatDto,
  ) {
    return this.service.heartbeat(agentKey, bearerToken(authorization), dto);
  }

  @Post('claim')
  claim(
    @Headers('x-card-review') review:string,
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
  ) {
    return this.service.claimAgentTask(agentKey, bearerToken(authorization),review==='1');
  }

  @Post('report')
  report(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
    @Body() dto: AgentReportDto,
  ) {
    return this.service.reportAgentTask(agentKey, bearerToken(authorization), dto);
  }

  @Post('card-preflight')
  cardPreflight(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
    @Body() dto: CardPreflightDto,
  ) {
    return this.service.cardPreflight(agentKey, bearerToken(authorization), dto);
  }

  @Post('desk/claim')
  deskClaim(@Headers('x-agent-id') key:string,@Headers('authorization') auth:string) {
    return this.service.deskAgent(key,bearerToken(auth));
  }

  @Post('desk/report')
  deskReport(@Headers('x-agent-id') key:string,@Headers('authorization') auth:string,@Body() body:Record<string,unknown>) {
    return this.service.deskAgent(key,bearerToken(auth),body);
  }

  @Post('card-index/claim')
  claimIndexPage(@Headers('x-agent-id') key:string,@Headers('authorization') auth:string) {
    return this.service.cardIndexPage(key,bearerToken(auth));
  }

  @Post('card-index/report')
  reportIndexPage(@Headers('x-agent-id') key:string,@Headers('authorization') auth:string,@Body() body:Record<string,unknown>) {
    return this.service.cardIndexPage(key,bearerToken(auth),body);
  }

  @Post('legacy-card-check/claim')
  claimLegacyCardCheck(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
  ) {
    return this.service.claimLegacyCardCheck(agentKey, bearerToken(authorization));
  }

  @Post('legacy-card-check/report')
  reportLegacyCardCheck(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
    @Body() dto: LegacyCardCheckReportDto,
  ) {
    return this.service.reportLegacyCardCheck(agentKey, bearerToken(authorization), dto);
  }

  @Post('legacy-history/claim')
  claimLegacyHistory(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
  ) {
    return this.service.claimLegacyHistory(agentKey, bearerToken(authorization));
  }

  @Post('legacy-history/report')
  reportLegacyHistory(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
    @Body() dto: LegacyHistoryReportDto,
  ) {
    return this.service.reportLegacyHistory(agentKey, bearerToken(authorization), dto);
  }

  @Post('access-permissions/claim')
  claimAccessPermissions(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
  ) {
    return this.service.claimAccessPermissions(agentKey, bearerToken(authorization));
  }

  @Post('access-permissions/report')
  reportAccessPermissions(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
    @Body() dto: AccessPermissionReportDto,
  ) {
    return this.service.reportAccessPermissions(agentKey, bearerToken(authorization), dto);
  }

  @Post('history-authorizations/claim')
  claimHistoryAuthorization(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
  ) {
    return this.service.claimHistoryAuthorization(agentKey, bearerToken(authorization));
  }

  @Post('history-authorizations/report')
  reportHistoryAuthorization(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
    @Body() dto: AccessCardAuthorizationReportDto,
  ) {
    return this.service.reportHistoryAuthorization(agentKey, bearerToken(authorization), dto);
  }

  @Post('parking/queries/claim')
  claimParkingQuery(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
  ) {
    return this.service.claimParkingQuery(agentKey, bearerToken(authorization));
  }

  @Post('parking/queries/report')
  reportParkingQuery(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
    @Body() dto: ParkingQueryReportDto,
  ) {
    return this.service.reportParkingQuery(agentKey, bearerToken(authorization), dto);
  }

  @Post('parking/owners/updates/claim')
  claimParkingOwnerUpdate(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
  ) {
    return this.service.claimParkingOwnerUpdate(agentKey, bearerToken(authorization));
  }

  @Post('parking/owners/updates/report')
  reportParkingOwnerUpdate(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
    @Body() dto: ParkingOwnerUpdateReportDto,
  ) {
    return this.service.reportParkingOwnerUpdate(agentKey, bearerToken(authorization), dto);
  }

  @Post('parking/operations/claim')
  claimParkingOperation(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
  ) {
    return this.service.claimParkingOperation(agentKey, bearerToken(authorization));
  }

  @Post('parking/operations/report')
  reportParkingOperation(
    @Headers('x-agent-id') agentKey: string,
    @Headers('authorization') authorization: string,
    @Body() dto: ParkingOperationReportDto,
  ) {
    return this.service.reportParkingOperation(agentKey, bearerToken(authorization), dto);
  }
}
