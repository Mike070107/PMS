import { Controller, Get, Param, ParseIntPipe, Query, UseGuards } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../../common/current-user.decorator';
import { RequirePermission } from '../../common/require-permission.decorator';
import { ResolvedAccess } from '../access/access.service';
import { CurrentAccess } from '../access/current-access.decorator';
import { PermissionsGuard } from '../access/permissions.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AnalysisStatisticsService } from './analysis.service';
import { LedgerStatisticsService } from './ledger.service';
import { MiscReportService } from './misc-report.service';
import { TicketReportService } from './ticket-report.service';
import { ArrearsStatisticsService } from './arrears.service';
import { CollectionStatisticsService } from './collection.service';
import {
  ArrearsPrepaidBillsQueryDto,
  CollectionAnalysisDetailQueryDto,
  CollectionAnalysisQueryDto,
  ArrearsPrepaidDetailQueryDto,
  ArrearsPrepaidSummaryQueryDto,
  CollectionAssessmentQueryDto,
  CollectionDailyQueryDto,
  CollectionDetailQueryDto,
  CollectionFeeNatureQueryDto,
  CollectionMonthlyQueryDto,
  CollectionSummaryQueryDto,
  MonthlyReportQueryDto,
  CompositeMonthlyQueryDto,
  BuildingLedgerQueryDto,
  OwnerLedgerQueryDto,
  PropertySummaryQueryDto,
  ReliefQueryDto,
  TicketSummaryQueryDto,
  TicketItemsSummaryQueryDto,
  TicketItemsDetailQueryDto,
  TicketsQueryDto,
  SignoffQueryDto,
  StatisticsAnnualDetailQueryDto,
  StatisticsAnnualQueryDto,
  StatisticsBillsQueryDto,
} from './dto';
import { StatisticsService } from './statistics.service';

/** 统计汇总报表：全部只读、复用 business:view 权限，数据范围由管理处→小区映射收敛。 */
@Controller('statistics')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class StatisticsController {
  constructor(
    private readonly statisticsService: StatisticsService,
    private readonly collectionService: CollectionStatisticsService,
    private readonly arrearsService: ArrearsStatisticsService,
    private readonly analysisService: AnalysisStatisticsService,
    private readonly ledgerService: LedgerStatisticsService,
    private readonly miscService: MiscReportService,
    private readonly ticketService: TicketReportService,
  ) {}

  @Get('options')
  @RequirePermission('business', 'view')
  options(@CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.statisticsService.options(user, access);
  }

  @Get('annual')
  @RequirePermission('business', 'view')
  annual(
    @Query() query: StatisticsAnnualQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.statisticsService.annual(query, user, access);
  }

  @Get('annual/detail')
  @RequirePermission('business', 'view')
  annualDetail(
    @Query() query: StatisticsAnnualDetailQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.statisticsService.annualDetail(query, user, access);
  }

  @Get('annual/detail/bills')
  @RequirePermission('business', 'view')
  annualDetailBills(
    @Query() query: StatisticsBillsQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.statisticsService.annualDetailBills(query, user, access);
  }

  /** P2-A 收费汇总：实收/退款按收费项目/管理处/收款方式/收款人分组。 */
  @Get('collection/summary')
  @RequirePermission('business', 'view')
  collectionSummary(
    @Query() query: CollectionSummaryQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.collectionService.collectionSummary(query, user, access);
  }

  /** P2-A 实收明细：逐笔账单，合计 = 实收 - 退款。 */
  @Get('collection/fee-nature')
  @RequirePermission('business', 'view')
  collectionFeeNature(
    @Query() query: CollectionFeeNatureQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.collectionService.collectionFeeNature(query, user, access);
  }

  @Get('collection/detail')
  @RequirePermission('business', 'view')
  collectionDetail(
    @Query() query: CollectionDetailQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.collectionService.collectionDetail(query, user, access);
  }

  /** P2-A 日常收费项目收款日报表。 */
  /** 欠收与溢收汇总：按管理处/收费项目汇总 + 房屋明细 + 逐笔。 */
  @Get('arrears-prepaid/summary')
  @RequirePermission('business', 'view')
  arrearsPrepaidSummary(
    @Query() query: ArrearsPrepaidSummaryQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.arrearsService.arrearsPrepaidSummary(query, user, access);
  }

  @Get('arrears-prepaid/detail')
  @RequirePermission('business', 'view')
  arrearsPrepaidDetail(
    @Query() query: ArrearsPrepaidDetailQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.arrearsService.arrearsPrepaidDetail(query, user, access);
  }

  @Get('arrears-prepaid/detail/bills')
  @RequirePermission('business', 'view')
  arrearsPrepaidBills(
    @Query() query: ArrearsPrepaidBillsQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.arrearsService.arrearsPrepaidBills(query, user, access);
  }

  /** 收缴考核：房屋 × 12 个月应收/已收 + 金额/户数收缴率。 */
  @Get('collection-assessment')
  @RequirePermission('business', 'view')
  collectionAssessment(
    @Query() query: CollectionAssessmentQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.arrearsService.collectionAssessment(query, user, access);
  }

  /** 收款分析（按户 5 指标）+ 该户逐笔。 */
  @Get('collection-analysis')
  @RequirePermission('business', 'view')
  collectionAnalysis(
    @Query() query: CollectionAnalysisQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.analysisService.collectionAnalysis(query, user, access);
  }

  @Get('collection-analysis/detail')
  @RequirePermission('business', 'view')
  collectionAnalysisDetail(
    @Query() query: CollectionAnalysisDetailQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.analysisService.collectionAnalysisDetail(query, user, access);
  }

  /** 收费月报表（核心 9 指标；其余列 pendingColumns 标待截图）。 */
  @Get('composite-monthly')
  @RequirePermission('business', 'view')
  compositeMonthly(@Query() query: CompositeMonthlyQueryDto, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.analysisService.compositeMonthly(query, user, access);
  }

  @Get('monthly-report')
  @RequirePermission('business', 'view')
  monthlyReport(
    @Query() query: MonthlyReportQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.analysisService.monthlyReport(query, user, access);
  }

  /** P3-A 基础台账：房产汇总 / 住户台账 / 楼房台账。 */
  @Get('property-summary')
  @RequirePermission('business', 'view')
  propertySummary(
    @Query() query: PropertySummaryQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.ledgerService.propertySummary(query, user, access);
  }

  @Get('owner-ledger')
  @RequirePermission('business', 'view')
  ownerLedger(
    @Query() query: OwnerLedgerQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.ledgerService.ownerLedger(query, user, access);
  }

  @Get('building-ledger')
  @RequirePermission('business', 'view')
  buildingLedger(
    @Query() query: BuildingLedgerQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.ledgerService.buildingLedger(query, user, access);
  }

  /** P4-A 减免情况统计 / 签报情况统计。 */
  @Get('relief')
  @RequirePermission('business', 'view')
  relief(
    @Query() query: ReliefQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.miscService.relief(query, user, access);
  }

  @Get('signoffs')
  @RequirePermission('business', 'view')
  signoffs(
    @Query() query: SignoffQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.miscService.signoffs(query, user, access);
  }

  /** P2-E 收款汇总表（bills 金额块 + tickets 开票块 + 收款人块）。 */
  @Get('ticket-summary')
  @RequirePermission('business', 'view')
  ticketSummary(
    @Query() query: TicketSummaryQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.ticketService.ticketSummary(query, user, access);
  }

  /** P2-E 票据情况统计。 */
  @Get('tickets')
  @RequirePermission('business', 'view')
  tickets(
    @Query() query: TicketsQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.ticketService.tickets(query, user, access);
  }

  @Get('ticket-items/summary')
  @RequirePermission('business', 'view')
  ticketItemsSummary(
    @Query() query: TicketItemsSummaryQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.ticketService.ticketItemsSummary(query, user, access);
  }

  @Get('ticket-items/detail')
  @RequirePermission('business', 'view')
  ticketItemsDetail(
    @Query() query: TicketItemsDetailQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.ticketService.ticketItemsDetail(query, user, access);
  }

  @Get('tickets/:id/items')
  @RequirePermission('business', 'view')
  ticketItems(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.ticketService.ticketItems(id, user, access);
  }

  @Get('daily')
  @RequirePermission('business', 'view')
  daily(
    @Query() query: CollectionDailyQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.collectionService.daily(query, user, access);
  }

  /** P2-A 月报表。 */
  @Get('monthly')
  @RequirePermission('business', 'view')
  monthly(
    @Query() query: CollectionMonthlyQueryDto,
    @CurrentUser() user: AuthUser,
    @CurrentAccess() access: ResolvedAccess,
  ) {
    return this.collectionService.monthly(query, user, access);
  }
}
