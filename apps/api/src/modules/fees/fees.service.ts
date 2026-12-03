import { resolveAddressForTenant, type AddressFilter } from '../../common/address-lookup';
import { recordOwnerPhoneUsage } from '../../common/owner-phone-activity';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, DataSource, EntityManager, In, Repository, SelectQueryBuilder } from 'typeorm';
import { AuthUser } from '../../common/current-user.decorator';
import { nameToInitials } from '../../common/pinyin-initials';
import {
  FEE_ITEM_CODES,
  FEE_PAYMENT_METHOD_VALUES,
  FeeBillSource,
  FeeBillStatus,
  FeeStandardStatus,
  OwnerSource,
  UserRole,
  UserStatus,
  feeItemName,
} from '../../common/enums';
import { addNaturalOrderBy } from '../../common/natural-order';
import { FeeTemplatesService } from './fee-templates.service';
import { HouseIndex } from '../../common/house-index';
import { ResolvedAccess } from '../access/access.service';
import { scopeCommunityIds } from '../access/scope.util';
import { Building, Community, FeeBill, FeeStandard, House, User } from '../../entities';
import {
  ArrearsQueryDto,
  CancelBillsDto,
  CreateCashierChargeDto,
  UpdateCashierContactDto,
  CreateBillDto,
  CreateStandardDto,
  FeeReportQueryDto,
  FeeReportDetailQueryDto,
  GenerateBillsDto,
  ImportFeesDto,
  ListBillsQueryDto,
  ListStandardsQueryDto,
  PageQueryDto,
  PayBillsDto,
  RefundReceiptDto,
  UpdateBillDto,
  UpdateStandardDto,
} from './dto';
import {
  assertReceiptRefundable,
  markRefundedRemark,
  mergeCashierContact,
  normalizeCashierContact,
  normalizeCashierItems,
  reversalRemark,
} from './cashier.util';
import {
  FEE_TZ,
  TrendGranularity,
  dayStart,
  daysBetween,
  foldToBuckets,
  growthRate,
  nextDayStart,
  previousRange,
  shareRatio,
  todayInTz,
  todayRange,
} from './report.util';
import {
  misLabel,
  misOfficeCommunityId,
  misOfficeLabel,
  misOfficesForScope,
} from './fee-report-mis.util';

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 500;

/** 一次「生成账单」最多铺多少户，超过就说清楚而不是把库写爆 */
const GENERATE_LIMIT = 20000;

/**
 * 「几笔收款」：一张收据算一笔。
 * 旧库导入的明细可能没有收据号，那就按明细各算一笔 ——
 * COUNT(DISTINCT receipt_no) 会把 NULL 全丢掉，一整批历史收款会统计成 0 笔。
 */
const PAID_TXN_EXPR = `COUNT(DISTINCT COALESCE(f.receipt_no, 'bill#' || f.id))`;

/** 老库导进来的流水有的没记收款方式，对账表给它单独一列，不能默默并进「其他」 */
const UNKNOWN_METHOD = 'unknown';

/** MIS 报表口径：空收款方式/收款人统一「未记录」。 */
const MIS_UNRECORDED = '未记录';
const METHOD_LABEL_SQL = `COALESCE(NULLIF(TRIM(b.payment_method),''),'${MIS_UNRECORDED}')`;
const CASHIER_LABEL_SQL = `COALESCE(NULLIF(TRIM(b.cashier),''),'${MIS_UNRECORDED}')`;
const normalizeMisLabel = misLabel;

export interface PagedResult<T> {
  rows: T[];
  total: number;
  page: number;
  pageSize: number;
}

@Injectable()
export class FeesService {
  constructor(
    @InjectRepository(FeeBill)
    private readonly billRepo: Repository<FeeBill>,
    @InjectRepository(FeeStandard)
    private readonly standardRepo: Repository<FeeStandard>,
    @InjectRepository(House)
    private readonly houseRepo: Repository<House>,
    @InjectRepository(Community)
    private readonly communityRepo: Repository<Community>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly dataSource: DataSource,
    private readonly feeTemplates: FeeTemplatesService,
  ) {}

  // ==================== 账单 ====================

  async listBills(
    query: ListBillsQueryDto,
    user: AuthUser,
    access?: ResolvedAccess,
  ): Promise<PagedResult<any>> {
    const tenantId = this.requireTenant(user);
    const scope = await this.archiveFeeScope(tenantId, query, access);
    if (scope && !scope.length) return this.emptyPage(query);

    const qb = this.billRepo
      .createQueryBuilder('f')
      .innerJoin(House, 'h', 'h.id = f.house_id AND h.tenant_id = f.tenant_id')
      .innerJoin(Building, 'b', 'b.id = h.building_id')
      .innerJoin(Community, 'c', 'c.id = b.community_id')
      .where('f.tenant_id = :tenantId', { tenantId });

    this.applyBillFilters(qb, query, scope, await resolveAddressForTenant(this.dataSource, tenantId, query.q));

    const total = await qb.getCount();
    const { page, pageSize } = this.paging(query);

    qb.select([
      'f.id AS id',
      'f.house_id AS "houseId"',
      'f.community_id AS "communityId"',
      'f.owner_id AS "ownerId"',
      'f.owner_name AS "ownerName"',
      'f.fee_code AS "feeCode"',
      'f.fee_name AS "feeName"',
      'f.period AS period',
      'f.amount_cents AS "amountCents"',
      'f.quantity AS quantity',
      'f.unit AS unit',
      'f.unit_price_cents AS "unitPriceCents"',
      'f.service_from AS "serviceFrom"',
      'f.service_to AS "serviceTo"',
      'f.vehicle_plate AS "vehiclePlate"',
      'f.status AS status',
      'f.paid_at AS "paidAt"',
      'f.payment_method AS "paymentMethod"',
      'f.receipt_no AS "receiptNo"',
      'f.original_receipt_no AS "originalReceiptNo"',
      'f.reversal_receipt_no AS "reversalReceiptNo"',
      'f.invoice_no AS "invoiceNo"',
      'f.cashier AS cashier',
      'f.remark AS remark',
      'f.source AS source',
      'c.name AS "communityName"',
      'b.lane AS lane',
      'b.building_no AS "buildingNo"',
      'h.room_no AS "roomNo"',
      'h.property_type AS "propertyType"',
    ])
      .orderBy('f.paid_at', 'DESC', 'NULLS LAST')
      .addOrderBy('f.id', 'DESC')
      .addOrderBy('c.id', 'ASC');
    addNaturalOrderBy(qb, 'b.lane');
    addNaturalOrderBy(qb, 'b.building_no');
    addNaturalOrderBy(qb, 'h.room_no');
    qb.addOrderBy('f.id', 'DESC')
      .offset((page - 1) * pageSize)
      .limit(pageSize);

    const rows = await qb.getRawMany<any>();
    return {
      rows: rows.map((r) => this.mapBillRow(r)),
      total,
      page,
      pageSize,
    };
  }

  /** 当前筛选条件下的应收 / 实收 / 欠费合计（分），列表页顶部四个数用 */
  async billSummary(query: ListBillsQueryDto, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const scope = await this.archiveFeeScope(tenantId, query, access);
    if (scope && !scope.length) {
      return { billCount: 0, dueCents: 0, paidCents: 0, unpaidCents: 0, unpaidCount: 0 };
    }
    const qb = this.billRepo
      .createQueryBuilder('f')
      .innerJoin(House, 'h', 'h.id = f.house_id AND h.tenant_id = f.tenant_id')
      .innerJoin(Building, 'b', 'b.id = h.building_id')
      .innerJoin(Community, 'c', 'c.id = b.community_id')
      .where('f.tenant_id = :tenantId', { tenantId });
    this.applyBillFilters(qb, query, scope, await resolveAddressForTenant(this.dataSource, tenantId, query.q));

    const raw = await qb
      .select('COUNT(*)', 'billCount')
      // 作废的账单不算应收 —— 免收/误生成的单子留痕但不该出现在欠费统计里
      .addSelect(
        `COALESCE(SUM(CASE WHEN f.status <> :cancelled THEN f.amount_cents ELSE 0 END), 0)`,
        'dueCents',
      )
      .addSelect(
        `COALESCE(SUM(CASE WHEN f.status IN (:paid, :refunded) THEN f.amount_cents ELSE 0 END), 0)`,
        'paidCents',
      )
      .addSelect(
        `COALESCE(SUM(CASE WHEN f.status = :unpaid THEN f.amount_cents ELSE 0 END), 0)`,
        'unpaidCents',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE f.status = :unpaid)`,
        'unpaidCount',
      )
      .setParameters({
        cancelled: FeeBillStatus.CANCELLED,
        paid: FeeBillStatus.PAID,
        refunded: FeeBillStatus.REFUNDED,
        unpaid: FeeBillStatus.UNPAID,
      })
      .getRawOne<any>();

    return {
      billCount: Number(raw?.billCount || 0),
      dueCents: Number(raw?.dueCents || 0),
      paidCents: Number(raw?.paidCents || 0),
      unpaidCents: Number(raw?.unpaidCents || 0),
      unpaidCount: Number(raw?.unpaidCount || 0),
    };
  }

  // ==================== 报表 ====================

  /**
   * 报表与对账共用的「实收」取数：paid_at 落在区间内、状态是已收或红冲的明细。
   *
   * fee_bills 上直接挂了 community_id，所以不用联房屋/楼栋/小区三张表，
   * 统计走单表扫描。筛选条件只认报表这几项，和账单列表那套刻意分开 ——
   * 账单列表按账期找单子，这里按钱什么时候到账找流水。
   */
  private paidBillsQuery(
    tenantId: number,
    scope: number[] | null,
    query: FeeReportQueryDto,
    rangeFrom: string,
    rangeTo: string,
  ) {
    const qb = this.billRepo
      .createQueryBuilder('f')
      .where('f.tenant_id = :tenantId', { tenantId })
      .andWhere('f.paid_at IS NOT NULL')
      .andWhere('f.status IN (:...paidStatuses)', {
        paidStatuses: [FeeBillStatus.PAID, FeeBillStatus.REFUNDED],
      })
      .andWhere('f.paid_at >= :rangeFrom AND f.paid_at < :rangeTo', {
        rangeFrom: dayStart(rangeFrom),
        rangeTo: nextDayStart(rangeTo),
      });
    if (scope) qb.andWhere('f.community_id IN (:...scopeIds)', { scopeIds: scope });
    if (query.communityId) qb.andWhere('f.community_id = :cid', { cid: query.communityId });
    if (query.feeCode) qb.andWhere('f.fee_code = :feeCode', { feeCode: query.feeCode });
    if (query.paymentMethod) qb.andWhere('f.payment_method = :pm', { pm: query.paymentMethod });
    return qb;
  }

  /**
   * 旧 MIS 镜像实收聚合（收费报表 additive 部分）。
   *
   * 口径：mis_mirror_bill 中 refund_date IS NULL 且 paid_date ∈ [from, to+1) 的 amount_cents；
   * MIS 没有票据/欠费概念，实收即净额；method/cashier 空归「未记录」；day 按 paid_date。
   * 与 PMS 数据互斥由调用方（同小区 PMS 优先）决定 offices 列表。
   */
  private async misReportPart(
    tenantId: number,
    query: FeeReportQueryDto,
    offices: string[],
    from: string,
    to: string,
  ) {
    const empty = {
      totals: {
        netCents: 0, chargedCents: 0, refundedCents: 0, receiptCount: 0, houseCount: 0, itemCount: 0,
      },
      dayRows: [] as Array<{ day: string; amountCents: number; count: number }>,
      byFee: [] as Array<{ feeCode: string; feeName: string; amountCents: number; count: number }>,
      byMethod: [] as Array<{ method: string | null; amountCents: number; count: number }>,
      byCashier: [] as Array<{ cashier: string | null; amountCents: number; count: number }>,
      byOffice: [] as Array<{ officeCode: string; amountCents: number; count: number }>,
    };
    if (!offices.length) return empty;
    try {
    const params: unknown[] = [];
    const add = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };
    const where = [
      `b.office_code IN (${offices.map((office) => add(office)).join(',')})`,
      `b.paid_date >= ${add(from)}::date`,
      `b.paid_date < (${add(to)}::date + INTERVAL '1 day')`,
      'b.refund_date IS NULL',
    ];
    if (query.feeCode) where.push(`b.fee_code = ${add(query.feeCode)}`);
    if (query.paymentMethod) {
      where.push(`${METHOD_LABEL_SQL} = ${add(normalizeMisLabel(query.paymentMethod))}`);
    }
    const whereSql = where.join(' AND ');
    // 参数已一次性建好，Promise.all 内不再追加，避免并发共享参数数组。
    const [totalsRaw, dayRows, feeRows, methodRows, cashierRows, officeRows, feeItems] = await Promise.all([
      this.dataSource.query(
        `SELECT COALESCE(SUM(b.amount_cents),0)::bigint AS "netCents",
                COALESCE(SUM(CASE WHEN b.amount_cents > 0 THEN b.amount_cents ELSE 0 END),0)::bigint AS "chargedCents",
                COALESCE(-SUM(CASE WHEN b.amount_cents < 0 THEN b.amount_cents ELSE 0 END),0)::bigint AS "refundedCents",
                COUNT(*)::int AS "receiptCount",
                COUNT(DISTINCT b.s_id)::int AS "houseCount",
                COUNT(*)::int AS "itemCount"
           FROM mis_mirror_bill b WHERE ${whereSql}`,
        params,
      ),
      this.dataSource.query(
        `SELECT to_char(b.paid_date,'YYYY-MM-DD') AS "day",
                COALESCE(SUM(b.amount_cents),0)::bigint AS "amountCents", COUNT(*)::int AS "count"
           FROM mis_mirror_bill b WHERE ${whereSql} GROUP BY 1 ORDER BY 1`,
        params,
      ),
      this.dataSource.query(
        `SELECT b.fee_code AS "feeCode",
                COALESCE(NULLIF(MAX(fi.fee_name),''),NULLIF(MAX(b.fee_name),''),b.fee_code) AS "feeName",
                COALESCE(SUM(b.amount_cents),0)::bigint AS "amountCents", COUNT(*)::int AS "count"
           FROM mis_mirror_bill b
           LEFT JOIN mis_mirror_fee_item fi ON fi.fee_code = b.fee_code
          WHERE ${whereSql} GROUP BY b.fee_code`,
        params,
      ),
      this.dataSource.query(
        `SELECT ${METHOD_LABEL_SQL} AS "method",
                COALESCE(SUM(b.amount_cents),0)::bigint AS "amountCents", COUNT(*)::int AS "count"
           FROM mis_mirror_bill b WHERE ${whereSql} GROUP BY 1`,
        params,
      ),
      this.dataSource.query(
        `SELECT ${CASHIER_LABEL_SQL} AS "cashier",
                COALESCE(SUM(b.amount_cents),0)::bigint AS "amountCents", COUNT(*)::int AS "count"
           FROM mis_mirror_bill b WHERE ${whereSql} GROUP BY 1`,
        params,
      ),
      this.dataSource.query(
        `SELECT b.office_code AS "officeCode",
                COALESCE(SUM(b.amount_cents),0)::bigint AS "amountCents", COUNT(*)::int AS "count"
           FROM mis_mirror_bill b WHERE ${whereSql} GROUP BY 1`,
        params,
      ),
      this.dataSource.query(`SELECT fee_code AS "feeCode", fee_name AS "feeName" FROM mis_mirror_fee_item`),
    ]);
    const feeNameByCode = new Map(feeItems.map((row: any) => [String(row.feeCode), String(row.feeName ?? '')]));
    const totalsRow = totalsRaw[0] ?? {};
    return {
      totals: {
        netCents: Number(totalsRow.netCents || 0),
        chargedCents: Number(totalsRow.chargedCents || 0),
        refundedCents: Number(totalsRow.refundedCents || 0),
        receiptCount: Number(totalsRow.receiptCount || 0),
        houseCount: Number(totalsRow.houseCount || 0),
        itemCount: Number(totalsRow.itemCount || 0),
      },
      dayRows: dayRows.map((row: any) => ({ day: String(row.day), amountCents: Number(row.amountCents || 0), count: Number(row.count || 0) })),
      byFee: feeRows.map((row: any) => ({
        feeCode: row.feeCode,
        feeName: row.feeName ?? feeNameByCode.get(String(row.feeCode)) ?? row.feeCode,
        amountCents: Number(row.amountCents || 0),
        count: Number(row.count || 0),
      })),
      byMethod: methodRows.map((row: any) => ({ method: row.method ?? null, amountCents: Number(row.amountCents || 0), count: Number(row.count || 0) })),
      byCashier: cashierRows.map((row: any) => ({ cashier: row.cashier ?? null, amountCents: Number(row.amountCents || 0), count: Number(row.count || 0) })),
      byOffice: officeRows.map((row: any) => ({ officeCode: String(row.officeCode), amountCents: Number(row.amountCents || 0), count: Number(row.count || 0) })),
    };
    } catch {
      // mis_mirror_* 迁移未执行/镜像表缺失时，收费报表仍只展示 PMS 数据，不影响原有页面。
      return empty;
    }
  }

  /** 本次请求可返回的 MIS 管理处：数据范围 + communityId + 同小区 PMS 优先剔除。 */
  private misOfficesForReport(scope: number[] | null, query: FeeReportQueryDto, pmsCommunityIds?: Set<number>) {
    return misOfficesForScope(scope, query.communityId)
      .filter((mapping) => !pmsCommunityIds?.has(mapping.communityId));
  }

  /**
   * 收费报表：总览（含环比）+ 趋势 + 收款方式 / 费用项目 / 小区 / 收费员分布。
   *
   * 口径只有一个：按 paid_at 落在区间内的实收明细统计，和账期无关
   * （12 月的房租 1 月才收，算 1 月的收入）。
   * 红冲的原单和负数红冲单都带 paid_at，两条相加为 0 —— 当天收完当天红冲
   * 等于没收，隔月红冲则冲减红冲发生那个月，和收费员手上的现金一致。
   * P2-E：额外合并旧 MIS 镜像实收（同小区有 PMS 数据时只用 PMS，避免重复）。
   */
  async feeReport(query: FeeReportQueryDto, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const scope = await this.archiveFeeScope(tenantId, query, access);
    const { from, to } = this.reportRange(query);
    const granularity: TrendGranularity = query.granularity ?? 'day';
    const prev = previousRange(from, to);
    if (scope && !scope.length) return this.emptyReport(from, to, prev, granularity);

    const base = (rangeFrom: string, rangeTo: string) =>
      this.paidBillsQuery(tenantId, scope, query, rangeFrom, rangeTo);

    const totalsOf = async (rangeFrom: string, rangeTo: string) => {
      const raw = await base(rangeFrom, rangeTo)
        .select('COALESCE(SUM(f.amount_cents), 0)', 'netCents')
        .addSelect(
          'COALESCE(SUM(CASE WHEN f.amount_cents > 0 THEN f.amount_cents ELSE 0 END), 0)',
          'chargedCents',
        )
        .addSelect(
          'COALESCE(-SUM(CASE WHEN f.amount_cents < 0 THEN f.amount_cents ELSE 0 END), 0)',
          'refundedCents',
        )
        .addSelect(PAID_TXN_EXPR, 'receiptCount')
        .addSelect('COUNT(DISTINCT f.house_id)', 'houseCount')
        .addSelect('COUNT(*)', 'itemCount')
        .getRawOne<any>();
      return {
        netCents: Number(raw?.netCents || 0),
        chargedCents: Number(raw?.chargedCents || 0),
        refundedCents: Number(raw?.refundedCents || 0),
        receiptCount: Number(raw?.receiptCount || 0),
        houseCount: Number(raw?.houseCount || 0),
        itemCount: Number(raw?.itemCount || 0),
      };
    };

    const [totals, previous] = await Promise.all([
      totalsOf(from, to),
      totalsOf(prev.from, prev.to),
    ]);

    // 趋势只按上海自然日分组，周/月在 Node 里折 —— 边界算法只留一份
    const dayRows = await base(from, to)
      .select(`to_char(f.paid_at AT TIME ZONE '${FEE_TZ}', 'YYYY-MM-DD')`, 'day')
      .addSelect('COALESCE(SUM(f.amount_cents), 0)', 'amountCents')
      .addSelect(PAID_TXN_EXPR, 'count')
      .groupBy('day')
      .orderBy('day', 'ASC')
      .getRawMany<any>();

    const breakdown = async (
      expr: string,
      alias: string,
      tune?: (qb: SelectQueryBuilder<FeeBill>) => void,
    ) => {
      const qb = base(from, to)
        .select(expr, alias)
        .addSelect('COALESCE(SUM(f.amount_cents), 0)', 'amountCents')
        .addSelect(PAID_TXN_EXPR, 'count');
      tune?.(qb);
      // 按表达式分组而不是按别名：Postgres 会把未加引号的 feeCode 折成小写，
      // 和 TypeORM 输出的 "feeCode" 对不上就直接报列不存在
      return qb
        .groupBy(expr)
        .orderBy('"amountCents"', 'DESC')
        .getRawMany<any>();
    };

    const [methodRows, feeRows, communityRows, cashierRows] = await Promise.all([
      breakdown('f.payment_method', 'method'),
      breakdown('f.fee_code', 'feeCode', (qb) => {
        qb.addSelect('MAX(f.fee_name)', 'feeName');
      }),
      breakdown('f.community_id', 'communityId', (qb) => {
        qb.leftJoin(Community, 'c', 'c.id = f.community_id').addSelect('MAX(c.name)', 'communityName');
      }),
      breakdown('f.cashier', 'cashier'),
    ]);

    // ---- 旧 MIS 镜像实收合并（同 community 有 PMS 数据时只用 PMS，避免重复） ----
    const pmsCommunityIds = new Set<number>(communityRows
      .map((row: any) => Number(row.communityId))
      .filter((value: number) => Number.isFinite(value) && value > 0));
    const misMappings = this.misOfficesForReport(scope, query, pmsCommunityIds);
    const misOffices = misMappings.map((mapping) => mapping.officeCode);
    const [misPart, misPrevPart] = await Promise.all([
      this.misReportPart(tenantId, query, misOffices, from, to),
      this.misReportPart(tenantId, query, misOffices, prev.from, prev.to),
    ]);
    const combinedTotals = {
      netCents: totals.netCents + misPart.totals.netCents,
      chargedCents: totals.chargedCents + misPart.totals.chargedCents,
      refundedCents: totals.refundedCents + misPart.totals.refundedCents,
      receiptCount: totals.receiptCount + misPart.totals.receiptCount,
      houseCount: totals.houseCount + misPart.totals.houseCount,
      itemCount: totals.itemCount + misPart.totals.itemCount,
    };
    const combinedPrevious = {
      netCents: previous.netCents + misPrevPart.totals.netCents,
      chargedCents: previous.chargedCents + misPrevPart.totals.chargedCents,
      refundedCents: previous.refundedCents + misPrevPart.totals.refundedCents,
      receiptCount: previous.receiptCount + misPrevPart.totals.receiptCount,
      houseCount: previous.houseCount + misPrevPart.totals.houseCount,
      itemCount: previous.itemCount + misPrevPart.totals.itemCount,
    };
    const share = (cents: number) => shareRatio(cents, combinedTotals.netCents);
    const dayMap = new Map<string, { day: string; amountCents: number; count: number }>();
    for (const row of [...dayRows, ...misPart.dayRows]) {
      const hit = dayMap.get(row.day) ?? { day: row.day, amountCents: 0, count: 0 };
      hit.amountCents += Number(row.amountCents || 0);
      hit.count += Number(row.count || 0);
      dayMap.set(row.day, hit);
    }
    const feeMap = new Map<string, { feeCode: string; feeName: string; amountCents: number; count: number }>();
    for (const row of feeRows) {
      feeMap.set(String(row.feeCode), {
        feeCode: row.feeCode,
        feeName: row.feeName ?? feeItemName(row.feeCode),
        amountCents: Number(row.amountCents || 0),
        count: Number(row.count || 0),
      });
    }
    for (const row of misPart.byFee) {
      const hit = feeMap.get(String(row.feeCode));
      if (hit) {
        hit.amountCents += row.amountCents;
        hit.count += row.count;
        if (!hit.feeName) hit.feeName = row.feeName;
      } else {
        feeMap.set(String(row.feeCode), { ...row });
      }
    }
    const mergeByLabel = (pmsRows: any[], misRows: Array<{ amountCents: number; count: number }>, field: 'method' | 'cashier') => {
      const map = new Map<string, { value: string | null; amountCents: number; count: number }>();
      for (const row of pmsRows) {
        const key = row[field] ?? MIS_UNRECORDED;
        const hit = map.get(key) ?? { value: row[field] ?? null, amountCents: 0, count: 0 };
        hit.amountCents += Number(row.amountCents || 0);
        hit.count += Number(row.count || 0);
        map.set(key, hit);
      }
      for (const row of misRows as any[]) {
        const key = row[field] ?? MIS_UNRECORDED;
        const hit = map.get(key) ?? { value: row[field] ?? MIS_UNRECORDED, amountCents: 0, count: 0 };
        hit.amountCents += Number(row.amountCents || 0);
        hit.count += Number(row.count || 0);
        map.set(key, hit);
      }
      return [...map.values()].map((row) => ({
        [field]: row.value,
        amountCents: row.amountCents,
        count: row.count,
        share: share(row.amountCents),
      } as any));
    };
    const misCommunityRows = misPart.byOffice.map((row) => {
      const mapping = misMappings.find((item) => item.officeCode === row.officeCode);
      return {
        communityId: mapping?.communityId ?? misOfficeCommunityId(row.officeCode),
        communityName: misOfficeLabel(row.officeCode),
        label: misOfficeLabel(row.officeCode),
        source: 'mis' as const,
        officeCode: row.officeCode,
        amountCents: row.amountCents,
        count: row.count,
      };
    });
    const byCommunity = [
      ...communityRows.map((row: any) => ({
        communityId: row.communityId === null ? null : Number(row.communityId),
        communityName: row.communityName ?? null,
        source: 'pms' as const,
        amountCents: Number(row.amountCents || 0),
        count: Number(row.count || 0),
      })),
      ...misCommunityRows,
    ]
      .map((row) => ({ ...row, share: share(row.amountCents) }))
      .sort((left, right) => right.amountCents - left.amountCents);
    let message: string | null = null;
    if (query.communityId) {
      const hasPms = pmsCommunityIds.has(query.communityId);
      const mapped = misOfficesForScope(scope, query.communityId).length > 0;
      const hasMis = misPart.totals.itemCount > 0;
      if (!hasPms && !mapped) message = '该小区无 PMS 收费数据，且不在旧系统镜像范围';
      else if (!hasPms && mapped && !hasMis) message = '该小区无 PMS 收费数据，旧系统镜像本期暂无实收';
    }
    return {
      range: { from, to, granularity },
      previousRange: prev,
      totals: combinedTotals,
      previous: combinedPrevious,
      growth: {
        netCents: growthRate(combinedTotals.netCents, combinedPrevious.netCents),
        receiptCount: growthRate(combinedTotals.receiptCount, combinedPrevious.receiptCount),
        houseCount: growthRate(combinedTotals.houseCount, combinedPrevious.houseCount),
      },
      trend: foldToBuckets([...dayMap.values()], from, to, granularity),
      byMethod: mergeByLabel(methodRows, misPart.byMethod, 'method'),
      byFee: [...feeMap.values()]
        .map((row) => ({ ...row, share: share(row.amountCents) }))
        .sort((left, right) => right.amountCents - left.amountCents),
      byCommunity,
      byCashier: mergeByLabel(cashierRows, misPart.byCashier, 'cashier'),
      message,
    };
  }

  /** MIS 明细查询：dimension/key 过滤 + 分页，返回 rows/count/amountCents。 */
  private async misDetailQuery(
    tenantId: number,
    query: FeeReportDetailQueryDto,
    mappings: Array<{ officeCode: string; communityId: number; officeName: string; communityName: string }>,
    from: string,
    to: string,
    limit: number,
    offset: number,
  ) {
    const rows: any[] = [];
    const empty = { rows, count: 0, amountCents: 0, totalCount: 0 };
    let offices = mappings.map((mapping) => mapping.officeCode);
    if (!offices.length) return empty;
    try {
    const params: unknown[] = [];
    const add = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };
    const where: string[] = [];
    const key = query.key?.trim();
    if (query.dimension === 'community' && key) {
      if (/^0\d$/.test(key)) {
        where.push(`b.office_code = ${add(key)}`);
      } else if (/^\d+$/.test(key)) {
        const matched = mappings.filter((mapping) => mapping.communityId === Number(key));
        if (!matched.length) return empty;
        offices = matched.map((mapping) => mapping.officeCode);
      }
    }
    where.push(
      `b.office_code IN (${offices.map((office) => add(office)).join(',')})`,
      `b.paid_date >= ${add(from)}::date`,
      `b.paid_date < (${add(to)}::date + INTERVAL '1 day')`,
      'b.refund_date IS NULL',
    );
    if (query.feeCode) where.push(`b.fee_code = ${add(query.feeCode)}`);
    if (query.paymentMethod) where.push(`${METHOD_LABEL_SQL} = ${add(normalizeMisLabel(query.paymentMethod))}`);
    if (query.amountKind === 'charged') where.push('b.amount_cents > 0');
    if (query.amountKind === 'refunded') where.push('b.amount_cents < 0');
    if (query.dimension === 'fee' && key) where.push(`b.fee_code = ${add(key)}`);
    if (query.dimension === 'method' && key) where.push(`${METHOD_LABEL_SQL} = ${add(normalizeMisLabel(key))}`);
    if (query.dimension === 'cashier' && key) where.push(`${CASHIER_LABEL_SQL} = ${add(normalizeMisLabel(key))}`);
    if (query.dimension === 'day' && key) where.push(`b.paid_date = ${add(key)}::date`);
    if (query.communityId) {
      const matched = mappings.filter((mapping) => mapping.communityId === query.communityId)
        .map((mapping) => mapping.officeCode);
      if (!matched.length) return empty;
      where.push(`b.office_code IN (${matched.map((office) => add(office)).join(',')})`);
    }
    const whereSql = where.join(' AND ');
    const [totalsRaw, raw] = await Promise.all([
      this.dataSource.query(
        `SELECT COUNT(*)::int AS "count", COALESCE(SUM(b.amount_cents),0)::bigint AS "amountCents"
           FROM mis_mirror_bill b WHERE ${whereSql}`,
        params,
      ),
      this.dataSource.query(
        `SELECT b.zj_id AS "id", to_char(b.paid_date,'YYYY-MM-DD') AS "day", b.office_code AS "officeCode",
                b.address, b.owner_name AS "ownerName", b.fee_code AS "feeCode",
                COALESCE(NULLIF(fi.fee_name,''),NULLIF(b.fee_name,''),b.fee_code) AS "feeName",
                b.amount_cents::bigint AS "amountCents",
                ${METHOD_LABEL_SQL} AS "method", ${CASHIER_LABEL_SQL} AS "cashier",
                COALESCE(NULLIF(b.receipt_warehouse_no,''),NULLIF(b.invoice_no,'')) AS "receiptNo"
           FROM mis_mirror_bill b
           LEFT JOIN mis_mirror_fee_item fi ON fi.fee_code = b.fee_code
          WHERE ${whereSql}
          ORDER BY b.paid_date DESC, b.zj_id DESC
          LIMIT ${limit} OFFSET ${offset}`,
        params,
      ),
    ]);
    const mappingByOffice = new Map(mappings.map((mapping) => [mapping.officeCode, mapping]));
    return {
      rows: raw.map((row: any) => {
        const mapping = mappingByOffice.get(String(row.officeCode));
        return {
          id: Number(row.id),
          source: 'mis' as const,
          occurredAt: `${String(row.day)}T00:00:00+08:00`,
          officeCode: String(row.officeCode),
          officeName: mapping?.officeName ?? `管理处${row.officeCode}`,
          communityId: mapping?.communityId ?? misOfficeCommunityId(String(row.officeCode)),
          communityName: mapping?.communityName ?? null,
          address: row.address ?? null,
          ownerName: row.ownerName ?? null,
          feeCode: row.feeCode ?? null,
          feeName: row.feeName ?? row.feeCode ?? null,
          amountCents: Number(row.amountCents || 0),
          method: row.method ?? null,
          cashier: row.cashier ?? null,
          receiptNo: row.receiptNo ?? null,
        };
      }),
      count: Number(totalsRaw[0]?.count || 0),
      amountCents: Number(totalsRaw[0]?.amountCents || 0),
      totalCount: Number(totalsRaw[0]?.count || 0),
    };
    } catch {
      return empty;
    }
  }

  /** PMS 明细查询：复用收费报表 paid_at 口径，返回与 MIS 一致的字段形状。 */
  private async pmsDetailQuery(
    tenantId: number,
    scope: number[] | null,
    query: FeeReportDetailQueryDto,
    from: string,
    to: string,
    limit: number,
    offset: number,
  ) {
    const params: unknown[] = [];
    const add = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };
    const where: string[] = [
      `f.tenant_id = ${add(tenantId)}`,
      `f.paid_at >= ${add(dayStart(from).toISOString())}::timestamptz`,
      `f.paid_at < ${add(nextDayStart(to).toISOString())}::timestamptz`,
      `f.status IN ('${FeeBillStatus.PAID}','${FeeBillStatus.REFUNDED}')`,
    ];
    if (scope) where.push(`f.community_id IN (${scope.map((id) => add(id)).join(',')})`);
    if (query.communityId) where.push(`f.community_id = ${add(query.communityId)}`);
    if (query.feeCode) where.push(`f.fee_code = ${add(query.feeCode)}`);
    if (query.paymentMethod) where.push(`COALESCE(NULLIF(TRIM(f.payment_method),''),'${MIS_UNRECORDED}') = ${add(normalizeMisLabel(query.paymentMethod))}`);
    const key = query.key?.trim();
    if (query.dimension === 'community' && key) {
      if (/^0\d$/.test(key)) {
        const mapping = misOfficesForScope(null).find((item) => item.officeCode === key);
        if (mapping) where.push(`f.community_id = ${add(mapping.communityId)}`);
      } else if (/^\d+$/.test(key)) {
        where.push(`f.community_id = ${add(Number(key))}`);
      }
    }
    if (query.amountKind === 'charged') where.push('f.amount_cents > 0');
    if (query.amountKind === 'refunded') where.push('f.amount_cents < 0');
    if (query.dimension === 'fee' && key) where.push(`f.fee_code = ${add(key)}`);
    if (query.dimension === 'method' && key) where.push(`COALESCE(NULLIF(TRIM(f.payment_method),''),'${MIS_UNRECORDED}') = ${add(normalizeMisLabel(key))}`);
    if (query.dimension === 'cashier' && key) where.push(`COALESCE(NULLIF(TRIM(f.cashier),''),'${MIS_UNRECORDED}') = ${add(normalizeMisLabel(key))}`);
    if (query.dimension === 'day' && key) {
      where.push(`(f.paid_at AT TIME ZONE '${FEE_TZ}')::date = ${add(key)}::date`);
    }
    const whereSql = where.join(' AND ');
    const [totalsRaw, raw] = await Promise.all([
      this.dataSource.query(
        `SELECT COUNT(*)::int AS "count", COALESCE(SUM(f.amount_cents),0)::bigint AS "amountCents"
           FROM fee_bills f WHERE ${whereSql}`,
        params,
      ),
      this.dataSource.query(
        `SELECT f.id, f.paid_at AS "paidAt", f.community_id AS "communityId", c.name AS "communityName",
                COALESCE(NULLIF(h.full_address,''), CONCAT(COALESCE(b.road_name,''),COALESCE(b.lane,''),COALESCE(b.building_no,''),COALESCE(h.room_no,''))) AS "address",
                f.owner_name AS "ownerName", f.fee_code AS "feeCode", f.fee_name AS "feeName",
                f.amount_cents::bigint AS "amountCents",
                COALESCE(NULLIF(TRIM(f.payment_method),''),'${MIS_UNRECORDED}') AS "method",
                COALESCE(NULLIF(TRIM(f.cashier),''),'${MIS_UNRECORDED}') AS "cashier",
                f.receipt_no AS "receiptNo"
           FROM fee_bills f
           LEFT JOIN communities c ON c.id = f.community_id
           LEFT JOIN houses h ON h.id = f.house_id
           LEFT JOIN buildings b ON b.id = h.building_id
          WHERE ${whereSql}
          ORDER BY f.paid_at DESC, f.id DESC
          LIMIT ${limit} OFFSET ${offset}`,
        params,
      ),
    ]);
    return {
      rows: raw.map((row: any) => ({
        id: Number(row.id),
        source: 'pms' as const,
        occurredAt: row.paidAt instanceof Date ? row.paidAt.toISOString() : String(row.paidAt),
        officeCode: null,
        officeName: null,
        communityId: row.communityId == null ? null : Number(row.communityId),
        communityName: row.communityName ?? null,
        address: row.address ?? null,
        ownerName: row.ownerName ?? null,
        feeCode: row.feeCode ?? null,
        feeName: row.feeName ?? null,
        amountCents: Number(row.amountCents || 0),
        method: row.method ?? null,
        cashier: row.cashier ?? null,
        receiptNo: row.receiptNo ?? null,
      })),
      count: Number(totalsRaw[0]?.count || 0),
      amountCents: Number(totalsRaw[0]?.amountCents || 0),
    };
  }

  /** 当前区间有 PMS 收款的小区集合（用于「同小区 PMS 优先」判定）。 */
  private async pmsCommunitiesWithData(
    tenantId: number,
    scope: number[] | null,
    query: FeeReportDetailQueryDto | FeeReportQueryDto,
    from: string,
    to: string,
  ): Promise<Set<number>> {
    if (scope && !scope.length) return new Set();
    const rows: any[] = await this.paidBillsQuery(tenantId, scope, query, from, to)
      .select('DISTINCT f.community_id', 'communityId')
      .getRawMany<any>();
    return new Set(rows.map((row) => Number(row.communityId)).filter((value) => Number.isFinite(value) && value > 0));
  }

  /**
   * POST 收费报表统一明细下钻：PMS + 旧 MIS 两源，按 dimension/key 过滤、按时间倒序分页。
   * 同 community 有 PMS 数据时默认不返回 MIS（避免重复）；source 显式指定时可单独看某一源。
   */
  async feeReportDetail(query: FeeReportDetailQueryDto, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const scope = await this.archiveFeeScope(tenantId, query, access);
    const { from, to } = this.reportRange(query);
    const limit = Math.min(Math.max(Number(query.limit) || 200, 1), 500);
    const offset = Math.max(Number(query.offset) || 0, 0);
    const source = query.source;
    const pmsCommunities = await this.pmsCommunitiesWithData(tenantId, scope, query, from, to);
    let mappings = misOfficesForScope(scope, query.communityId);
    if (source !== 'mis') mappings = mappings.filter((mapping) => !pmsCommunities.has(mapping.communityId));
    const wantPms = source !== 'mis' && (!scope || scope.length > 0);
    const wantMis = source !== 'pms';
    const fetchLimit = offset + limit;
    const [pmsPart, misPart] = await Promise.all([
      wantPms
        ? this.pmsDetailQuery(tenantId, scope, query, from, to, fetchLimit, 0)
        : Promise.resolve({ rows: [] as any[], count: 0, amountCents: 0 }),
      wantMis
        ? this.misDetailQuery(tenantId, query, mappings, from, to, fetchLimit, 0)
        : Promise.resolve({ rows: [] as any[], count: 0, amountCents: 0 }),
    ]);
    const merged = [...pmsPart.rows, ...misPart.rows]
      .sort((left, right) => Date.parse(right.occurredAt) - Date.parse(left.occurredAt)
        || String(right.source).localeCompare(String(left.source))
        || right.id - left.id);
    const rows = merged.slice(offset, offset + limit);
    let message: string | null = null;
    if (query.communityId) {
      const hasPms = pmsCommunities.has(query.communityId) || pmsPart.count > 0;
      const mapped = misOfficesForScope(scope, query.communityId).length > 0;
      if (!hasPms && !mapped) message = '该小区无 PMS 收费数据，且不在旧系统镜像范围';
      else if (!hasPms && mapped && misPart.count === 0) message = '该小区无 PMS 收费数据，旧系统镜像本期暂无实收';
    }
    return {
      range: { from, to },
      rows,
      totals: { count: pmsPart.count + misPart.count, amountCents: pmsPart.amountCents + misPart.amountCents },
      count: pmsPart.count + misPart.count,
      limit,
      offset,
      message,
    };
  }

  /** 导出用：本次区间 MIS 逐笔明细，最多 maxRows 行（超出截断并返回 truncated）。 */
  async feeReportMisDetail(
    query: FeeReportDetailQueryDto,
    user: AuthUser,
    access?: ResolvedAccess,
    maxRows = 50_000,
  ) {
    const tenantId = this.requireTenant(user);
    const scope = await this.archiveFeeScope(tenantId, query, access);
    const { from, to } = this.reportRange(query);
    const pmsCommunities = await this.pmsCommunitiesWithData(tenantId, scope, query, from, to);
    const mappings = misOfficesForScope(scope, query.communityId)
      .filter((mapping) => !pmsCommunities.has(mapping.communityId));
    const part = await this.misDetailQuery(tenantId, { ...query, source: 'mis' }, mappings, from, to, maxRows + 1, 0);
    return {
      rows: part.rows.slice(0, maxRows),
      count: part.count,
      truncated: part.count > maxRows,
      message: part.count > maxRows ? `旧系统明细共 ${part.count} 行，导出仅保留前 ${maxRows} 行` : null,
    };
  }

  private reportRange(query: FeeReportQueryDto) {
    const { from, to } = query;
    if (from > to) throw new BadRequestException('开始日期不能晚于截止日期');
    // 按天分桶，区间太长趋势图会糊成一片，也白查一堆数据
    if (daysBetween(from, to) > 1096) throw new BadRequestException('报表区间最长 3 年');
    return { from, to };
  }

  private emptyReport(
    from: string,
    to: string,
    prev: { from: string; to: string },
    granularity: TrendGranularity,
  ) {
    const zero = {
      netCents: 0,
      chargedCents: 0,
      refundedCents: 0,
      receiptCount: 0,
      houseCount: 0,
      itemCount: 0,
    };
    return {
      range: { from, to, granularity },
      previousRange: prev,
      totals: zero,
      previous: zero,
      growth: { netCents: null, receiptCount: null, houseCount: null },
      trend: foldToBuckets([], from, to, granularity),
      byMethod: [],
      byFee: [],
      byCommunity: [],
      byCashier: [],
    };
  }

  /**
   * 财务对账：按上海自然日 × 收款方式 的交叉表，每天一行，出纳拿它和现金、
   * 微信/支付宝账单逐日核。
   *
   * 和收费报表同一套取数口径（paidBillsQuery），所以两个页面的数字必然对得上；
   * 红冲单独成列，是为了解释「当天收了 5 笔、入账只有 4 笔的钱」是怎么回事。
   * 区间内没有收款的日子不补空行 —— 对账看的是有流水的那些天。
   */
  async feeReconciliation(query: FeeReportQueryDto, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const scope = await this.archiveFeeScope(tenantId, query, access);
    const { from, to } = this.reportRange(query);
    const empty = { range: { from, to }, methods: [], rows: [], totals: this.emptyReconTotals() };
    if (scope && !scope.length) return empty;

    const raw = await this.paidBillsQuery(tenantId, scope, query, from, to)
      .select(`to_char(f.paid_at AT TIME ZONE '${FEE_TZ}', 'YYYY-MM-DD')`, 'day')
      .addSelect('f.payment_method', 'method')
      .addSelect('COALESCE(SUM(f.amount_cents), 0)', 'amountCents')
      .addSelect(
        'COALESCE(SUM(CASE WHEN f.amount_cents > 0 THEN f.amount_cents ELSE 0 END), 0)',
        'chargedCents',
      )
      .addSelect(
        'COALESCE(-SUM(CASE WHEN f.amount_cents < 0 THEN f.amount_cents ELSE 0 END), 0)',
        'refundedCents',
      )
      .addSelect(PAID_TXN_EXPR, 'count')
      .groupBy('day')
      .addGroupBy('f.payment_method')
      .orderBy('day', 'ASC')
      .getRawMany<any>();

    // 列顺序按预置的收款方式排，不按当天谁先出现 —— 否则两天的表头会不一样
    const seen = new Set<string>(raw.map((r) => r.method ?? UNKNOWN_METHOD));
    const methods = [
      ...FEE_PAYMENT_METHOD_VALUES.filter((m) => seen.has(m)),
      ...[...seen].filter((m) => !FEE_PAYMENT_METHOD_VALUES.includes(m as any) && m !== UNKNOWN_METHOD).sort(),
      ...(seen.has(UNKNOWN_METHOD) ? [UNKNOWN_METHOD] : []),
    ];

    const byDay = new Map<string, ReturnType<FeesService['emptyReconRow']>>();
    const totals = this.emptyReconTotals();
    for (const r of raw) {
      const method = r.method ?? UNKNOWN_METHOD;
      const cell = {
        amountCents: Number(r.amountCents || 0),
        chargedCents: Number(r.chargedCents || 0),
        refundedCents: Number(r.refundedCents || 0),
        count: Number(r.count || 0),
      };
      const row = byDay.get(r.day) ?? this.emptyReconRow(r.day);
      row.byMethod[method] = cell;
      row.amountCents += cell.amountCents;
      row.chargedCents += cell.chargedCents;
      row.refundedCents += cell.refundedCents;
      row.count += cell.count;
      byDay.set(r.day, row);

      const sum = totals.byMethod[method] ?? { amountCents: 0, chargedCents: 0, refundedCents: 0, count: 0 };
      sum.amountCents += cell.amountCents;
      sum.chargedCents += cell.chargedCents;
      sum.refundedCents += cell.refundedCents;
      sum.count += cell.count;
      totals.byMethod[method] = sum;
      totals.amountCents += cell.amountCents;
      totals.chargedCents += cell.chargedCents;
      totals.refundedCents += cell.refundedCents;
      totals.count += cell.count;
    }

    return { range: { from, to }, methods, rows: [...byDay.values()], totals };
  }

  private emptyReconRow(day: string) {
    return {
      day,
      amountCents: 0,
      chargedCents: 0,
      refundedCents: 0,
      count: 0,
      byMethod: Object.create(null) as Record<
        string,
        { amountCents: number; chargedCents: number; refundedCents: number; count: number }
      >,
    };
  }

  private emptyReconTotals() {
    const { byMethod, amountCents, chargedCents, refundedCents, count } = this.emptyReconRow('');
    return { amountCents, chargedCents, refundedCents, count, byMethod };
  }

  /** 欠费按户汇总：一户一行，欠多少个月、欠多少钱、最早欠到哪个账期 */
  async listArrears(
    query: ArrearsQueryDto,
    user: AuthUser,
    access?: ResolvedAccess,
  ): Promise<PagedResult<any>> {
    const tenantId = this.requireTenant(user);
    const scope = scopeCommunityIds(access);
    if (scope && !scope.length) return this.emptyPage(query);
    const addr = query.q ? await resolveAddressForTenant(this.dataSource, tenantId, query.q) : null;

    const base = () => {
      const qb = this.billRepo
        .createQueryBuilder('f')
        .innerJoin(House, 'h', 'h.id = f.house_id AND h.tenant_id = f.tenant_id')
        .innerJoin(Building, 'b', 'b.id = h.building_id')
        .innerJoin(Community, 'c', 'c.id = b.community_id')
        .leftJoin(
          User,
          'u',
          'u.house_id = h.id AND u.tenant_id = h.tenant_id AND u.role = :ownerRole',
          { ownerRole: UserRole.OWNER },
        )
        .where('f.tenant_id = :tenantId', { tenantId })
        .andWhere('f.status = :unpaid', { unpaid: FeeBillStatus.UNPAID });
      if (scope) qb.andWhere('f.community_id IN (:...scopeIds)', { scopeIds: scope });
      if (query.communityId) qb.andWhere('f.community_id = :cid', { cid: query.communityId });
      if (query.feeCode) qb.andWhere('f.fee_code = :feeCode', { feeCode: query.feeCode });
      if (query.q) this.applyKeyword(qb, query.q, addr);
      return qb;
    };

    const countRow = await base()
      .select('COUNT(DISTINCT f.house_id)', 'total')
      .getRawOne<any>();
    const total = Number(countRow?.total || 0);
    const { page, pageSize } = this.paging(query);

    const qb = base()
      .select([
        'f.house_id AS "houseId"',
        'c.id AS "communityId"',
        'c.name AS "communityName"',
        'b.lane AS lane',
        'b.building_no AS "buildingNo"',
        'h.room_no AS "roomNo"',
        'h.property_type AS "propertyType"',
        'MAX(u.name) AS "ownerName"',
        'MAX(u.phone) AS "ownerPhone"',
        'COUNT(*) AS "billCount"',
        'SUM(f.amount_cents) AS "unpaidCents"',
        'MIN(f.period) AS "earliestPeriod"',
        'MAX(f.period) AS "latestPeriod"',
      ])
      .groupBy('f.house_id')
      .addGroupBy('c.id')
      .addGroupBy('c.name')
      .addGroupBy('b.lane')
      .addGroupBy('b.building_no')
      .addGroupBy('h.room_no')
      .addGroupBy('h.property_type')
      .orderBy('SUM(f.amount_cents)', 'DESC')
      .addOrderBy('f.house_id', 'ASC')
      .offset((page - 1) * pageSize)
      .limit(pageSize);

    const rows = await qb.getRawMany<any>();
    return {
      rows: rows.map((r) => ({
        houseId: Number(r.houseId),
        communityId: Number(r.communityId),
        communityName: r.communityName,
        lane: r.lane,
        buildingNo: r.buildingNo,
        roomNo: r.roomNo,
        propertyType: r.propertyType,
        ownerName: r.ownerName,
        ownerPhone: r.ownerPhone,
        billCount: Number(r.billCount),
        unpaidCents: Number(r.unpaidCents),
        earliestPeriod: r.earliestPeriod,
        latestPeriod: r.latestPeriod,
      })),
      total,
      page,
      pageSize,
    };
  }

  /** 一户的全部账单 + 当前收费标准（房产/欠费页点进去看明细） */
  async houseDetail(houseId: number, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const house = await this.houseRepo
      .createQueryBuilder('h')
      .innerJoin(Building, 'b', 'b.id = h.building_id')
      .innerJoin(Community, 'c', 'c.id = b.community_id')
      .leftJoin(
        User,
        'u',
        'u.house_id = h.id AND u.tenant_id = h.tenant_id AND u.role = :ownerRole',
        { ownerRole: UserRole.OWNER },
      )
      .where('h.id = :houseId AND h.tenant_id = :tenantId', { houseId, tenantId })
      .select([
        'h.id AS id',
        'h.room_no AS "roomNo"',
        'h.property_type AS "propertyType"',
        'h.area_sqm AS "areaSqm"',
        'h.full_address AS "fullAddress"',
        'b.lane AS lane',
        'b.building_no AS "buildingNo"',
        'c.id AS "communityId"',
        'c.name AS "communityName"',
        'u.id AS "ownerId"',
        'u.name AS "ownerName"',
        'u.phone AS "ownerPhone"',
      ])
      .getRawOne<any>();
    if (!house) throw new NotFoundException('房产不存在');
    this.assertCommunityInScope(Number(house.communityId), access);

    const [bills, standards] = await Promise.all([
      this.billRepo.find({
        where: { tenantId, houseId },
        order: { period: 'DESC', id: 'DESC' },
        take: 600,
      }),
      this.standardRepo.find({
        where: { tenantId, houseId },
        order: { status: 'ASC', effectiveFrom: 'DESC', id: 'DESC' },
      }),
    ]);

    const templateStandards = await this.feeTemplates.currentStandards(tenantId,houseId,todayInTz(new Date()));
    const unpaidCents = bills
      .filter((b) => b.status === FeeBillStatus.UNPAID)
      .reduce((sum, b) => sum + b.amountCents, 0);

    return {
      house: {
        id: Number(house.id),
        roomNo: house.roomNo,
        propertyType: house.propertyType,
        areaSqm: house.areaSqm,
        fullAddress: house.fullAddress,
        lane: house.lane,
        buildingNo: house.buildingNo,
        communityId: Number(house.communityId),
        communityName: house.communityName,
        owner: house.ownerId
          ? { id: Number(house.ownerId), name: house.ownerName, phone: house.ownerPhone }
          : null,
      },
      unpaidCents,
      bills,
      standards: templateStandards ?? standards,
      legacyStandards: templateStandards ? standards : [],
      rateQuote: templateStandards?.[0] ? `${templateStandards[0].assignmentId}:${templateStandards[0].templateId}:${templateStandards[0].templateVersion}` : null,
    };
  }

  /** 收费台的房间历史：一张收据一行，按实际收费时间倒序，固定 10 条分页。 */
  async cashierHistory(houseId: number, pageInput: number, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const place = await this.resolveHousePlace(tenantId, houseId);
    this.assertCommunityInScope(place.communityId, access);
    const page = Math.max(1, Number(pageInput) || 1);
    const pageSize = 10;
    const base = this.billRepo
      .createQueryBuilder('f')
      .where('f.tenant_id = :tenantId', { tenantId })
      .andWhere('f.house_id = :houseId', { houseId })
      .andWhere('f.receipt_no IS NOT NULL')
      .andWhere('f.paid_at IS NOT NULL');
    const count = await base.clone()
      .select('COUNT(DISTINCT f.receipt_no)', 'total')
      .getRawOne<{ total: string }>();
    const headers = await base.clone()
      .select('f.receipt_no', 'receiptNo')
      .addSelect('MAX(f.paid_at)', 'paidAt')
      .addSelect('MAX(f.payment_method)', 'paymentMethod')
      .addSelect('MAX(f.cashier)', 'cashier')
      .addSelect('MAX(f.remark)', 'remark')
      .addSelect('MAX(f.original_receipt_no)', 'originalReceiptNo')
      .addSelect('MAX(f.reversal_receipt_no)', 'reversalReceiptNo')
      .addSelect('SUM(f.amount_cents)', 'amountCents')
      .addSelect(`BOOL_OR(f.status = '${FeeBillStatus.REFUNDED}')`, 'refunded')
      .groupBy('f.receipt_no')
      .orderBy('MAX(f.paid_at)', 'DESC')
      .addOrderBy('f.receipt_no', 'DESC')
      .offset((page - 1) * pageSize)
      .limit(pageSize)
      .getRawMany<any>();
    const itemsByReceipt = await this.receiptItems(tenantId, headers.map((row) => ({ houseId, receiptNo: row.receiptNo })));
    return {
      rows: headers.map((row) => ({
        receiptNo: row.receiptNo,
        originalReceiptNo: row.originalReceiptNo ?? null,
        reversalReceiptNo: row.reversalReceiptNo ?? null,
        paidAt: row.paidAt,
        paymentMethod: row.paymentMethod,
        cashier: row.cashier,
        remark: row.remark,
        amountCents: Number(row.amountCents),
        status: row.refunded ? FeeBillStatus.REFUNDED : FeeBillStatus.PAID,
        items: itemsByReceipt.get(`${houseId}:${row.receiptNo}`) ?? [],
      })),
      total: Number(count?.total || 0),
      page,
      pageSize,
    };
  }

  /** 收款方式由已登记流水动态发现；新方式随订单持久化，无需修改枚举。 */
  async cashierPaymentMethods(user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const scope = scopeCommunityIds(access);
    if (scope && !scope.length) return [];
    const qb = this.billRepo.createQueryBuilder('f')
      .select('DISTINCT f.payment_method', 'method')
      .where('f.tenant_id = :tenantId', { tenantId })
      .andWhere('f.payment_method IS NOT NULL');
    if (scope) qb.andWhere('f.community_id IN (:...scopeIds)', { scopeIds: scope });
    const rows = await qb.getRawMany<{method: string}>();
    return [...new Set([...FEE_PAYMENT_METHOD_VALUES, ...rows.map((r) => r.method)])];
  }

  /**
   * 今日收费流水：一张收据一行，按收费时间倒序。
   *
   * 合计把红冲产生的负数收据一并算进去 —— 当天收完又红冲的那笔自动抵消为 0，
   * 收费员手上的现金和这个数才对得上。
   */
  async cashierToday(query: PageQueryDto & { summaryOnly?: boolean }, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const scope = scopeCommunityIds(access);
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    if (scope && !scope.length) return { rows: [], total: 0, page, pageSize, totalCents: 0 };

    const { from, to } = todayRange();
    const base = () => {
      const qb = this.billRepo
        .createQueryBuilder('f')
        .innerJoin(House, 'h', 'h.id = f.house_id AND h.tenant_id = f.tenant_id')
        .innerJoin(Building, 'b', 'b.id = h.building_id')
        .innerJoin(Community, 'c', 'c.id = b.community_id')
        .where('f.tenant_id = :tenantId', { tenantId })
        .andWhere('f.receipt_no IS NOT NULL')
        .andWhere('f.status IN (:...paidStatuses)', { paidStatuses: [FeeBillStatus.PAID, FeeBillStatus.REFUNDED] });
      if (query.backfill) {
        qb.andWhere('f.created_at >= :from AND f.created_at < :to', { from, to })
          .andWhere("f.legacy_payload @> :backfill", { backfill: JSON.stringify({ cashierBackfill: true }) });
      } else {
        qb.andWhere('f.paid_at >= :from AND f.paid_at < :to', { from, to });
      }
      if (scope) qb.andWhere('f.community_id IN (:...scopeIds)', { scopeIds: scope });
      return qb;
    };

    const summary = await base()
      .select('COUNT(DISTINCT (f.house_id, f.receipt_no))', 'total')
      .addSelect('COALESCE(SUM(f.amount_cents), 0)', 'totalCents')
      .getRawOne<any>();
    if (query.summaryOnly) return { rows: [], total: Number(summary?.total || 0), totalCents: Number(summary?.totalCents || 0), page, pageSize };
    const headers = await base()
      .select('f.receipt_no', 'receiptNo')
      .addSelect('f.house_id', 'houseId')
      .addSelect('c.name', 'communityName')
      .addSelect('b.lane', 'lane')
      .addSelect('b.building_no', 'buildingNo')
      .addSelect('h.room_no', 'roomNo')
      .addSelect('MAX(f.paid_at)', 'paidAt')
      .addSelect('MAX(f.payment_method)', 'paymentMethod')
      .addSelect('MAX(f.cashier)', 'cashier')
      .addSelect('MAX(f.owner_name)', 'ownerName')
      .addSelect('MAX(f.remark)', 'remark')
      .addSelect('MAX(f.original_receipt_no)', 'originalReceiptNo')
      .addSelect('MAX(f.reversal_receipt_no)', 'reversalReceiptNo')
      .addSelect('SUM(f.amount_cents)', 'amountCents')
      .addSelect(`BOOL_OR(f.status = '${FeeBillStatus.REFUNDED}')`, 'refunded')
      .groupBy('f.receipt_no')
      .addGroupBy('f.house_id')
      .addGroupBy('c.name')
      .addGroupBy('b.lane')
      .addGroupBy('b.building_no')
      .addGroupBy('h.room_no')
      .orderBy('MAX(f.paid_at)', 'DESC')
      .addOrderBy('f.receipt_no', 'DESC')
      .addOrderBy('f.house_id', 'ASC')
      .offset((page - 1) * pageSize)
      .limit(pageSize)
      .getRawMany<any>();

    const itemsByReceipt = await this.receiptItems(tenantId, headers.map((row) => ({ houseId: Number(row.houseId), receiptNo: row.receiptNo })));
    return {
      rows: headers.map((row) => ({
        receiptNo: row.receiptNo,
        originalReceiptNo: row.originalReceiptNo ?? null,
        reversalReceiptNo: row.reversalReceiptNo ?? null,
        houseId: Number(row.houseId),
        communityName: row.communityName,
        lane: row.lane,
        buildingNo: row.buildingNo,
        roomNo: row.roomNo,
        ownerName: row.ownerName,
        paidAt: row.paidAt,
        paymentMethod: row.paymentMethod,
        cashier: row.cashier,
        remark: row.remark,
        amountCents: Number(row.amountCents),
        status: row.refunded ? FeeBillStatus.REFUNDED : FeeBillStatus.PAID,
        items: itemsByReceipt.get(`${Number(row.houseId)}:${row.receiptNo}`) ?? [],
      })),
      total: Number(summary?.total || 0),
      page,
      pageSize,
      totalCents: Number(summary?.totalCents || 0),
    };
  }

  /** 按收据号取整张收据，补打小票和红冲确认都用它。 */
  async cashierReceipt(receiptNo: string, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const bills = await this.loadReceipt(tenantId, receiptNo, access);
    const head = bills[0];
    const place = await this.houseRepo
      .createQueryBuilder('h')
      .innerJoin(Building, 'b', 'b.id = h.building_id')
      .innerJoin(Community, 'c', 'c.id = b.community_id')
      .where('h.id = :houseId AND h.tenant_id = :tenantId', { houseId: head.houseId, tenantId })
      .select([
        'c.name AS "communityName"',
        'b.lane AS lane',
        'b.building_no AS "buildingNo"',
        'h.room_no AS "roomNo"',
        'h.full_address AS "fullAddress"',
      ])
      .getRawOne<any>();
    const owner = head.ownerId
      ? await this.userRepo.findOne({ where: { id: head.ownerId, tenantId } })
      : null;
    return {
      receiptNo,
      originalReceiptNo: head.originalReceiptNo,
      reversalReceiptNo: head.reversalReceiptNo,
      houseId: head.houseId,
      communityName: place?.communityName ?? null,
      lane: place?.lane ?? null,
      buildingNo: place?.buildingNo ?? null,
      roomNo: place?.roomNo ?? null,
      fullAddress: place?.fullAddress ?? null,
      ownerName: head.ownerName ?? owner?.name ?? null,
      ownerPhone: owner?.phone ?? null,
      paidAt: head.paidAt,
      paymentMethod: head.paymentMethod,
      cashier: head.cashier,
      remark: head.remark,
      status: bills.some((bill) => bill.status === FeeBillStatus.REFUNDED)
        ? FeeBillStatus.REFUNDED
        : head.status,
      amountCents: bills.reduce((sum, bill) => sum + bill.amountCents, 0),
      items: bills.map((bill) => this.mapReceiptItem(bill)),
    };
  }

  /**
   * 整张收据红冲：原收据全部明细置红冲并留痕，另开一张金额取负的红冲收据。
   *
   * 不删除原收据 —— 已经打给住户的小票号必须查得到，而且两张单据相加为 0
   * 才能让当天流水、月报和对账同时对得上。
   */
  async refundReceipt(
    receiptNo: string,
    dto: RefundReceiptDto,
    user: AuthUser,
    access?: ResolvedAccess,
  ) {
    const tenantId = this.requireTenant(user);
    const original = await this.loadReceipt(tenantId, receiptNo, access);
    const place = await this.resolveHousePlace(tenantId, original[0].houseId);
    const cashier = await this.operatorName(user.id);
    const now = new Date();
    const period = todayInTz(now).slice(0, 7).replace('-', '');
    const remark = reversalRemark(receiptNo, dto.reason);

    return this.dataSource.transaction(async (manager) => {
      // 在事务内锁定原单并重新校验，两个并发红冲只能成功一次。
      const bills = await manager.find(FeeBill, {
        where: { tenantId, receiptNo }, order: { id: 'ASC' }, lock: { mode: 'pessimistic_write' },
      });
      if (bills.some((bill) => bill.houseId !== original[0].houseId)) {
        throw new BadRequestException('该历史收据号对应多套房屋，无法唯一定位收据，请核对房屋及原收据；暂不能退款或补打');
      }
      bills.forEach((bill) => this.assertCommunityInScope(bill.communityId, access));
      assertReceiptRefundable(bills);
      await manager.query('SELECT pg_advisory_xact_lock($1,$2)', [tenantId, place.communityId]);
      const reversalNo = await this.nextCashierVoucherNo(manager, tenantId, place.communityId, place.communityName, now);
      const reversals = bills.map((bill) => manager.create(FeeBill, {
        tenantId,
        communityId: bill.communityId,
        houseId: bill.houseId,
        ownerId: bill.ownerId,
        ownerName: bill.ownerName,
        feeCode: bill.feeCode,
        feeName: bill.feeName,
        period,
        // 单价和数量保持正数，负号只由金额表达 —— 和旧库红冲明细同一口径。
        quantity: bill.quantity,
        unit: bill.unit,
        unitPriceCents: bill.unitPriceCents,
        amountCents: -bill.amountCents,
        serviceFrom: bill.serviceFrom,
        serviceTo: bill.serviceTo,
        vehiclePlate: bill.vehiclePlate,
        legacyPayload: null,
        status: FeeBillStatus.REFUNDED,
        paidAt: now,
        paymentMethod: bill.paymentMethod,
        receiptNo: reversalNo,
        originalReceiptNo: receiptNo,
        reversalReceiptNo: null,
        invoiceNo: null,
        cashier,
        refundedAt: now,
        remark,
        source: FeeBillSource.MANUAL,
        standardId: null,
        legacyRef: null,
        createdBy: user.id,
        updatedBy: user.id,
      }));
      await manager.save(FeeBill, reversals);

      bills.forEach((bill) => {
        bill.status = FeeBillStatus.REFUNDED;
        bill.refundedAt = now;
        bill.reversalReceiptNo = reversalNo;
        bill.remark = markRefundedRemark(bill.remark);
        bill.updatedBy = user.id;
      });
      await manager.save(FeeBill, bills);

      return {
        ok: true,
        receiptNo: reversalNo,
        originalReceiptNo: receiptNo,
        amountCents: reversals.reduce((sum, bill) => sum + bill.amountCents, 0),
        itemCount: reversals.length,
      };
    });
  }

  /** 公寓收费工作台：同步住户资料和记账必须同成同败。 */
  private async saveCashierContact(
    manager: EntityManager,
    dto: UpdateCashierContactDto & { houseId: number },
    user: AuthUser,
    tenantId: number,
    replaceContact = false,
  ) {
    // 同一房间的补录和收费串行，避免重复建立住户。
    await manager.findOne(House, { where: { id: dto.houseId, tenantId }, lock: { mode: 'pessimistic_write' } });
    const contact = normalizeCashierContact(dto.ownerName, dto.ownerPhone);
    let owner: User | null = null;
    if (dto.ownerId) {
      owner = await manager.findOne(User, {
        where: { id: dto.ownerId, tenantId, role: UserRole.OWNER, houseId: dto.houseId },
      });
      if (!owner) throw new BadRequestException('所选住户已不属于这个房间，请刷新后重试');
    } else {
      owner = await manager.findOne(User, {
        where: { tenantId, role: UserRole.OWNER, houseId: dto.houseId, status: UserStatus.ACTIVE },
        order: { id: 'ASC' },
      });
    }

    if (contact.phone && contact.phone !== owner?.phone) {
      const duplicate = await manager.findOne(User, {
        where: { tenantId, role: UserRole.OWNER, phone: contact.phone },
      });
      if (duplicate && duplicate.id !== owner?.id) {
        throw new BadRequestException('该手机号已登记在另一位业主名下，未保存');
      }
    }

    if (owner) {
      const mergedContact = replaceContact ? {
        name: dto.ownerName === undefined ? owner.name : contact.name,
        phone: dto.ownerPhone === undefined ? owner.phone : contact.phone,
      } : mergeCashierContact(owner, contact);
      owner.name = mergedContact.name;
      owner.phone = mergedContact.phone;
      owner.updatedBy = user.id;
      await manager.save(User, owner);
    } else if (contact.name || contact.phone) {
      owner = await manager.save(User, manager.create(User, {
        tenantId,
        wxOpenid: null,
        wxUnionid: null,
        wxMpOpenid: null,
        name: contact.name,
        phone: contact.phone,
        wxNickname: null,
        passwordHash: null,
        loginAccount: null,
        role: UserRole.OWNER,
        houseId: dto.houseId,
        status: UserStatus.ACTIVE,
        source: OwnerSource.MANUAL,
        contactNote: null,
        legacyRef: null,
        createdBy: user.id,
        updatedBy: user.id,
      }));
    }

    return owner;
  }

  async updateCashierContact(houseId: number, dto: UpdateCashierContactDto, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const place = await this.resolveHousePlace(tenantId, houseId);
    this.assertCommunityInScope(place.communityId, access);
    return this.dataSource.transaction(async (manager) => {
      const owner = await this.saveCashierContact(manager, { ...dto, houseId }, user, tenantId, true);
      return { owner: owner ? { id: owner.id, name: owner.name, phone: owner.phone } : null };
    });
  }

  async createCashierCharge(
    dto: CreateCashierChargeDto,
    user: AuthUser,
    access?: ResolvedAccess,
  ) {
    const tenantId = this.requireTenant(user);
    const place = await this.resolveHousePlace(tenantId, dto.houseId);
    this.assertCommunityInScope(place.communityId, access);
    const items = normalizeCashierItems(dto.items);
    items.forEach((item) => this.assertFeeCode(item.feeCode));
    const contact = normalizeCashierContact(dto.ownerName, dto.ownerPhone);
    const now = new Date();
    const paidAt = dto.paidAt ? new Date(dto.paidAt) : now;
    if (!Number.isFinite(paidAt.getTime())) throw new BadRequestException('收费时间不正确');
    if (paidAt.getTime() > now.getTime() + 60_000) throw new BadRequestException('补录收费时间不能选择未来时间');
    const isBackfill = !!dto.paidAt;
    const cashier = await this.operatorName(user.id);
    const period = todayInTz(paidAt).slice(0, 7).replace('-', '');

    return this.dataSource.transaction(async (manager) => {
      const owner = await this.saveCashierContact(manager, dto, user, tenantId);
      await recordOwnerPhoneUsage(manager, tenantId, contact.phone);
      // 与模板调价、套用使用同一把锁，报价校验到保存期间不穿插改价。
      await manager.query('SELECT pg_advisory_xact_lock($1,$2)',[tenantId,place.communityId]);
      const receiptNo = await this.nextCashierVoucherNo(manager, tenantId, place.communityId, place.communityName, paidAt);
      const templateSnapshot = await this.feeTemplates.resolve(tenantId,dto.houseId,dto.paidAt ?? todayInTz(paidAt),manager);
      const actualQuote = templateSnapshot ? `${templateSnapshot.assignment_id}:${templateSnapshot.template_id}:${templateSnapshot.version}` : null;
      if(dto.rateQuote !== undefined && dto.rateQuote !== actualQuote) throw new ConflictException('收费模板或住户调整已变化，请重新选择房间核对单价后提交；本次没有收费');

      const rows = items.map((item) => manager.create(FeeBill, {
        tenantId,
        communityId: place.communityId,
        houseId: dto.houseId,
        ownerId: owner?.id ?? null,
        ownerName: contact.name ?? owner?.name ?? null,
        feeCode: item.feeCode,
        feeName: feeItemName(item.feeCode),
        period,
        quantity: item.quantity,
        unit: item.unit,
        unitPriceCents: item.unitPriceCents,
        amountCents: item.amountCents,
        serviceFrom: item.serviceFrom,
        serviceTo: item.serviceTo,
        vehiclePlate: item.vehiclePlate,
        legacyPayload: { ...(templateSnapshot ? { feeTemplate: { templateId:templateSnapshot.template_id,version:templateSnapshot.version,assignmentId:templateSnapshot.assignment_id,effectiveFrom:templateSnapshot.effective_from,items:templateSnapshot.items } } : {}), ...(isBackfill ? { cashierBackfill: true } : {}) },
        status: FeeBillStatus.PAID,
        paidAt,
        paymentMethod: dto.paymentMethod,
        receiptNo,
        invoiceNo: null,
        cashier,
        refundedAt: null,
        remark: [dto.remark?.trim(), item.remark].filter(Boolean).join('；') || null,
        source: FeeBillSource.MANUAL,
        standardId: null,
        legacyRef: null,
        createdBy: user.id,
        updatedBy: user.id,
      }));
      await manager.save(FeeBill, rows);
      return {
        ok: true,
        receiptNo,
        paidAt,
        ownerId: owner?.id ?? null,
        amountCents: rows.reduce((sum, item) => sum + item.amountCents, 0),
        itemCount: rows.length,
      };
    });
  }

  async createBill(dto: CreateBillDto, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const place = await this.resolveHousePlace(tenantId, dto.houseId);
    this.assertCommunityInScope(place.communityId, access);
    this.assertFeeCode(dto.feeCode);

    const dup = await this.billRepo.findOne({
      where: {
        tenantId,
        houseId: dto.houseId,
        feeCode: dto.feeCode,
        period: dto.period,
      },
    });
    if (dup) {
      throw new BadRequestException(
        `该房号 ${dto.period.slice(0, 4)}-${dto.period.slice(4)} 的${feeItemName(dto.feeCode)}账单已存在`,
      );
    }

    const bill = this.billRepo.create({
      tenantId,
      communityId: place.communityId,
      houseId: dto.houseId,
      ownerId: place.ownerId,
      ownerName: place.ownerName,
      feeCode: dto.feeCode,
      feeName: dto.feeName || feeItemName(dto.feeCode),
      period: dto.period,
      amountCents: dto.amountCents,
      status: FeeBillStatus.UNPAID,
      source: FeeBillSource.MANUAL,
      remark: dto.remark ?? null,
      createdBy: user.id,
      updatedBy: user.id,
    });
    return this.billRepo.save(bill);
  }

  async updateBill(id: number, dto: UpdateBillDto, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const bill = await this.billRepo.findOne({ where: { id, tenantId } });
    if (!bill) throw new NotFoundException('账单不存在');
    this.assertCommunityInScope(bill.communityId, access);
    // 已收款的账单改金额会让「已收多少」对不上账，必须先撤销收款
    if (bill.status === FeeBillStatus.REFUNDED) throw new BadRequestException('红冲记录必须保留，不能修改');
    if (bill.status === FeeBillStatus.PAID && (dto.amountCents !== undefined || dto.period)) {
      throw new BadRequestException('已收款的账单不能改金额或账期，请先撤销收款');
    }
    if (dto.feeCode) {
      this.assertFeeCode(dto.feeCode);
      bill.feeCode = dto.feeCode;
      bill.feeName = feeItemName(dto.feeCode);
    }
    if (dto.period) bill.period = dto.period;
    if (dto.amountCents !== undefined) bill.amountCents = dto.amountCents;
    if (dto.remark !== undefined) bill.remark = dto.remark || null;
    bill.updatedBy = user.id;
    return this.billRepo.save(bill);
  }

  async deleteBill(id: number, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const bill = await this.billRepo.findOne({ where: { id, tenantId } });
    if (!bill) throw new NotFoundException('账单不存在');
    this.assertCommunityInScope(bill.communityId, access);
    if (bill.status === FeeBillStatus.REFUNDED) throw new BadRequestException('红冲记录必须保留，不能删除');
    if (bill.status === FeeBillStatus.PAID) {
      throw new BadRequestException('已收款的账单不能删除，如需处理请先撤销收款或作废');
    }
    await this.billRepo.remove(bill);
    return { ok: true };
  }

  /** 批量登记收款：一次收几个月共用一个收据号 */
  async payBills(dto: PayBillsDto, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const bills = await this.billRepo.find({ where: { id: In(dto.ids), tenantId } });
    if (!bills.length) throw new NotFoundException('账单不存在');
    bills.forEach((b) => this.assertCommunityInScope(b.communityId, access));

    if (bills.some((b) => b.status === FeeBillStatus.REFUNDED)) throw new BadRequestException('红冲记录必须保留，请重新登记收费');
    const alreadyPaid = bills.filter((b) => b.status === FeeBillStatus.PAID);
    const cancelled = bills.filter((b) => b.status === FeeBillStatus.CANCELLED);
    const target = bills.filter(
      (b) => b.status === FeeBillStatus.UNPAID,
    );
    if (!target.length) {
      throw new BadRequestException(
        cancelled.length
          ? '选中的账单已作废，请先恢复再收款'
          : '选中的账单都已收过款了',
      );
    }

    const cashier = await this.operatorName(user.id);
    const receiptNo = dto.receiptNo?.trim() || (await this.nextReceiptNo(tenantId));
    const paidAt = dto.paidAt ? new Date(`${dto.paidAt}T00:00:00+08:00`) : new Date();

    for (const bill of target) {
      bill.status = FeeBillStatus.PAID;
      bill.paidAt = paidAt;
      bill.paymentMethod = dto.paymentMethod;
      bill.receiptNo = receiptNo;
      bill.invoiceNo = dto.invoiceNo?.trim() || bill.invoiceNo;
      bill.cashier = cashier;
      bill.refundedAt = null;
      if (dto.remark) bill.remark = dto.remark;
      bill.updatedBy = user.id;
    }
    await this.billRepo.save(target);

    return {
      ok: true,
      paidCount: target.length,
      skippedPaid: alreadyPaid.length,
      skippedCancelled: cancelled.length,
      receiptNo,
      amountCents: target.reduce((sum, b) => sum + b.amountCents, 0),
    };
  }

  /** 撤销收款：收错了、退款了都走这里，账单回到未缴 */
  async unpayBills(dto: CancelBillsDto, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const bills = await this.billRepo.find({ where: { id: In(dto.ids), tenantId } });
    if (!bills.length) throw new NotFoundException('账单不存在');
    bills.forEach((b) => this.assertCommunityInScope(b.communityId, access));
    const target = bills.filter((b) => b.status === FeeBillStatus.PAID);
    if (!target.length) throw new BadRequestException('选中的账单没有已收款的');

    for (const bill of target) {
      bill.status = FeeBillStatus.UNPAID;
      bill.paidAt = null;
      bill.paymentMethod = null;
      bill.receiptNo = null;
      bill.cashier = null;
      if (dto.reason) bill.remark = `${bill.remark ? bill.remark + '；' : ''}撤销收款：${dto.reason}`;
      bill.updatedBy = user.id;
    }
    await this.billRepo.save(target);
    return { ok: true, count: target.length };
  }

  /** 作废（免收 / 误生成）：不计入应收，可恢复 */
  async cancelBills(dto: CancelBillsDto, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const bills = await this.billRepo.find({ where: { id: In(dto.ids), tenantId } });
    if (!bills.length) throw new NotFoundException('账单不存在');
    bills.forEach((b) => this.assertCommunityInScope(b.communityId, access));
    if (bills.some((b) => b.status === FeeBillStatus.REFUNDED)) throw new BadRequestException('红冲记录必须保留，不能作废');
    const target = bills.filter((b) => b.status !== FeeBillStatus.CANCELLED);
    const paid = target.filter((b) => b.status === FeeBillStatus.PAID);
    if (paid.length) {
      throw new BadRequestException(
        `选中的账单里有 ${paid.length} 条已收款，作废会让账对不上，请先撤销收款`,
      );
    }
    if (!target.length) throw new BadRequestException('选中的账单都已作废');

    for (const bill of target) {
      bill.status = FeeBillStatus.CANCELLED;
      if (dto.reason) bill.remark = `${bill.remark ? bill.remark + '；' : ''}作废：${dto.reason}`;
      bill.updatedBy = user.id;
    }
    await this.billRepo.save(target);
    return { ok: true, count: target.length };
  }

  /** 恢复作废的账单 */
  async restoreBills(dto: CancelBillsDto, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const bills = await this.billRepo.find({ where: { id: In(dto.ids), tenantId } });
    if (!bills.length) throw new NotFoundException('账单不存在');
    bills.forEach((b) => this.assertCommunityInScope(b.communityId, access));
    const target = bills.filter((b) => b.status === FeeBillStatus.CANCELLED);
    if (!target.length) throw new BadRequestException('选中的账单没有已作废的');
    for (const bill of target) {
      bill.status = FeeBillStatus.UNPAID;
      bill.updatedBy = user.id;
    }
    await this.billRepo.save(target);
    return { ok: true, count: target.length };
  }

  /**
   * 按当前收费标准批量生成某个账期的账单。
   * 已存在的（同户+同项目+同账期）跳过，不覆盖 —— 重复点不会把已收的账单刷掉。
   */
  async generateBills(dto: GenerateBillsDto, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    this.assertCommunityInScope(dto.communityId, access);
    if (dto.feeCode) this.assertFeeCode(dto.feeCode);

    // 账期首日：生效日期晚于账期的标准这次不参与
    const periodStart = `${dto.period.slice(0, 4)}-${dto.period.slice(4)}-01`;

    let standards = await this.standardRepo
      .createQueryBuilder('s')
      .where('s.tenant_id = :tenantId', { tenantId })
      .andWhere('s.community_id = :cid', { cid: dto.communityId })
      .andWhere('s.status = :active', { active: FeeStandardStatus.ACTIVE })
      .andWhere('s.amount_cents > 0')
      .andWhere('s.effective_from <= :periodStart', { periodStart })
      .andWhere('(s.effective_to IS NULL OR s.effective_to >= :periodStart)', { periodStart })
      .andWhere(dto.feeCode ? 's.fee_code = :feeCode' : '1=1', { feeCode: dto.feeCode })
      .orderBy('s.id', 'ASC')
      .limit(GENERATE_LIMIT + 1)
      .getMany();

    if(standards.length>GENERATE_LIMIT) throw new BadRequestException(`原收费标准超过 ${GENERATE_LIMIT} 条，请按费用项目分批生成，避免截断后遗漏`);
    const templateGeneration = await this.feeTemplates.generationStandards(tenantId,dto.communityId,periodStart,dto.feeCode);
    standards = [...standards.filter(std => !templateGeneration.coveredHouseIds.has(std.houseId)),...templateGeneration.standards];

    if (standards.length > GENERATE_LIMIT) {
      throw new BadRequestException(
        `该小区生效中的收费标准超过 ${GENERATE_LIMIT} 条，请按费用项目分批生成`,
      );
    }
    if (!standards.length) {
      return { created: 0, skipped: 0, amountCents: 0, message: '该小区没有生效中的收费标准' };
    }

    const existing = await this.billRepo
      .createQueryBuilder('f')
      .select(['f.house_id AS "houseId"', 'f.fee_code AS "feeCode"'])
      .where('f.tenant_id = :tenantId', { tenantId })
      .andWhere('f.community_id = :cid', { cid: dto.communityId })
      .andWhere('f.period = :period', { period: dto.period })
      .getRawMany<any>();
    const seen = new Set(existing.map((r) => `${r.houseId}|${r.feeCode}`));

    const owners = await this.userRepo
      .createQueryBuilder('u')
      .select(['u.id AS id', 'u.name AS name', 'u.house_id AS "houseId"'])
      .where('u.tenant_id = :tenantId', { tenantId })
      .andWhere('u.role = :ownerRole', { ownerRole: UserRole.OWNER })
      .andWhere('u.house_id IS NOT NULL')
      .getRawMany<any>();
    const ownerByHouse = new Map<number, { id: number; name: string | null }>();
    owners.forEach((o) => ownerByHouse.set(Number(o.houseId), { id: Number(o.id), name: o.name }));

    const toCreate: FeeBill[] = [];
    let skipped = 0;
    for (const std of standards) {
      const key = `${std.houseId}|${std.feeCode}`;
      if (seen.has(key)) {
        skipped += 1;
        continue;
      }
      seen.add(key);
      const owner = ownerByHouse.get(std.houseId) ?? null;
      toCreate.push(
        this.billRepo.create({
          tenantId,
          communityId: std.communityId,
          houseId: std.houseId,
          ownerId: owner?.id ?? null,
          ownerName: owner?.name ?? null,
          feeCode: std.feeCode,
          feeName: std.feeName,
          period: dto.period,
          amountCents: std.amountCents,
          status: FeeBillStatus.UNPAID,
          source: FeeBillSource.GENERATED,
          standardId: std.id,
          legacyPayload: (std as FeeStandard & {templateSnapshot?:Record<string,unknown>}).templateSnapshot ? {feeTemplate:(std as FeeStandard & {templateSnapshot?:Record<string,unknown>}).templateSnapshot} : null,
          createdBy: user.id,
          updatedBy: user.id,
        }),
      );
    }

    if (toCreate.length) {
      await this.billRepo.save(toCreate, { chunk: 500 });
    }
    return {
      created: toCreate.length,
      skipped,
      amountCents: toCreate.reduce((sum, b) => sum + b.amountCents, 0),
    };
  }

  // ==================== 收费标准 ====================

  async listStandards(
    query: ListStandardsQueryDto,
    user: AuthUser,
    access?: ResolvedAccess,
  ): Promise<PagedResult<any>> {
    const tenantId = this.requireTenant(user);
    const scope = scopeCommunityIds(access);
    if (scope && !scope.length) return this.emptyPage(query);

    const qb = this.standardRepo
      .createQueryBuilder('s')
      .innerJoin(House, 'h', 'h.id = s.house_id AND h.tenant_id = s.tenant_id')
      .innerJoin(Building, 'b', 'b.id = h.building_id')
      .innerJoin(Community, 'c', 'c.id = b.community_id')
      .leftJoin(
        User,
        'u',
        'u.house_id = h.id AND u.tenant_id = h.tenant_id AND u.role = :ownerRole',
        { ownerRole: UserRole.OWNER },
      )
      .where('s.tenant_id = :tenantId', { tenantId });

    if (scope) qb.andWhere('s.community_id IN (:...scopeIds)', { scopeIds: scope });
    if (query.communityId) qb.andWhere('s.community_id = :cid', { cid: query.communityId });
    if (query.houseId) qb.andWhere('s.house_id = :hid', { hid: query.houseId });
    if (query.feeCode) qb.andWhere('s.fee_code = :feeCode', { feeCode: query.feeCode });
    // 默认只看当前生效的：历史标准是留痕用的，混在一起看不出现在到底收多少
    qb.andWhere('s.status = :status', { status: query.status || FeeStandardStatus.ACTIVE });
    if (query.q) this.applyKeyword(qb, query.q, await resolveAddressForTenant(this.dataSource, tenantId, query.q));

    const total = await qb.getCount();
    const { page, pageSize } = this.paging(query);

    qb.select([
      's.id AS id',
      's.house_id AS "houseId"',
      's.community_id AS "communityId"',
      's.fee_code AS "feeCode"',
      's.fee_name AS "feeName"',
      's.amount_cents AS "amountCents"',
      's.standard_cents AS "standardCents"',
      // 用 to_char 而不是直接取列：date 列走 getRawMany 会被 pg 驱动转成 JS Date，
      // 序列化成 UTC 之后 2019-01-01 会显示成 2018-12-31（差一天）。
      `to_char(s.effective_from, 'YYYY-MM-DD') AS "effectiveFrom"`,
      `to_char(s.effective_to, 'YYYY-MM-DD') AS "effectiveTo"`,
      's.status AS status',
      's.doc_no AS "docNo"',
      's.remark AS remark',
      'c.name AS "communityName"',
      'b.lane AS lane',
      'b.building_no AS "buildingNo"',
      'h.room_no AS "roomNo"',
      'h.property_type AS "propertyType"',
      'h.area_sqm AS "areaSqm"',
      'u.name AS "ownerName"',
      'u.phone AS "ownerPhone"',
    ]).orderBy('c.id', 'ASC');
    addNaturalOrderBy(qb, 'b.lane');
    addNaturalOrderBy(qb, 'b.building_no');
    addNaturalOrderBy(qb, 'h.room_no');
    qb.addOrderBy('s.fee_code', 'ASC')
      .offset((page - 1) * pageSize)
      .limit(pageSize);

    const rows = await qb.getRawMany<any>();
    return {
      rows: rows.map((r) => ({
        id: Number(r.id),
        houseId: Number(r.houseId),
        communityId: Number(r.communityId),
        communityName: r.communityName,
        lane: r.lane,
        buildingNo: r.buildingNo,
        roomNo: r.roomNo,
        propertyType: r.propertyType,
        areaSqm: r.areaSqm,
        ownerName: r.ownerName,
        ownerPhone: r.ownerPhone,
        feeCode: r.feeCode,
        feeName: r.feeName,
        amountCents: Number(r.amountCents),
        standardCents: r.standardCents == null ? null : Number(r.standardCents),
        effectiveFrom: r.effectiveFrom,
        effectiveTo: r.effectiveTo,
        status: r.status,
        docNo: r.docNo,
        remark: r.remark,
      })),
      total,
      page,
      pageSize,
    };
  }

  async createStandard(dto: CreateStandardDto, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const place = await this.resolveHousePlace(tenantId, dto.houseId);
    this.assertCommunityInScope(place.communityId, access);
    this.assertFeeCode(dto.feeCode);

    return this.dataSource.transaction(async (manager) => {
      // 同一户同一项目只能有一条 active：新标准生效时把旧的转历史并封上失效日期
      const previous = await manager.find(FeeStandard, {
        where: {
          tenantId,
          houseId: dto.houseId,
          feeCode: dto.feeCode,
          status: FeeStandardStatus.ACTIVE,
        },
      });
      for (const old of previous) {
        old.status = FeeStandardStatus.HISTORY;
        old.effectiveTo = old.effectiveTo ?? this.dayBefore(dto.effectiveFrom);
        old.updatedBy = user.id;
      }
      if (previous.length) await manager.save(previous);

      return manager.save(
        manager.create(FeeStandard, {
          tenantId,
          communityId: place.communityId,
          houseId: dto.houseId,
          feeCode: dto.feeCode,
          feeName: dto.feeName || feeItemName(dto.feeCode),
          amountCents: dto.amountCents,
          standardCents: dto.standardCents ?? null,
          effectiveFrom: dto.effectiveFrom,
          effectiveTo: null,
          status: FeeStandardStatus.ACTIVE,
          docNo: dto.docNo ?? null,
          remark: dto.remark ?? null,
          createdBy: user.id,
          updatedBy: user.id,
        }),
      );
    });
  }

  async updateStandard(
    id: number,
    dto: UpdateStandardDto,
    user: AuthUser,
    access?: ResolvedAccess,
  ) {
    const tenantId = this.requireTenant(user);
    const std = await this.standardRepo.findOne({ where: { id, tenantId } });
    if (!std) throw new NotFoundException('收费标准不存在');
    this.assertCommunityInScope(std.communityId, access);

    if (dto.amountCents !== undefined) std.amountCents = dto.amountCents;
    if (dto.standardCents !== undefined) std.standardCents = dto.standardCents ?? null;
    if (dto.effectiveFrom) std.effectiveFrom = dto.effectiveFrom;
    if (dto.effectiveTo !== undefined) std.effectiveTo = dto.effectiveTo ?? null;
    if (dto.status) std.status = dto.status;
    if (dto.docNo !== undefined) std.docNo = dto.docNo ?? null;
    if (dto.remark !== undefined) std.remark = dto.remark ?? null;
    std.updatedBy = user.id;
    return this.standardRepo.save(std);
  }

  async deleteStandard(id: number, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.requireTenant(user);
    const std = await this.standardRepo.findOne({ where: { id, tenantId } });
    if (!std) throw new NotFoundException('收费标准不存在');
    this.assertCommunityInScope(std.communityId, access);
    await this.standardRepo.remove(std);
    return { ok: true };
  }

  // ==================== 导入 ====================

  /**
   * 老系统数据导入（收费标准 + 历史账单）。
   * 按 legacy_ref 幂等：同一份数据重跑只更新、不建重。
   * 匹配不到房号的行不猜，原样返回给调用方（导入脚本会写进未匹配清单）。
   */
  async importFees(dto: ImportFeesDto, user: AuthUser) {
    const tenantId = this.requireTenant(user);
    if (user.role !== UserRole.SUPERADMIN && !user.tenantId) {
      throw new ForbiddenException('tenant scope is required');
    }
    const standards = dto.standards ?? [];
    const bills = dto.bills ?? [];
    const owners = dto.owners ?? [];
    if (!owners.length && !standards.length && !bills.length) {
      throw new BadRequestException('没有要导入的数据');
    }

    return this.dataSource.transaction(async (manager) => {
      const index = await HouseIndex.load(manager, tenantId);
      const result = {
        owners: { created: 0, updated: 0, unmatched: [] as string[], conflicts: [] as string[] },
        standards: { created: 0, updated: 0, unmatched: [] as string[] },
        bills: { created: 0, updated: 0, unmatched: [] as string[] },
      };

      // ---- 住户资料 ----
      if (owners.length) {
        const refs = owners.map((row) => row.legacyRef);
        const existingByRef = await manager.find(User, {
          where: { tenantId, role: UserRole.OWNER, legacyRef: In(refs) },
        });
        const byRef = new Map(existingByRef.map((owner) => [owner.legacyRef as string, owner]));
        const houseIds = Array.from(new Set(owners.map((row) => index.resolve(row.house)?.id).filter((id): id is number => !!id)));
        const existingByHouse = houseIds.length
          ? await manager.find(User, {
              where: { tenantId, role: UserRole.OWNER, status: UserStatus.ACTIVE, houseId: In(houseIds) },
              order: { id: 'ASC' },
            })
          : [];
        const byHouse = new Map<number, User[]>();
        existingByHouse.forEach((owner) => byHouse.set(owner.houseId as number, [...(byHouse.get(owner.houseId as number) ?? []), owner]));
        const toSave: User[] = [];
        for (const row of owners) {
          const house = index.resolve(row.house);
          if (!house) {
            result.owners.unmatched.push(HouseIndex.describe(row.house));
            continue;
          }
          const name = row.name?.trim() || null;
          const phone = row.phone?.trim() || null;
          let owner = byRef.get(row.legacyRef) ?? null;
          if (owner) {
            owner.houseId = house.id;
            if (name) owner.name = name;
            if (phone) owner.phone = phone;
            owner.source = OwnerSource.LEGACY_IMPORT;
            owner.updatedBy = user.id;
            result.owners.updated += 1;
          } else {
            const current = byHouse.get(house.id) ?? [];
            if (current.length > 1 || (current.length === 1 && (
              (name && current[0].name && name !== current[0].name)
              || (phone && current[0].phone && phone !== current[0].phone)
            ))) {
              result.owners.conflicts.push(HouseIndex.describe(row.house));
              continue;
            }
            if (current.length === 1) {
              owner = current[0];
              if (!owner.name && name) owner.name = name;
              if (!owner.phone && phone) owner.phone = phone;
              if (!owner.legacyRef) owner.legacyRef = row.legacyRef;
              owner.updatedBy = user.id;
              result.owners.updated += 1;
            } else {
              owner = manager.create(User, {
                tenantId,
                wxOpenid: null,
                wxUnionid: null,
                wxMpOpenid: null,
                name,
                phone,
                wxNickname: null,
                passwordHash: null,
                loginAccount: null,
                role: UserRole.OWNER,
                houseId: house.id,
                status: UserStatus.ACTIVE,
                source: OwnerSource.LEGACY_IMPORT,
                contactNote: null,
                legacyRef: row.legacyRef,
                createdBy: user.id,
                updatedBy: user.id,
              });
              byHouse.set(house.id, [owner]);
              result.owners.created += 1;
            }
          }
          byRef.set(row.legacyRef, owner);
          toSave.push(owner);
        }
        if (toSave.length) await manager.save(toSave, { chunk: 500 });
      }

      // ---- 收费标准 ----
      if (standards.length) {
        const refs = standards.map((r) => r.legacyRef);
        const existing = await manager.find(FeeStandard, {
          where: { tenantId, legacyRef: In(refs) },
        });
        const byRef = new Map(existing.map((s) => [s.legacyRef as string, s]));
        const toSave: FeeStandard[] = [];
        for (const row of standards) {
          const house = index.resolve(row.house);
          if (!house) {
            if (result.standards.unmatched.length < 200) {
              result.standards.unmatched.push(HouseIndex.describe(row.house));
            }
            continue;
          }
          const patch = {
            tenantId,
            communityId: house.communityId,
            houseId: house.id,
            feeCode: row.feeCode,
            feeName: row.feeName || feeItemName(row.feeCode),
            amountCents: row.amountCents,
            standardCents: row.standardCents ?? null,
            effectiveFrom: row.effectiveFrom,
            effectiveTo: row.effectiveTo ?? null,
            status: row.status ?? FeeStandardStatus.ACTIVE,
            docNo: row.docNo ?? null,
            remark: row.remark ?? null,
            legacyRef: row.legacyRef,
            updatedBy: user.id,
          };
          const found = byRef.get(row.legacyRef);
          if (found) {
            Object.assign(found, patch);
            toSave.push(found);
            result.standards.updated += 1;
          } else {
            toSave.push(manager.create(FeeStandard, { ...patch, createdBy: user.id }));
            result.standards.created += 1;
          }
        }
        if (toSave.length) await manager.save(toSave, { chunk: 500 });
      }

      // ---- 账单 ----
      if (bills.length) {
        const refs = bills.map((r) => r.legacyRef);
        const existing = await manager.find(FeeBill, {
          where: { tenantId, legacyRef: In(refs) },
        });
        const byRef = new Map(existing.map((b) => [b.legacyRef as string, b]));

        // 账单要带上「这户现在绑的业主」，一次查完，别每行去查一次
        const houseIds = Array.from(
          new Set(
            bills
              .map((r) => index.resolve(r.house)?.id)
              .filter((id): id is number => !!id),
          ),
        );
        const ownerByHouse = new Map<number, { id: number; name: string | null }>();
        for (let i = 0; i < houseIds.length; i += 1000) {
          const chunk = houseIds.slice(i, i + 1000);
          const owners = await manager
            .createQueryBuilder(User, 'u')
            .select(['u.id AS id', 'u.name AS name', 'u.house_id AS "houseId"'])
            .where('u.tenant_id = :tenantId', { tenantId })
            .andWhere('u.role = :ownerRole', { ownerRole: UserRole.OWNER })
            .andWhere('u.house_id IN (:...ids)', { ids: chunk })
            .getRawMany<any>();
          owners.forEach((o) =>
            ownerByHouse.set(Number(o.houseId), { id: Number(o.id), name: o.name }),
          );
        }

        const toSave: FeeBill[] = [];
        for (const row of bills) {
          const house = index.resolve(row.house);
          if (!house) {
            if (result.bills.unmatched.length < 200) {
              result.bills.unmatched.push(HouseIndex.describe(row.house));
            }
            continue;
          }
          const owner = ownerByHouse.get(house.id) ?? null;
          const patch = {
            tenantId,
            communityId: house.communityId,
            houseId: house.id,
            ownerId: owner?.id ?? null,
            // 缴费人姓名以导入数据里的当年记录为准，没有才回落到现在的业主
            ownerName: row.ownerName ?? owner?.name ?? null,
            feeCode: row.feeCode,
            feeName: row.feeName || feeItemName(row.feeCode),
            period: row.period,
            amountCents: row.amountCents,
            quantity: row.quantity === undefined || row.quantity === null
              ? null
              : Number(row.quantity).toFixed(3),
            unit: row.unit ?? null,
            unitPriceCents: row.unitPriceCents ?? null,
            serviceFrom: row.serviceFrom ?? null,
            serviceTo: row.serviceTo ?? null,
            vehiclePlate: row.vehiclePlate ?? null,
            legacyPayload: row.legacyPayload ?? null,
            status: row.status ?? FeeBillStatus.UNPAID,
            paidAt: row.paidAt ? new Date(row.paidAt) : null,
            paymentMethod: row.paymentMethod ?? null,
            receiptNo: row.receiptNo ?? null,
            invoiceNo: row.invoiceNo ?? null,
            cashier: row.cashier ?? null,
            refundedAt: row.refundedAt ? new Date(row.refundedAt) : null,
            remark: row.remark ?? null,
            source: FeeBillSource.LEGACY_IMPORT,
            legacyRef: row.legacyRef,
            updatedBy: user.id,
          };
          const found = byRef.get(row.legacyRef);
          if (found) {
            Object.assign(found, patch);
            toSave.push(found);
            result.bills.updated += 1;
          } else {
            toSave.push(manager.create(FeeBill, { ...patch, createdBy: user.id }));
            result.bills.created += 1;
          }
        }
        if (toSave.length) await manager.save(toSave, { chunk: 500 });
      }

      return result;
    });
  }

  // ==================== 内部工具 ====================

  /** 公寓收费台的范围取房产分类，并与当前账号授权取交集。 */
  private async archiveFeeScope(tenantId: number, query: { communityType?: string }, access?: ResolvedAccess) {
    const scope = scopeCommunityIds(access);
    if (query.communityType !== 'apartment') return scope;
    const communities = await this.communityRepo.find({ where: { tenantId, communityType: 'apartment' }, select: ['id'] });
    return communities.map(c => c.id).filter(id => !scope || scope.includes(id));
  }

  private applyBillFilters(
    qb: SelectQueryBuilder<FeeBill>,
    query: ListBillsQueryDto | ArrearsQueryDto,
    scope: number[] | null,
   addr: AddressFilter | null = null,
  ) {
    const q = query as ListBillsQueryDto;
    if (scope) qb.andWhere('f.community_id IN (:...scopeIds)', { scopeIds: scope });
    if (q.communityId) qb.andWhere('f.community_id = :cid', { cid: q.communityId });
    if (q.buildingId) qb.andWhere('h.building_id = :bid', { bid: q.buildingId });
    if (q.houseId) qb.andWhere('f.house_id = :hid', { hid: q.houseId });
    if (q.feeCode) qb.andWhere('f.fee_code = :feeCode', { feeCode: q.feeCode });
    if (q.status) qb.andWhere('f.status = :status', { status: q.status });
    if (q.periodFrom) qb.andWhere('f.period >= :pf', { pf: q.periodFrom });
    if (q.periodTo) qb.andWhere('f.period <= :pt', { pt: q.periodTo });
    // 收费时间按自然日闭区间给，查询用「次日 00:00 之前」，当天收的款不会被时分秒漏掉
    if (q.paidFrom) qb.andWhere('f.paid_at >= :paidFrom', { paidFrom: dayStart(q.paidFrom) });
    if (q.paidTo) qb.andWhere('f.paid_at < :paidTo', { paidTo: nextDayStart(q.paidTo) });
    if (q.paymentMethod) qb.andWhere('f.payment_method = :pm', { pm: q.paymentMethod });
    if (q.q) this.applyKeyword(qb, q.q, addr);
  }

  /** 房号 / 业主 / 电话 / 收据号 的模糊搜索，账单和标准两边共用一套写法 */
  /**
   * 账单 / 收款记录的关键字搜索。认得出是地址（198/20、一期20、枫桦景苑一期20号楼…）就按房精准过滤，
   * 不再拿原文 ILIKE 房号/楼号 —— 「20」会把 201、120 都带出来；姓名、电话、收据号照常模糊查。
   */
  private applyKeyword(qb: SelectQueryBuilder<any>, keyword: string, addr: AddressFilter | null = null) {
    const raw = keyword.trim();
    if (addr) {
      const alias0 = qb.alias;
      const ownerJoin = qb.expressionMap.aliases.some((a) => a.name === 'u');
      qb.andWhere(new Brackets((sub) => {
        sub.where(addr.allHouseIds.length ? 'h.id IN (:...addrHouseIds)' : '1=0', { addrHouseIds: addr.allHouseIds });
        if (alias0 === 'f') sub.orWhere('f.owner_name ILIKE :kw', { kw: `%${raw}%` });
        if (ownerJoin) sub.orWhere('u.name ILIKE :kw', { kw: `%${raw}%` });
      }));
      return;
    }
    const parts = raw.split(/[\/\\\-\s]+/).map((p) => p.trim()).filter(Boolean);
    const alias = qb.alias;
    const hasOwnerJoin = qb.expressionMap.aliases.some((a) => a.name === 'u');
    qb.andWhere(
      new Brackets((sub) => {
        sub
          .where('h.room_no ILIKE :kw', { kw: `%${raw}%` })
          .orWhere('b.lane ILIKE :kw', { kw: `%${raw}%` })
          .orWhere('b.building_no ILIKE :kw', { kw: `%${raw}%` })
          .orWhere('h.full_address ILIKE :kw', { kw: `%${raw}%` })
          .orWhere(
            "concat(coalesce(b.lane, ''), '弄', b.building_no, '号', h.room_no, '室') ILIKE :kw",
            { kw: `%${raw}%` },
          );
        if (alias === 'f') {
          sub
            .orWhere('f.owner_name ILIKE :kw', { kw: `%${raw}%` })
            .orWhere('f.receipt_no ILIKE :kw', { kw: `%${raw}%` })
            .orWhere('f.original_receipt_no ILIKE :kw', { kw: `%${raw}%` })
            .orWhere('f.reversal_receipt_no ILIKE :kw', { kw: `%${raw}%` });
        }
        if (hasOwnerJoin) {
          sub
            .orWhere('u.name ILIKE :kw', { kw: `%${raw}%` })
            .orWhere('u.phone ILIKE :kw', { kw: `%${raw}%` });
        }
        if (parts.length === 3) {
          sub.orWhere(
            'b.lane = :lanePart AND b.building_no = :bnoPart AND h.room_no = :roomPart',
            { lanePart: parts[0], bnoPart: parts[1], roomPart: parts[2] },
          );
        } else if (parts.length === 2) {
          sub.orWhere('b.building_no = :bnoPart2 AND h.room_no = :roomPart2', {
            bnoPart2: parts[0],
            roomPart2: parts[1],
          });
        }
      }),
    );
  }

  private async receiptItems(tenantId: number, receipts: { houseId: number; receiptNo: string }[]) {
    const byReceipt = new Map<string, ReturnType<FeesService['mapReceiptItem']>[]>();
    if (!receipts.length) return byReceipt;
    const byHouse = new Map<number, string[]>();
    for (const { houseId, receiptNo } of receipts) {
      const receiptNos = byHouse.get(houseId) ?? [];
      receiptNos.push(receiptNo);
      byHouse.set(houseId, receiptNos);
    }
    const bills = await this.billRepo.find({
      where: [...byHouse].map(([houseId, receiptNos]) => ({ tenantId, houseId, receiptNo: In(receiptNos) })),
      order: { id: 'ASC' },
    });
    bills.forEach((bill) => {
      const key = `${bill.houseId}:${bill.receiptNo}`;
      const items = byReceipt.get(key) ?? [];
      items.push(this.mapReceiptItem(bill));
      byReceipt.set(key, items);
    });
    return byReceipt;
  }

  async loadReceipt(tenantId: number, receiptNo: string, access?: ResolvedAccess, manager?: EntityManager) {
    const repo = manager ? manager.getRepository(FeeBill) : this.billRepo;
    const bills = await repo.find({
      where: { tenantId, receiptNo },
      order: { id: 'ASC' },
      ...(manager ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
    if (!bills.length) throw new NotFoundException('收据不存在');
    // 旧库收据号可能跨户复用；不能截取有权限的部分后把它当作整张收据。
    if (bills.some((bill) => bill.houseId !== bills[0].houseId)) {
      throw new BadRequestException('该历史收据号对应多套房屋，无法唯一定位收据，请核对房屋及原收据；暂不能退款或补打');
    }
    bills.forEach((bill) => this.assertCommunityInScope(bill.communityId, access));
    return bills;
  }

  private mapReceiptItem(bill: FeeBill) {
    return {
      id: bill.id,
      feeCode: bill.feeCode,
      feeName: bill.feeName,
      quantity: bill.quantity === null ? null : Number(bill.quantity),
      unit: bill.unit,
      unitPriceCents: bill.unitPriceCents,
      amountCents: bill.amountCents,
      serviceFrom: bill.serviceFrom,
      serviceTo: bill.serviceTo,
      vehiclePlate: bill.vehiclePlate,
    };
  }

  private mapBillRow(r: any) {
    return {
      id: Number(r.id),
      houseId: Number(r.houseId),
      communityId: Number(r.communityId),
      communityName: r.communityName,
      lane: r.lane,
      buildingNo: r.buildingNo,
      roomNo: r.roomNo,
      propertyType: r.propertyType,
      ownerId: r.ownerId ? Number(r.ownerId) : null,
      ownerName: r.ownerName,
      feeCode: r.feeCode,
      feeName: r.feeName,
      period: r.period,
      amountCents: Number(r.amountCents),
      quantity: r.quantity === null || r.quantity === undefined ? null : Number(r.quantity),
      unit: r.unit ?? null,
      unitPriceCents: r.unitPriceCents === null || r.unitPriceCents === undefined ? null : Number(r.unitPriceCents),
      serviceFrom: r.serviceFrom ?? null,
      serviceTo: r.serviceTo ?? null,
      vehiclePlate: r.vehiclePlate ?? null,
      status: r.status,
      paidAt: r.paidAt,
      paymentMethod: r.paymentMethod,
      receiptNo: r.receiptNo,
      originalReceiptNo: r.originalReceiptNo ?? null,
      reversalReceiptNo: r.reversalReceiptNo ?? null,
      invoiceNo: r.invoiceNo,
      cashier: r.cashier,
      remark: r.remark,
      source: r.source,
    };
  }

  private paging(query: { page?: number; pageSize?: number }) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Number(query.pageSize) || DEFAULT_PAGE_SIZE));
    return { page, pageSize };
  }

  private emptyPage(query: { page?: number; pageSize?: number }): PagedResult<any> {
    const { page, pageSize } = this.paging(query);
    return { rows: [], total: 0, page, pageSize };
  }

  private assertFeeCode(code: string) {
    if (!FEE_ITEM_CODES.includes(code)) {
      throw new BadRequestException(`未知的费用项目：${code}`);
    }
  }

  /** 房号 → 小区 + 当前业主，新建账单/标准时补齐随行字段 */
  private async resolveHousePlace(tenantId: number, houseId: number) {
    const row = await this.houseRepo
      .createQueryBuilder('h')
      .innerJoin(Building, 'b', 'b.id = h.building_id')
      .innerJoin(Community, 'c', 'c.id = b.community_id')
      .leftJoin(
        User,
        'u',
        'u.house_id = h.id AND u.tenant_id = h.tenant_id AND u.role = :ownerRole',
        { ownerRole: UserRole.OWNER },
      )
      .where('h.id = :houseId AND h.tenant_id = :tenantId', { houseId, tenantId })
      .select([
        'b.community_id AS "communityId"',
        'c.name AS "communityName"',
        'u.id AS "ownerId"',
        'u.name AS "ownerName"',
      ])
      .getRawOne<any>();
    if (!row) throw new NotFoundException('房产不存在');
    return {
      communityId: Number(row.communityId),
      communityName: row.communityName ?? null,
      ownerId: row.ownerId ? Number(row.ownerId) : null,
      ownerName: row.ownerName ?? null,
    };
  }

  private assertCommunityInScope(communityId: number, access?: ResolvedAccess) {
    const scope = scopeCommunityIds(access);
    if (scope && !scope.includes(communityId)) {
      throw new ForbiddenException('该小区不在你的管理范围内');
    }
  }

  private async operatorName(userId: number): Promise<string | null> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    return user?.name ?? user?.loginAccount ?? null;
  }

  /** 收据号：SJ + 年月日 + 当天序号，人能看懂、当天连续 */
  private async nextReceiptNo(tenantId: number): Promise<string> {
    const prefix = `SJ${todayInTz().replace(/-/g, '')}`;
    const row = await this.billRepo
      .createQueryBuilder('f')
      .select('MAX(f.receipt_no)', 'maxNo')
      .where('f.tenant_id = :tenantId', { tenantId })
      .andWhere('f.receipt_no LIKE :prefix', { prefix: `${prefix}%` })
      .getRawOne<any>();
    const seq = row?.maxNo ? Number(String(row.maxNo).slice(prefix.length)) + 1 : 1;
    return `${prefix}${String(Number.isFinite(seq) ? seq : 1).padStart(4, '0')}`;
  }

  /** 凭证号同时就是收费订单号：PZ + 门店全称首字母 + YYMMDD + 至少4位当日流水。 */
  private async nextCashierVoucherNo(
    manager: EntityManager,
    tenantId: number,
    communityId: number,
    communityName: string | null | undefined,
    paidAt: Date,
  ): Promise<string> {
    const initials = (nameToInitials(communityName || '') || 'XQ').toUpperCase();
    const date = todayInTz(paidAt).replace(/-/g, '').slice(2);
    const prefix = `PZ${initials}${date}`;
    const rows = await manager.query(
      'SELECT MAX(receipt_no) AS "maxNo" FROM fee_bills WHERE tenant_id = $1 AND community_id = $2 AND receipt_no LIKE $3',
      [tenantId, communityId, `${prefix}%`],
    );
    const maxNo = String(rows?.[0]?.maxNo || '');
    const previous = maxNo.startsWith(prefix) ? Number(maxNo.slice(prefix.length)) : 0;
    const sequence = Number.isInteger(previous) ? previous + 1 : 1;
    return `${prefix}${String(sequence).padStart(4, '0')}`;
  }

  /** 'YYYY-MM-DD' 的前一天，用于把旧标准封到新标准生效前一日 */
  private dayBefore(date: string): string {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  }

  private requireTenant(user: AuthUser): number {
    if (!user.tenantId) throw new ForbiddenException('tenant scope is required');
    return user.tenantId;
  }
}
