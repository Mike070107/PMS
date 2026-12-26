import { BERTH_TARGETS, isBerthPair } from './parking-targets';
import { BadRequestException, ForbiddenException, GoneException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { discardDeadline, expiredDraftSql } from './vehicle-draft-expiry';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import * as QRCode from 'qrcode';
import { Brackets, EntityManager, In, IsNull, Like, MoreThan, Raw, Repository } from 'typeorm';
import { AuthUser } from '../../common/current-user.decorator';
import { VEHICLE_CLAIM_CONFLICT, CANCELLED_PLATE_RELEASED, releaseConfirmedParkingIntakes, claimVehicleRegistration, releaseVehicleRegistration, lockVehicleRegistration, normalizedPlateSql, REVERSED_INTAKE_RELEASED } from '../../common/vehicle-registration-claim';
import { reviseVehicleMaterial } from '../../common/vehicle-registration-material';
import { normalizeRegistrationTerm, type VehicleRegistrationTerm } from '../../common/vehicle-registration-term';
import {
  Building, BusinessLog, BusinessTransaction, Community, FamilyCar, House, Notification, ParkingOperation, ParkingPlateTag, ParkingSpace, ParkingVehicle, User, VehicleIntake,
  type VehicleIntakeFile, type VehicleIntakeKind,
} from '../../entities';
import { BusinessServiceType, BusinessTransactionStatus, NotifyChannel, NotifyStatus, UserRole } from '../../common/enums';
import { ResolvedAccess } from '../access/access.service';
import { scopeCommunityIds } from '../access/scope.util';
import { FamilyCarService } from '../access-card-issuance/family-car.service';
import { FAMILY_RELATIONS, isValidFamilyPlate, normalizeFamilyPlate } from '../access-card-issuance/family-car.util';
import { normalizeVehicleClass } from './parking-pricing';
import { targetsForCommunity } from './parking-targets';
import { parkingSpaceChoices } from './parking-space-choices';
import { detectUploadContentType } from '../upload/upload.controller';
import { ObjectStorageService } from '../upload/object-storage.service';
import { BusinessExecutionService } from './business-execution.service';

/** 扫码填写链接默认 1 小时有效 */
export const INTAKE_TTL_MS = 60 * 60 * 1000;
const PHONE = /^1\d{10}$/;

export interface CreateIntakeInput {
  houseId?: number; shopBuildingId?: number; kind: VehicleIntakeKind; vehicleClass?: string; garages?: string[]; garageNumbers?: Record<string, string>; formBase: string;
  /** Persist across timeouts/reloads. Optional only for pre-redesign clients. */
  operationKey?: string;
  /** Explicit, separately confirmed secondary action; requires a fresh operation key. */
  anotherVehicle?: boolean;
}
export interface ChangeIntakeKindInput {
  kind: VehicleIntakeKind;
  vehicleClass?: string;
  relation?: string;
  garages?: string[];
  garageNumbers?: Record<string, string>;
  note?: string;
}
export interface OfficeIntakeInput {
  operationKey: string;
  expectedVersion: number;
  confirm: boolean;
  plate?: string; contactName?: string; contactPhone?: string; relation?: string;
  vehicleClass?: string; garages?: string[]; garageNumbers?: Record<string, string>;
  registrationTerm?: VehicleRegistrationTerm;
  keepFileIndexes?: number[];
}
export interface ReviewIntakeInput {
  materialsOnly?: boolean;
  registrationTerm?: VehicleRegistrationTerm;
  expectedVersion?: number;
  decision: 'approve' | 'reupload' | 'void';
  note?: string;
  plate?: string; contactName?: string; contactPhone?: string; relation?: string;
  garages?: string[]; garageNumbers?: Record<string, string>;
  /** 亲情车：旧库车牌查重任务（5 分钟内） */
  duplicateCheckQueryId?: number;
}

const DUPLICATE_NOTICE = '重复车牌待作废';
const DUPLICATE_TIMEOUT = '本次重复登记将在1小时后自动作废。';
function pendingDuplicate(row: VehicleIntake) {
  const last = row.log?.slice().reverse().find(entry => entry.action === DUPLICATE_NOTICE);
  return ['waiting', 'submitted', 'reupload'].includes(row.status) && !row.transactionId && !row.familyCarId &&
    last?.duplicateVersion === (row.dataVersion ?? 0) && last.note && (!row.plate || normalizeFamilyPlate(row.plate) === last.note)
    ? last : null;
}

/**
 * 车牌办理单（扫码自填）：
 * 收银台生成二维码 → 业主手机填车牌、车主电话、上传资料（可拍下二维码回家再填，1 小时内有效）
 * → 办公室实时看到并审核 → 付费车：资料通过 + 已收费 → 进入执行；亲情车：转亲情车登记走经理审核与开通。
 * 每一步写日志（谁、何时、做了什么），供「车牌登记审核」页审计。
 */
@Injectable()
export class VehicleIntakeService {
  private readonly logger = new Logger(VehicleIntakeService.name);
  /** Request-local transaction facade, never mutable state on the singleton. */
  private inTransaction = false;
  private afterCommit?: Array<() => void>;

  private async locked<T>(id: number, user: AuthUser, access: ResolvedAccess | undefined, work: (service: VehicleIntakeService) => Promise<T>, attemptedPlate?: string): Promise<T> {
    const afterCommit: Array<() => void> = [];
    const result = await this.repo.manager.transaction(async (manager) => {
      const repo = manager.getRepository(VehicleIntake);
      const row = await repo.findOne({ where: { id, tenantId: this.tenant(user) }, lock: { mode: 'pessimistic_write' } });
      if (!row) throw new NotFoundException('登记不存在');
      this.checkScope(row, access);
      this.assertDraftAvailable(row);
      const service: VehicleIntakeService = Object.assign(Object.create(this), {
        repo, txnRepo: manager.getRepository(BusinessTransaction), logRepo: manager.getRepository(BusinessLog), inTransaction: true, afterCommit,
      });
      const run = async () => ({ ok: true as const, value: await work(service) });
      if (attemptedPlate === undefined) return run();
      await manager.query('SAVEPOINT intake_duplicate_check');
      try { return await run(); }
      catch (error) {
        if (!(error instanceof BadRequestException) || !(error.message === VEHICLE_CLAIM_CONFLICT ||
            error.message.startsWith('该车牌已有车辆档案，') || error.message.startsWith('该车牌已有登记，') ||
            error.message === '该车牌已属于另一户，不能代登记或改绑')) throw error;
        const plate = normalizeFamilyPlate(attemptedPlate || row.plate);
        if (!isValidFamilyPlate(plate) || row.transactionId || row.familyCarId ||
            !['waiting','submitted','reupload'].includes(row.status) || (row.plate && normalizeFamilyPlate(row.plate) !== plate)) throw error;
        await manager.query('ROLLBACK TO SAVEPOINT intake_duplicate_check');
        afterCommit.length = 0;
        if (pendingDuplicate(row)?.note !== plate) {
          row.log = [...row.log, { ...await this.entry(user, DUPLICATE_NOTICE, plate), duplicateVersion: row.dataVersion ?? 0 }];
          await repo.save(row);
        }
        return { ok: false as const };
      }
    });
    afterCommit.forEach((run) => run());
    if (!result.ok) throw new BadRequestException(VEHICLE_CLAIM_CONFLICT + DUPLICATE_TIMEOUT);
    return result.value;
  }

  /** Payment creation, audit and intake attachment must share this row lock and transaction. */
  async withPaymentTransaction<T>(id: number, user: AuthUser, access: ResolvedAccess | undefined, work: (manager: EntityManager) => Promise<T>): Promise<T> {
    return this.locked(id, user, access, (service) => work(service.repo.manager));
  }

  private async lockedToken<T>(token: string, work: (service: VehicleIntakeService) => Promise<T>): Promise<T> {
    const row = await this.byToken(token);
    return this.locked(row.id, { id: 0, tenantId: row.tenantId } as AuthUser, undefined, work);
  }

  constructor(
    @InjectRepository(VehicleIntake) private readonly repo: Repository<VehicleIntake>,
    @InjectRepository(BusinessTransaction) private readonly txnRepo: Repository<BusinessTransaction>,
    @InjectRepository(BusinessLog) private readonly logRepo: Repository<BusinessLog>,
    @InjectRepository(House) private readonly houseRepo: Repository<House>,
    @InjectRepository(Building) private readonly buildingRepo: Repository<Building>,
    @InjectRepository(Community) private readonly communityRepo: Repository<Community>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    private readonly storage: ObjectStorageService,
    private readonly familyCars: FamilyCarService,
    private readonly execution: BusinessExecutionService,
    private readonly config: ConfigService,
  ) {}

  @Cron('*/1 * * * *')
  async deleteExpiredDrafts() {
    await this.repo.manager.transaction(async manager => {
      const ids: Array<{id:number}> = await manager.query(
        `SELECT i.id FROM vehicle_intakes i WHERE ${expiredDraftSql('i')}
         AND NOT EXISTS (SELECT 1 FROM vehicle_registration_claims c WHERE c.intake_id=i.id AND c.family_car_id IS NOT NULL)
         ORDER BY i.created_at LIMIT 500 FOR UPDATE OF i SKIP LOCKED`);
      if (!ids.length) return;
      const keys = ids.map(row=>row.id);
      await manager.query('DELETE FROM vehicle_registration_claims WHERE intake_id = ANY($1::int[]) AND family_car_id IS NULL',[keys]);
      await manager.query(`WITH removed AS (
        DELETE FROM vehicle_intake_operations WHERE intake_id = ANY($1::int[])
        RETURNING tenant_id,operation_key,house_id,request_hash
      ) INSERT INTO expired_vehicle_intake_operations(tenant_id,operation_key,house_id,request_hash)
        SELECT tenant_id,operation_key,house_id,request_hash FROM removed ON CONFLICT DO NOTHING`,[keys]);
      await manager.query('DELETE FROM vehicle_intakes WHERE id = ANY($1::int[])',[keys]);
    });
  }

  @Cron('*/1 * * * *')
  async expireDuplicateIntakes() {
    const rows: Array<{ id: number; tenant_id: number; plate: string }> = await this.repo.manager.query(
      `SELECT id, tenant_id, marker->>'note' AS plate FROM vehicle_intakes
       CROSS JOIN LATERAL (SELECT item AS marker FROM jsonb_array_elements(log) WITH ORDINALITY e(item, n)
         WHERE item->>'action' = $1 ORDER BY n DESC LIMIT 1) pending
       WHERE status IN ('waiting','submitted','reupload') AND transaction_id IS NULL AND family_car_id IS NULL
       AND (plate = '' OR plate = marker->>'note') AND (marker->>'duplicateVersion')::int = data_version
       AND (marker->>'at')::timestamptz <= CURRENT_TIMESTAMP - INTERVAL '1 hour'
       ORDER BY id LIMIT 500`, [DUPLICATE_NOTICE]);
    for (const row of rows) {
      try { await this.voidDuplicate(row.id, row.plate, { id: 0, tenantId: row.tenant_id } as AuthUser, undefined, true); }
      catch (error) { this.logger.warn(`重复登记 #${row.id} 定时处理失败：${error instanceof Error ? error.message : '未知错误'}`); }
    }
  }

  async voidDuplicate(id: number, plate: string, user: AuthUser, access?: ResolvedAccess, timed = false) {
    return this.locked(id, user, access, async service => {
      const row = await service.load(id, user, access);
      const marker = pendingDuplicate(row);
      if (row.status === 'void') return service.view(row);
      if (!marker || marker.note !== normalizeFamilyPlate(plate) || (timed && Date.parse(marker.at) + 3_600_000 > Date.now())) {
        if (timed) return;
        throw new BadRequestException('登记资料已变化，请刷新后核对');
      }
      return service.review(id, {decision:'void', note: marker.note + (timed ? ' 重复登记提示已满1小时' : ' 查询原车，作废本次重复登记')}, user, access);
    });
  }

  private assertDraftAvailable(row:VehicleIntake) {
    if (discardDeadline(row) <= Date.now()) throw new GoneException('此申请已满24小时未提交资料，请新建申请');
  }

  // ---------------- 办公室 ----------------

  async create(input: CreateIntakeInput, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.tenant(user);
    if (input.kind !== 'paid' && input.kind !== 'family') throw new BadRequestException('请选择付费车或亲情车');
    if ((input.houseId == null) === (input.shopBuildingId == null)) throw new BadRequestException('请选择一个房号或商铺');
    if (input.shopBuildingId != null && input.kind !== 'paid') throw new BadRequestException('商铺请选择付费新车登记');
    const property = input.shopBuildingId != null
      ? await this.resolveShop(Number(input.shopBuildingId), tenantId, access)
      : { ...await this.resolveHouse(Number(input.houseId), tenantId, access), shopBuildingId: null };
    const formBase = this.checkFormBase(input.formBase);
    const operationKey = input.operationKey?.trim();
    if (input.operationKey !== undefined && (!operationKey || !/^[A-Za-z0-9_-]{16,100}$/.test(operationKey))) throw new BadRequestException('登记操作编号无效，请恢复原操作后重试');
    if (input.anotherVehicle !== undefined && typeof input.anotherVehicle !== 'boolean') throw new BadRequestException('再登记一辆必须明确确认');
    if (input.anotherVehicle && !operationKey) throw new BadRequestException('再登记一辆需要新的操作编号');
    return this.repo.manager.transaction(async (manager) => {
      // A real DB row lock serializes every tab/process for this authorized house.
      const locked = property.shopBuildingId == null
        ? await manager.query('SELECT id FROM houses WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [property.id, tenantId])
        : await manager.query("SELECT id FROM buildings WHERE id = $1 AND tenant_id = $2 AND community_id = $3 AND building_type = 'shop' FOR UPDATE",
          [property.shopBuildingId, tenantId, property.communityId]);
      if (!locked.length) throw new NotFoundException('所选房号或商铺已变更，请重新选择');
      const service: VehicleIntakeService = Object.assign(Object.create(this), {
        repo: manager.getRepository(VehicleIntake), txnRepo: manager.getRepository(BusinessTransaction), inTransaction: true,
      });
      return service.createDraft(input, user, access, property, formBase, operationKey);
    }).catch((error) => {
      // Different houses have different locks; the tenant/key unique constraint
      // is still authoritative if a client concurrently reuses one key there.
      if (error?.code === '23505' && error?.constraint === 'vehicle_intake_operations_pkey') throw new BadRequestException('该操作编号已用于其他登记，请核对原操作');
      throw error;
    });
  }

  private async createDraft(input: CreateIntakeInput, user: AuthUser, access: ResolvedAccess | undefined,
    house: Awaited<ReturnType<VehicleIntakeService['resolveShop']>> |
      (Awaited<ReturnType<VehicleIntakeService['resolveHouse']>> & { shopBuildingId: null }), formBase: string, operationKey?: string) {
    const tenantId = this.tenant(user);
    const requestHash = this.hash(JSON.stringify({
      houseId: house.id, ...(house.shopBuildingId != null ? { shopBuildingId: house.shopBuildingId } : {}),
      kind: input.kind, anotherVehicle: !!input.anotherVehicle,
      vehicleClass: input.kind === 'paid' ? this.cls(input.vehicleClass) : '',
      garages: this.cleanList(input.garages).sort(),
      garageNumbers: Object.entries(this.cleanNumbers(input.garageNumbers)).sort(([a], [b]) => a.localeCompare(b)),
    }));
    if (operationKey) {
      const operations = await this.repo.manager.query(`SELECT house_id, request_hash, intake_id FROM vehicle_intake_operations WHERE tenant_id = $1 AND operation_key = $2
        UNION ALL SELECT house_id, request_hash, NULL AS intake_id FROM expired_vehicle_intake_operations WHERE tenant_id = $1 AND operation_key = $2`, [tenantId, operationKey]);
      if (operations.length) {
        const operation = operations[0];
        if (operation.house_id !== house.id || operation.request_hash !== requestHash) throw new BadRequestException('该操作编号已用于其他登记内容，请恢复原请求，不要直接重试新单');
        if (operation.intake_id == null) throw new GoneException('此申请已满24小时未提交资料，请新建申请');
        const original = await this.load(operation.intake_id, user, access);
        return this.draftResponse(original, formBase, true);
      }
    }
    {
      const property = house.shopBuildingId != null ? { houseId: IsNull(), shopBuildingId: house.shopBuildingId } : { houseId: house.id! };
      const draft = { tenantId, ...property, kind: input.kind, createdAt:Raw(column => 'NOT ' + expiredDraftSql(column.split('.').slice(0,-1).join('.'))), status: In(['waiting', 'reupload']), familyCarId: IsNull() };
      const latest = { order: { id: 'DESC' as const }, lock: { mode: 'pessimistic_write' as const } };
      const previous = input.anotherVehicle
        ? await this.repo.findOne({ ...latest, where: { ...draft, status:'waiting', submittedAt:IsNull(), transactionId:IsNull() } })
        : await this.repo.findOne({ ...latest, where: [
            { ...draft, status: 'submitted' },
            ...(input.kind === 'paid' ? [{ ...draft, status: 'approved' as const, transactionId: IsNull() }] : []),
          ] })
          ?? await this.repo.findOne({ ...latest, where: { ...draft, expiresAt: MoreThan(new Date()) } })
          ?? await this.repo.findOne({ ...latest, where: draft });
      if (previous) {
        this.checkScope(previous, access);
        // Paid-but-waiting-for-documents stays on the same registration and payment.
        await this.rememberOperation(operationKey, house.id, requestHash, previous, tenantId);
        return this.draftResponse(previous, formBase, true);
      }
    }
    const nonce = randomBytes(18).toString('base64url');
    const token = this.tokenOf(nonce);
    const berth = input.kind === 'paid' && this.cls(input.vehicleClass) === '置业泊位';
    if (berth) await this.validateGarages({tenantId, communityId: house.communityId} as VehicleIntake, 'paid', [...BERTH_TARGETS]);
    const row = await this.repo.save(this.repo.create({
      tenantId, kind: input.kind, status: 'waiting', houseId: house.id, shopBuildingId: house.shopBuildingId, communityId: house.communityId,
      houseLabel: house.label, ownerName: house.ownerName, ownerPhone: house.ownerPhone,
      plate: '', contactName: '', contactPhone: '', relation: '', files: [], vehicleClass: input.kind === 'paid' ? this.cls(input.vehicleClass) : '',
      inputSource: 'owner', dataVersion: 1, officeConfirmedVersion: null, materialHistory: [], registrationTerm: null,
      garages: berth ? [...BERTH_TARGETS] : this.cleanList(input.garages),
      garageNumbers: berth ? this.numbersForGarages([...BERTH_TARGETS],this.cleanNumbers(input.garageNumbers),'paid') : this.cleanNumbers(input.garageNumbers),
      tokenHash: this.hash(token), tokenNonce: nonce, expiresAt: new Date(Date.now() + INTAKE_TTL_MS), openedAt: null, submittedAt: null,
      reviewedBy: null, reviewedAt: null, reviewNote: '', transactionId: null, familyCarId: null, log: [],
      createdBy: user.id, updatedBy: user.id,
    }));
    row.log = [{ ...await this.entry(user, input.kind === 'family' ? '生成亲情车扫码登记' : '生成新办车牌扫码登记', `二维码有效至 ${this.hm(row.expiresAt)}`), registrationVersion: 2 } as any];
    await this.repo.save(row);
    await this.rememberOperation(operationKey, house.id, requestHash, row, tenantId);
    return this.draftResponse(row, formBase, false);
  }

  private async rememberOperation(key: string | undefined, houseId: number | null, hash: string, row: VehicleIntake, tenantId: number) {
    if (!key) return; // Old clients still receive serialized house/kind reuse.
    await this.repo.manager.query('INSERT INTO vehicle_intake_operations (tenant_id, operation_key, house_id, request_hash, intake_id) VALUES ($1, $2, $3, $4, $5)', [tenantId, key, houseId, hash, row.id]);
  }

  private async draftResponse(row: VehicleIntake, formBase: string, reused: boolean) {
    const editable = ['waiting', 'reupload'].includes(row.status);
    const token = row.tokenNonce ? this.tokenOf(row.tokenNonce) : '';
    const valid = editable && row.expiresAt.getTime() > Date.now() && !!token && this.hash(token) === row.tokenHash;
    const property = row.shopBuildingId != null ? { houseId: IsNull(), shopBuildingId: row.shopBuildingId } : { houseId: row.houseId! };
    const others = editable ? await this.repo.find({
      where: { tenantId: row.tenantId, ...property, kind: row.kind, status: In(['waiting', 'reupload']), familyCarId: IsNull() },
      order: { id: 'DESC' }, take: 21,
    }) : [];
    return {
      ...(await this.view(row)), reused,
      otherDraftIds: others.filter((draft) => draft.id !== row.id).slice(0, 20).map((draft) => draft.id),
      // Expiration never creates or rotates a token. Regeneration is a separate action.
      qrExpired: editable && !valid,
      ...(valid ? { qr: await this.qr(formBase, token, row.expiresAt) } : {}),
    };
  }

  async list(query: { status?: string; kind?: string; q?: string; houseId?: number; shopBuildingId?: number; open?: boolean; reviewList?: string; beforeId?: string; awaitingPayment?: string }, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.tenant(user);
    const scope = scopeCommunityIds(access);
    if (scope && !scope.length) return [];
    const qb = this.repo.createQueryBuilder('i').where('i.tenant_id = :tenantId', { tenantId }).andWhere('NOT ' + expiredDraftSql('i'));
    if (scope) qb.andWhere('i.community_id IN (:...scope)', { scope });
    if (query.houseId) qb.andWhere('i.house_id = :houseId', { houseId: Number(query.houseId) });
    if (query.shopBuildingId !== undefined) {
      if (query.houseId != null || !Number.isSafeInteger(query.shopBuildingId) || query.shopBuildingId <= 0)
        throw new BadRequestException('请选择有效商铺');
      qb.andWhere('i.shop_building_id = :shopBuildingId', { shopBuildingId: query.shopBuildingId });
    }
    if (query.kind) qb.andWhere('i.kind = :kind', { kind: query.kind });
    qb.leftJoinAndMapOne('i.familyReview', FamilyCar, 'family',
      "i.kind = 'family' AND i.status = 'approved' AND family.id = i.family_car_id AND family.tenant_id = i.tenant_id AND family.house_id = i.house_id")
      .select('i').addSelect(['family.id', 'family.status', 'family.managerNote', 'family.managerReviewedAt']);
    if (query.status) {
      const statusColumn = query.reviewList === '1' ? `CASE
        WHEN i.status IN ('waiting','reupload') AND (i.status = 'reupload' OR i.input_source <> 'office')
          AND i.expires_at <= CURRENT_TIMESTAMP THEN 'timeout_closed'
        WHEN family.status IN ('returned','office','upload') THEN 'submitted'
        WHEN family.status = 'manager' THEN 'manager'
        WHEN family.status = 'void' THEN 'void'
        WHEN i.kind = 'family' AND i.status = 'approved' AND family.id IS NULL THEN 'unknown'
        ELSE i.status END` : 'i.status';
      qb.andWhere(`${statusColumn} IN (:...st)`, { st: String(query.status).split(',') });
    }
    if (query.open) qb.andWhere("(i.status IN ('waiting','submitted','reupload') OR (i.status = 'approved' AND i.kind = 'paid' AND i.transaction_id IS NULL))");
    const q = (query.q || '').trim();
    if (q) {
      qb.andWhere(new Brackets((b) => {
        b.where('i.plate ILIKE :kw', { kw: `%${q.replace(/[\s·.]/g, '').toUpperCase()}%` })
          .orWhere('i.house_label ILIKE :kw2', { kw2: `%${q}%` })
          .orWhere('i.owner_name ILIKE :kw2').orWhere('i.contact_name ILIKE :kw2')
          .orWhere('i.contact_phone ILIKE :kw2').orWhere('i.owner_phone ILIKE :kw2');
      }));
    }
    if (query.awaitingPayment === '1') qb.andWhere("i.kind='paid' AND i.status='approved' AND i.transaction_id IS NULL AND NOT i.log @> CAST(:released AS jsonb)", {
      released: JSON.stringify([{ action: CANCELLED_PLATE_RELEASED }]),
    });
    const cursor = Number(query.beforeId);
    if (Number.isSafeInteger(cursor) && cursor > 0) qb.andWhere('i.id < :cursor', { cursor });
    const rows = await qb.orderBy('i.id', 'DESC').take(200).getMany();
    return Promise.all(rows.map((row) => this.view(row, false, (row as VehicleIntake & { familyReview?: FamilyCar }).familyReview ?? null)));
  }

  async get(id: number, user: AuthUser, access?: ResolvedAccess) {
    return this.view(await this.load(id, user, access), true);
  }

  /** 两期共用车库：档案所在小区不是住户所在小区，按停车目标覆盖范围取号。 */
  private async spaceCommunityIds(row: VehicleIntake, garage: 'main' | 'civil') {
    const community = await this.communityRepo.findOne({ where: { id: row.communityId!, tenantId: row.tenantId } });
    const key = garage === 'main' ? 'local:phase2_main_garage' : 'deliyun:枫桦景苑';
    const target = targetsForCommunity(community?.name ?? null).find(t => t.key === key);
    if (!target) return row.communityId ? [row.communityId] : [];
    const communities = await this.communityRepo.find({ where: { tenantId: row.tenantId, name: In(target.communities) } });
    return communities.map(c => c.id);
  }

  async parkingSpaces(id: number, user: AuthUser, access?: ResolvedAccess) {
    const row = await this.load(id, user, access);
    const rows: Array<{ id: number; garage: string; spaceNo: string; unavailableReason: string }> = [];
    for (const garage of ['main', 'civil'] as const) {
      const communityIds = await this.spaceCommunityIds(row, garage);
      if (!communityIds.length) continue;
      const spaces = await this.repo.manager.getRepository(ParkingSpace).find({ where: { tenantId: row.tenantId, communityId: In(communityIds), garage } });
      rows.push(...parkingSpaceChoices(spaces));
    }
    return { rows };
  }

  /** 付费车改「按哪类收费」（收款前） */
  /** 缴费规则分组改名时，登记单上记的分组名一起改 */
  async renameGroup(tenantId: number, from: string, to: string) {
    await this.repo.update({ tenantId, vehicleClass: from }, { vehicleClass: to });
  }

  /** Change intake workflow, not the paid pricing group. Never carry authorization across schemas. */
  async setKind(id: number, input: ChangeIntakeKindInput, user: AuthUser, access?: ResolvedAccess) {
    if (!this.inTransaction) return this.locked(id, user, access, (service) => service.setKind(id, input, user, access));
    const row = await this.load(id, user, access);
    if (input?.kind !== 'paid' && input?.kind !== 'family') throw new BadRequestException('请选择付费车或亲情车');
    if (row.shopBuildingId != null && input.kind === 'family') throw new BadRequestException('商铺登记使用付费新车流程');
    await this.assertUnlinked(row);
    if (!['waiting', 'submitted', 'reupload', 'approved'].includes(row.status)) throw new BadRequestException('登记已作废，不能转换类型');
    if (row.kind === 'family' && row.status === 'approved') throw new BadRequestException('已进入亲情车办理，请到「亲情车管理」处理原登记，不能转换');
    if (input.kind === row.kind) return this.view(row);
    const garages = input.kind === 'paid' && this.cls(input.vehicleClass) === '置业泊位'
      ? [...BERTH_TARGETS] : input.garages === undefined ? [] : this.cleanList(input.garages);
    if (input.garages !== undefined && !Array.isArray(input.garages)) throw new BadRequestException('车库必须为列表');
    await this.validateGarages(row, input.kind, garages);
    const nums = input.garages === undefined ? {} : this.numbersForGarages(garages, this.cleanNumbers(input.garageNumbers), input.kind);
    const relation = input.kind === 'family' ? String(input.relation ?? '').trim() : '';
    if (relation && (relation === '其他亲属' || relation.length > 12)) throw new BadRequestException('关系最多12字；其他亲属请写明具体关系');
    await this.restoreBoundSpaces(row, user);
    const oldKind = row.kind;
    this.revise(row, user.id, '更改登记类型');
    row.kind = input.kind;
    row.garages = garages;
    row.garageNumbers = nums;
    row.relation = relation;
    row.vehicleClass = input.kind === 'paid' ? this.cls(input.vehicleClass) : '';
    if (row.status === 'approved') row.status = 'submitted';
    row.reviewedBy = null; row.reviewedAt = null; row.reviewNote = '';
    row.updatedBy = user.id;
    row.log = [...row.log, await this.entry(user, `登记类型由${oldKind === 'paid' ? '付费车' : '亲情车'}转为${row.kind === 'paid' ? '付费车' : '亲情车'}，须重新审核`,
      [String(input.note ?? '').trim().slice(0, 500), '两类车库键不兼容，原车库及车位号不继承；未指定新车库请重新选择'].filter(Boolean).join('；'))];
    await this.repo.save(row);
    return this.view(row);
  }

  async setClass(id: number, vehicleClass: string, user: AuthUser, access?: ResolvedAccess) {
    if (!this.inTransaction) return this.locked(id, user, access, (service) => service.setClass(id, vehicleClass, user, access));
    const row = await this.load(id, user, access);
    if (row.kind !== 'paid' || row.transactionId || row.status === 'void') throw new BadRequestException('已收款或已作废，不能再改缴费规则分组');
    const cls = this.cls(vehicleClass);
    if (cls === row.vehicleClass && (cls !== '置业泊位' || isBerthPair(row.garages))) return this.view(row);
    if (cls === '置业泊位') {
      if (row.status === 'approved' && !this.canConfigureApproved(row)) throw new BadRequestException('已办结登记不能变更授权车库');
      await this.validateGarages(row, row.kind, [...BERTH_TARGETS]);
    }
    this.revisePlan(row, user, '修改计费分组');
    if (cls === '置业泊位') {
      row.garages = [...BERTH_TARGETS];
      row.garageNumbers = this.numbersForGarages(row.garages,row.garageNumbers,row.kind);
    }
    row.log = [...row.log, await this.entry(user, `缴费规则分组改为「${cls || '默认分组'}」`, row.vehicleClass ? `原为「${row.vehicleClass}」` : undefined)];
    row.vehicleClass = cls;
    row.updatedBy = user.id;
    await this.repo.save(row);
    return this.view(row);
  }

  /** 要开通的车库（付费车：停车目标 key；亲情车：phase1/phase2/main/civil + 车库号）。收款 / 审核通过前可改 */
  async setGarages(id: number, garages: unknown, garageNumbers: unknown, user: AuthUser, access?: ResolvedAccess) {
    if (!this.inTransaction) return this.locked(id, user, access, (service) => service.setGarages(id, garages, garageNumbers, user, access));
    const row = await this.load(id, user, access);
    if (row.status === 'void' || (row.kind === 'paid' && row.transactionId) || (row.status === 'approved' && !this.canConfigureApproved(row))) {
      throw new BadRequestException('已收款或已办理，不能再改车库');
    }
    const next = this.cleanList(garages);
    if (row.vehicleClass === '置业泊位' && !isBerthPair(next)) throw new BadRequestException('置业泊位须同时授权二期地面和人防车库');
    await this.validateGarages(row, row.kind, next);
    const nums = this.numbersForGarages(next, this.cleanNumbers(garageNumbers), row.kind);
    if (next.join(',') === row.garages.join(',') && JSON.stringify(nums) === JSON.stringify(row.garageNumbers)) return this.view(row);
    this.revisePlan(row, user, '修改车库及车位号');
    row.garages = next;
    row.garageNumbers = nums;
    row.updatedBy = user.id;
    await this.repo.save(row);
    return this.view(row);
  }

  private canConfigureApproved(row: VehicleIntake) {
    return row.kind === 'paid' && !row.transactionId && row.status === 'approved' &&
      [...row.log].reverse().find(e => e.action?.startsWith('资料审核通过'))?.action === '资料审核通过，待选授权';
  }

  private revisePlan(row: VehicleIntake, user: AuthUser, reason: string) {
    if (this.canConfigureApproved(row)) {
      reviseVehicleMaterial(row, this.materialSnapshot(row), user.id, reason);
      row.officeConfirmedVersion = row.dataVersion;
    } else this.revise(row, user.id, reason);
  }

  private ownerFilesRequired(row: VehicleIntake) {
    return row.kind === 'family' || this.isHomeUpload(row) || row.log.some(entry => (entry as { registrationVersion?: number }).registrationVersion === 2);
  }

  private isHomeUpload(row: VehicleIntake) {
    const event = [...(row.log ?? [])].reverse().find(e => e.action === '回家补资料' || e.action?.startsWith('登记类型由'));
    return row.kind === 'paid' && event?.action === '回家补资料';
  }

  async prepareHomeUpload(id: number, input: Record<string, unknown>, user: AuthUser, access?: ResolvedAccess) {
    if (!this.inTransaction) return this.locked(id, user, access, service => service.prepareHomeUpload(id, input, user, access), String(input?.plate || ''));
    const row = await this.load(id, user, access);
    await this.assertUnlinked(row);
    if (row.kind !== 'paid' || !['waiting','reupload'].includes(row.status)) throw new BadRequestException('仅待补资料的付费登记可先收款');
    const plate = normalizeFamilyPlate(String(input?.plate ?? ''));
    if (!isValidFamilyPlate(plate)) throw new BadRequestException('请先填写完整车牌');
    const phone = String(input.contactPhone ?? row.contactPhone ?? '').trim();
    const name = String(input.contactName ?? row.contactName ?? '').trim();
    if (phone && !PHONE.test(phone)) throw new BadRequestException('联系手机须为11位，暂时未知可留空');
    if (name.length > 50) throw new BadRequestException('联系人姓名最多50字');
    const base = this.checkFormBase(String(input.formBase ?? ''));
    const prepared = this.isHomeUpload(row);
    if (prepared && row.plate !== plate) throw new BadRequestException('扫码凭证已关联原车牌，请核对原登记');
    await this.assertNewPlate(row, plate);
    const expired = row.expiresAt.getTime() <= Date.now();
    if (!row.tokenNonce || expired || this.hash(this.tokenOf(row.tokenNonce)) !== row.tokenHash) {
      row.tokenNonce = randomBytes(18).toString('base64url');
      row.tokenHash = this.hash(this.tokenOf(row.tokenNonce));
      row.openedAt = null;
    }
    if (!prepared || expired) row.expiresAt = new Date(Math.min(Date.now() + INTAKE_TTL_MS, discardDeadline(row)));
    if (row.plate !== plate || name !== row.contactName || phone !== row.contactPhone) this.revise(row, user.id, '保存待补登记资料');
    Object.assign(row, {plate, contactName:name, contactPhone:phone, updatedBy:user.id});
    if (!prepared) row.log = [...row.log, await this.entry(user, '回家补资料', plate)];
    await this.repo.save(row);
    return { ...(await this.view(row, true)), qr: await this.qr(base, this.tokenOf(row.tokenNonce!), row.expiresAt) };
  }

  /** 再次显示当前二维码（刷新页面后 / 业主想再拍一次）：同一个码，没过期就一直有效 */
  async showQr(id: number, formBase: string, user: AuthUser, access?: ResolvedAccess) {
    const row = await this.load(id, user, access);
    if (!['waiting', 'reupload'].includes(row.status)) throw new BadRequestException('业主已提交或已办理，不需要再扫码');
    if (!row.tokenNonce || row.expiresAt.getTime() <= Date.now()) throw new GoneException('二维码已过期，请点「重新生成二维码」');
    const token = this.tokenOf(row.tokenNonce);
    if (this.hash(token) !== row.tokenHash) throw new GoneException('二维码已失效，请点「重新生成二维码」');
    return { ...(await this.view(row)), qr: await this.qr(this.checkFormBase(formBase), token, row.expiresAt) };
  }

  /** 换新码：旧码立即失效，新码 1 小时有效（二维码过期了、或怕旧码被别人拿到时用） */
  async regenerate(id: number, formBase: string, user: AuthUser, access?: ResolvedAccess, resume = false) {
    if (!this.inTransaction) return this.locked(id, user, access, (service) => service.regenerate(id, formBase, user, access, resume));
    const row = await this.load(id, user, access);
    if (resume) {
      if (!['waiting', 'reupload'].includes(row.status)) throw new BadRequestException('资料已提交或登记已结束，请刷新登记状态');
      if (row.expiresAt.getTime() > Date.now()) return this.showQr(id, formBase, user, access);
    }
    if (!['waiting', 'reupload', 'submitted'].includes(row.status)) throw new BadRequestException('这条登记已审核完成，不能再生成二维码');
    const base = this.checkFormBase(formBase);
    row.tokenNonce = randomBytes(18).toString('base64url');
    const token = this.tokenOf(row.tokenNonce);
    row.tokenHash = this.hash(token);
    row.expiresAt = new Date(Math.min(Date.now() + INTAKE_TTL_MS, discardDeadline(row)));
    row.openedAt = null;
    if (row.status === 'submitted') row.status = 'reupload';
    row.updatedBy = user.id;
    row.log = [...row.log, await this.entry(user, resume ? '重新启用原登记二维码' : '重新生成二维码（旧码作废）', `有效至 ${this.hm(row.expiresAt)}`)];
    await this.repo.save(row);
    return { ...(await this.view(row)), qr: await this.qr(base, token, row.expiresAt) };
  }

  async releaseReversed(id: number, parkingChecked: boolean, user: AuthUser, access?: ResolvedAccess) {
    if (!access) throw new ForbiddenException('缺少登记数据范围');
    if (!this.inTransaction) return this.locked(id, user, access, service => service.releaseReversed(id, parkingChecked, user, access));
    const row = await this.load(id, user, access);
    if (row.status === 'void' && row.log.some(event => event.action === REVERSED_INTAKE_RELEASED)) return this.view(row, true);
    if (parkingChecked !== true) throw new BadRequestException('请先核对原车库，确认车牌未入库');
    const txn = await this.linkedTransaction(row);
    if (!this.canReleaseReversed(row, txn)) throw new BadRequestException('原登记未满足已红冲、未自动入库的重办条件');
    const original = txn!;
    const reversal = await this.txnRepo.findOne({ where: { tenantId: row.tenantId,
      txnNo: String(original.snapshot.reversedByTxnNo), targetType: 'parking_reversal', targetId: original.id,
      serviceType: BusinessServiceType.PARKING_MONTHLY, status: BusinessTransactionStatus.REFUNDED, amountCents: -original.amountCents } });
    if (!reversal) throw new BadRequestException('没有找到足额红冲流水，请核对原收款');
    const plate = normalizeFamilyPlate(row.plate);
    await this.repo.manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`vehicle-intake:${row.tenantId}:${plate}`]);
    await lockVehicleRegistration(this.repo.manager, row.tenantId, plate);
    await this.assertNoCreatedFamily(row);
    const vehicle = await this.repo.manager.getRepository(ParkingVehicle).createQueryBuilder('v')
      .where(`v.tenant_id = :tenantId AND ${normalizedPlateSql('v.plate_no')} = :plate`, { tenantId: row.tenantId, plate }).getOne();
    if (vehicle) throw new BadRequestException('已找到车辆档案，请按原车核对并续费');
    const steps = (original.snapshot.execution as { steps?: Array<{ operationId?: number | null }> } | undefined)?.steps ?? [];
    const operationIds = [...new Set(steps.map(step => step.operationId).filter((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0))];
    const operationPrefix = `biz:${original.txnNo.replace(/[\\%_]/g, value => '\\' + value)}`;
    // A failed download can replace a successful add operation in the execution snapshot.
    const operations = await this.repo.manager.getRepository(ParkingOperation).find({ where: [
      { tenantId: row.tenantId, id: In(operationIds) },
      { tenantId: row.tenantId, idempotencyKey: Like(`${operationPrefix}:register:%`) },
      { tenantId: row.tenantId, idempotencyKey: Like(`${operationPrefix}:register-download:%`) },
    ], lock: { mode: 'pessimistic_write' } });
    if (operationIds.some(id => !operations.some(op => op.id === id)) || operations.some(op => op.status !== 'failed' && op.status !== 'cancelled'))
      throw new BadRequestException('原停车任务可能已执行或仍在运行，请先核对停车系统');
    await this.restoreBoundSpaces(row, user, { reversed: true });
    row.status = 'void';
    row.expiresAt = new Date(Math.min(row.expiresAt.getTime(), Date.now()));
    row.updatedBy = user.id;
    row.log = [...row.log, await this.entry(user, REVERSED_INTAKE_RELEASED, `经办人确认未入库。原收款 ${original.txnNo}，红冲 ${reversal.txnNo}`)];
    await this.repo.save(row);
    await releaseVehicleRegistration(this.repo.manager, row.tenantId, 'intake', row.id);
    return this.view(row, true);
  }

  private canReleaseReversed(row: VehicleIntake, txn: BusinessTransaction | null) {
    if (row.kind !== 'paid' || row.status !== 'approved' || row.familyCarId || !isValidFamilyPlate(normalizeFamilyPlate(row.plate)) ||
      !txn || txn.id !== row.transactionId || txn.targetType !== 'vehicle_intake' || txn.targetId !== row.id ||
      txn.serviceType !== BusinessServiceType.PARKING_MONTHLY || txn.status !== BusinessTransactionStatus.PAID ||
      txn.amountCents <= 0 || typeof txn.snapshot?.reversedByTxnNo !== 'string' || !txn.snapshot.reversedByTxnNo) return false;
    const execution = txn.snapshot.execution as { manualDone?: unknown; steps?: Array<{ key?: string; status?: string }> } | undefined;
    return (txn.externalSyncStatus === 'rejected' || (txn.externalSyncStatus === 'synced' && !!execution?.manualDone)) &&
      !(execution?.steps ?? []).some(step => step.key !== 'registration:check' && step.status === 'done');
  }

  private isUntouchedDraft(row: VehicleIntake) {
    return row.status === 'waiting' && row.dataVersion === 1 && !row.plate && !row.contactName && !row.contactPhone &&
      !row.relation && !row.openedAt && !row.submittedAt && !row.reviewedAt && !row.transactionId && !row.familyCarId &&
      !row.officeConfirmedVersion && !row.registrationTerm && !row.files?.length && !row.materialHistory?.length &&
      !row.garages?.length && !Object.keys(row.garageNumbers ?? {}).length &&
      row.vehicleClass === (row.kind === 'paid' ? this.cls(undefined) : '') &&
      row.log?.filter(entry => entry.action !== DUPLICATE_NOTICE).length === 1 && ['生成新办车牌扫码登记', '生成亲情车扫码登记'].includes(row.log[0].action);
  }

  async resumeOriginal(id: number, originalId: number, plate: string, user: AuthUser, access?: ResolvedAccess): Promise<{ id: number }> {
    if (!this.inTransaction) return this.locked(id, user, access, service => service.resumeOriginal(id, originalId, plate, user, access));
    const draft = await this.load(id, user, access);
    const note = `继续原登记 #${originalId}，撤销重复空单`;
    const replay = draft.status === 'void' && draft.log?.some(entry => entry.action === '作废' && entry.note === note);
    if (draft.createdBy !== user.id || (!replay && !this.isUntouchedDraft(draft)))
      throw new BadRequestException('本单已有办理资料或由其他经办人创建，请保留本单并查看原登记');
    const normalized = normalizeFamilyPlate(String(plate ?? ''));
    if (id === originalId || !isValidFamilyPlate(normalized)) throw new BadRequestException('请核对原登记车牌');
    const original = await this.repo.findOne({ where: { id: originalId, tenantId: draft.tenantId }, lock: { mode: 'pessimistic_write' } });
    if (!original || original.kind !== draft.kind || original.houseId !== draft.houseId || original.shopBuildingId !== draft.shopBuildingId ||
      normalizeFamilyPlate(original.plate) !== normalized || original.familyCarId ||
      !(['waiting', 'reupload', 'submitted'].includes(original.status) || (original.kind === 'paid' && original.status === 'approved' && !original.transactionId)))
      throw new BadRequestException('原登记或办理状态已变化，请重新核对');
    this.checkScope(original, access);
    this.assertDraftAvailable(original);
    if (!replay) await this.review(id, { decision: 'void', note, expectedVersion: draft.dataVersion }, user, access);
    return { id: original.id };
  }

  async review(id: number, input: ReviewIntakeInput, user: AuthUser, access?: ResolvedAccess) {
    if (!this.inTransaction) return this.locked(id, user, access, (service) => service.review(id, input, user, access), input?.decision === 'approve' ? input.plate ?? '' : undefined);
    const row = await this.load(id, user, access);
    if (!['approve', 'reupload', 'void'].includes(input?.decision)) throw new BadRequestException('审核决定无效');
    if (input.expectedVersion !== undefined && input.expectedVersion !== (row.dataVersion ?? 0)) throw new BadRequestException('登记资料已更新，请刷新后重新审核');
    const note = (input.note || '').trim().slice(0, 500);
    if (input.decision === 'void') {
      if (row.status === 'void') return this.view(row);
      if (row.familyCarId || (row.status === 'approved' && row.kind === 'family')) throw new BadRequestException('已进入亲情车办理，请到「亲情车管理」处理原登记；已开通车辆到「车辆管理」注销车辆');
      if (row.status === 'approved' && row.transactionId) throw new BadRequestException('已审核并收款，不能在登记审核撤销；请在「待处理」按原收款流水核对执行及退款，已入库车辆到「车辆管理」注销车辆');
      await this.assertVoidablePayment(row);
      if (!note) throw new BadRequestException('作废请写原因');
      await this.restoreBoundSpaces(row, user);
      row.status = 'void';
      row.expiresAt = new Date(Math.min(row.expiresAt.getTime(), Date.now()));
      row.log = [...row.log, await this.entry(user, '作废', note)];
      row.updatedBy = user.id;
      await this.repo.save(row);
      if (!row.transactionId) await releaseVehicleRegistration(this.repo.manager, row.tenantId, 'intake', row.id);
      await this.onVoid(row, note, user);
      return this.view(row);
    }
    if (input.decision === 'reupload') {
      if (!['submitted', 'reupload'].includes(row.status)) throw new BadRequestException('业主还没有提交，不需要退回');
      if (!note) throw new BadRequestException('请写明要业主补什么');
      await this.restoreBoundSpaces(row, user);
      row.status = 'reupload';
      row.officeConfirmedVersion = null;
      row.reviewedBy = null; row.reviewedAt = null;
      row.reviewNote = note;
      // 原二维码没过期就继续能用；过期了请前台重新生成
      row.log = [...row.log, await this.entry(user, '退回让业主重新上传', note)];
      row.updatedBy = user.id;
      await this.repo.save(row);
      return this.view(row);
    }
    // 通过
    if (row.status !== 'submitted' && row.status !== 'reupload') throw new BadRequestException(row.status === 'approved' ? '已经审核通过了' : '业主还没有提交资料');
    if (this.isHomeUpload(row) && row.status !== 'submitted') throw new BadRequestException('请等待住户重新提交资料');
    if (row.kind === 'family' && !row.files.length && !this.localAttachmentsOptional(row)) throw new BadRequestException('亲情车仍需关系证明资料，不能通过');
    if (!row.files.length && !this.localAttachmentsOptional(row)) throw new BadRequestException('还没有资料，不能通过');
    const before = this.materialSnapshot(row);
    // 办公室可以更正业主填错的车牌、电话
    if (input.plate !== undefined) {
      const plate = normalizeFamilyPlate(input.plate);
      if (plate !== row.plate && row.transactionId) throw new BadRequestException('已有收款关联，不能直接更换车牌，请先核对原流水');
      row.plate = plate;
    }
    if (input.contactName !== undefined) row.contactName = input.contactName.trim().slice(0, 50);
    if (input.contactPhone !== undefined) row.contactPhone = input.contactPhone.trim().slice(0, 30);
    if (input.relation !== undefined) row.relation = input.relation.trim();
    if (row.transactionId && this.isHomeUpload(row)) {
      if (input.garages && [...this.cleanList(input.garages)].sort().join('|') !== [...row.garages].sort().join('|')) throw new BadRequestException('已收款，不能变更车库');
      if (input.garageNumbers && Object.entries(this.cleanNumbers(input.garageNumbers)).some(([k,v]) => row.garageNumbers[k] !== v)) throw new BadRequestException('已收款，不能变更车位号');
      input = { ...input, garages: undefined, garageNumbers: undefined };
    }
    const materialsOnly = input.materialsOnly === true && row.kind === 'paid' && !row.transactionId;
    if (row.kind === 'family' && input.registrationTerm !== undefined) row.registrationTerm = normalizeRegistrationTerm(input.registrationTerm);
    if (input.garages) row.garages = this.cleanList(input.garages);
    if (input.garageNumbers) row.garageNumbers = this.cleanNumbers(input.garageNumbers);
    if (!isValidFamilyPlate(row.plate)) throw new BadRequestException('车牌格式不正确，例如 豫GQ3N07');
    if (!PHONE.test(row.contactPhone)) throw new BadRequestException('请补全 11 位手机号');
    await this.validateGarages(row, row.kind, row.garages);
    if (!materialsOnly && row.kind === 'paid' && !row.garages.length) throw new BadRequestException('请选择付费车车库后重新审核');
    if (row.kind === 'paid') {
      await this.assertNewPlate(row, row.plate);
      if (row.garages.includes('deliyun:枫桦景苑') && !row.garages.some(g => g === 'local:phase2_parking' || g === 'local:phase2_main_garage')) throw new BadRequestException('人防车库须同时选择二期地面入口');
      // 历史已收款待资料单的通道已锁定，不强迫补选车位或追溯占位。
      if (!materialsOnly && !row.transactionId) await this.bindSpaces(row, user);
    }

    if (JSON.stringify(before) !== JSON.stringify(this.materialSnapshot(row))) reviseVehicleMaterial(row, before, user.id, '办公室审核时更正资料');
    await claimVehicleRegistration(this.repo.manager, { tenantId: row.tenantId, plate: row.plate, intakeId: row.id });
    if (row.kind === 'family') {
      if (row.houseId == null) throw new BadRequestException('亲情车登记缺少住户房号');
      await this.assertUnlinked(row);
      if (!row.relation || row.relation === '其他亲属' || row.relation.length > 12) throw new BadRequestException('请选择车主与业主的关系；其他亲属请写明具体关系');
      await this.validateGarages(row, row.kind, row.garages);
      if (!row.garages.length) throw new BadRequestException('请选择亲情车车库');
      row.garageNumbers = this.numbersForGarages(row.garages, row.garageNumbers, row.kind);
      // 业主填「其他」时写的是自由文字（如 表哥），亲情车档案按「其他亲属」归类，原话记进备注
      const listed = (FAMILY_RELATIONS as readonly string[]).includes(row.relation);
      if (!input.duplicateCheckQueryId) throw new BadRequestException('亲情车通过前要先在旧停车库查重');
      const car = await this.familyCars.createFromIntake({
        houseId: row.houseId, plate: row.plate, duplicateCheckQueryId: Number(input.duplicateCheckQueryId),
        // 扫码页不再要求填车主姓名：没填就记为「业主某某的某某」，办公室可在审核时补
        carOwnerName: row.contactName || `${row.ownerName || '业主'}的${row.relation}`.slice(0, 50),
        carOwnerPhone: row.contactPhone, relation: listed ? row.relation : '其他亲属',
        garages: row.garages, garageNumbers: row.garageNumbers,
        registrationTerm: row.registrationTerm ?? undefined,
        remark: `收银台扫码登记 #${row.id}${listed ? '' : ` · 关系：${row.relation}`}`.slice(0, 200),
      }, row.files.map((f) => ({ ...f, source: this.localAttachmentsOptional(row) ? 'office' as const : (f.source ?? 'owner') })), note || '收银台已审核登记资料', user, access,
        { manager: this.repo.manager, intakeId: row.id, afterCommit: this.afterCommit }, this.localAttachmentsOptional(row));
      row.familyCarId = (car as { id: number }).id;
    }
    row.status = 'approved';
    row.officeConfirmedVersion = row.dataVersion ?? 0;
    row.reviewedBy = user.id;
    row.reviewedAt = new Date();
    row.reviewNote = note;
    row.expiresAt = new Date(Math.min(row.expiresAt.getTime(), Date.now()));
    row.log = [...row.log, await this.entry(user, row.kind === 'family' ? '资料审核通过，转亲情车登记（待物业经理审核）' : materialsOnly ? '资料审核通过，待选授权' : '资料审核通过', note || undefined)];
    row.updatedBy = user.id;
    await this.repo.save(row);
    if (row.kind === 'paid') {
      await this.tagPlate(row, user).catch((e) => this.logger.warn(`车牌分类保存失败：${e?.message || e}`));
      await this.releasePayment(row, user);
    }
    return this.view(row);
  }

  private materialSnapshot(row: VehicleIntake): Record<string, unknown> {
    return { kind: row.kind, plate: row.plate, contactName: row.contactName, contactPhone: row.contactPhone,
      relation: row.relation, vehicleClass: row.vehicleClass, garages: row.garages, garageNumbers: row.garageNumbers,
      registrationTerm: row.registrationTerm, inputSource: row.inputSource, files: row.files,
      reviewedBy: row.reviewedBy, reviewedAt: row.reviewedAt, reviewNote: row.reviewNote };
  }

  private revise(row: VehicleIntake, actorId: number | null, reason: string) {
    reviseVehicleMaterial(row, this.materialSnapshot(row), actorId, reason);
    row.reviewedBy = null; row.reviewedAt = null; row.reviewNote = '';
    if (row.status === 'approved') row.status = 'submitted';
  }

  /** Authenticated office input. Never impersonates the bearer-token owner endpoint. */
  async saveOffice(id: number, input: OfficeIntakeInput, files: Express.Multer.File[] | undefined, user: AuthUser, access?: ResolvedAccess) {
    if (!this.inTransaction) return this.locked(id, user, access, service => service.saveOffice(id, input, files, user, access), input?.plate ?? '');
    const row = await this.load(id, user, access);
    if (!input || !/^[A-Za-z0-9_-]{16,100}$/.test(input.operationKey || '')) throw new BadRequestException('请提供办公室保存操作编号');
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 || typeof input.confirm !== 'boolean') throw new BadRequestException('资料版本或确认状态无效，请刷新登记');
    const list = files ?? [];
    if (list.length > 10 || list.some(file => file.size > 20 * 1024 * 1024)) throw new BadRequestException('每次最多上传 10 份，每份不超过 20MB');
    const types = list.map(file => detectUploadContentType(file.buffer));
    if (types.some(type => !type || (!type.startsWith('image/') && type !== 'application/pdf'))) throw new BadRequestException('只支持照片或 PDF');
    const requestHash = this.hash(JSON.stringify({ officeId: id, input, files: list.map(file => ({ name: file.originalname, sha256: createHash('sha256').update(file.buffer).digest('hex') })) }));
    const operations = await this.repo.manager.query(`SELECT house_id, request_hash, intake_id FROM vehicle_intake_operations WHERE tenant_id = $1 AND operation_key = $2
        UNION ALL SELECT house_id, request_hash, NULL AS intake_id FROM expired_vehicle_intake_operations WHERE tenant_id = $1 AND operation_key = $2`, [row.tenantId, input.operationKey]);
    if (operations.length) {
      if (operations[0].intake_id !== id || operations[0].request_hash !== requestHash) throw new BadRequestException('该操作编号已用于其他登记内容，请核对原操作');
      return this.view(row, true);
    }
    if (input.expectedVersion !== (row.dataVersion ?? 0)) throw new BadRequestException('登记资料已更新，请刷新后核对，未覆盖他人修改');
    if (!['waiting', 'reupload', 'submitted', 'approved'].includes(row.status) || row.familyCarId) throw new BadRequestException('已经进入办理或已作废，不能修改原登记');
    await this.assertNoCreatedFamily(row, this.repo.manager);
    const text = (value: unknown, fallback: string, max: number) => value === undefined ? fallback : String(value).trim().slice(0, max);
    const plate = input.plate === undefined ? row.plate : normalizeFamilyPlate(String(input.plate));
    const contactName = text(input.contactName, row.contactName, 50);
    const contactPhone = text(input.contactPhone, row.contactPhone, 30);
    const relation = row.kind === 'family' ? text(input.relation, row.relation, 20) : '';
    if ((plate && !isValidFamilyPlate(plate)) || (!plate && (row.plate || input.confirm))) throw new BadRequestException('请填写正确车牌，例如 豫GQ3N07');
    if ((contactPhone && !PHONE.test(contactPhone)) || (input.confirm && !contactPhone)) throw new BadRequestException('请填写 11 位手机号');
    if (row.kind === 'family' && ((input.confirm && !relation) || relation === '其他亲属' || relation.length > 12)) throw new BadRequestException('请写明车主与业主的具体关系，最多12字');
    if (input.garages !== undefined && !Array.isArray(input.garages)) throw new BadRequestException('车库必须为列表');
    const garages = row.kind === 'paid' && input.vehicleClass?.trim() === '置业泊位' && row.vehicleClass !== '置业泊位'
      ? [...BERTH_TARGETS] : input.garages === undefined ? row.garages : this.cleanList(input.garages);
    await this.validateGarages(row, row.kind, garages);
    const garageNumbers = this.numbersForGarages(garages, input.garageNumbers === undefined ? row.garageNumbers : this.cleanNumbers(input.garageNumbers), row.kind);
    const vehicleClass = row.kind === 'paid' ? (input.vehicleClass === undefined ? row.vehicleClass : this.cls(input.vehicleClass)) : '';
    if (vehicleClass === '置业泊位' && !isBerthPair(garages)) throw new BadRequestException('置业泊位须同时授权二期地面和人防车库');
    const registrationTerm = input.registrationTerm === undefined ? row.registrationTerm : normalizeRegistrationTerm(input.registrationTerm);
    if (row.transactionId && JSON.stringify({ plate, garages, garageNumbers, vehicleClass, registrationTerm }) !== JSON.stringify({ plate: row.plate, garages: row.garages, garageNumbers: row.garageNumbers, vehicleClass: row.vehicleClass, registrationTerm: row.registrationTerm })) throw new BadRequestException('已收款，不能修改车牌、车库、期限或计费分组，请核对原流水');
    const indexes = input.keepFileIndexes ?? row.files.map((_, index) => index);
    if (!Array.isArray(indexes) || new Set(indexes).size !== indexes.length || indexes.some(index => !Number.isInteger(index) || index < 0 || index >= row.files.length)) throw new BadRequestException('保留资料列表无效，请刷新后重试');
    const kept = indexes.map(index => row.files[index]);
    if (kept.length + list.length > 10) throw new BadRequestException('资料最多10份');
    if (input.confirm && (!kept.length && !list.length)) throw new BadRequestException('请先上传资料再确认');
    if (input.confirm && !garages.length) throw new BadRequestException('请先选择车库再确认');
    if (plate) await claimVehicleRegistration(this.repo.manager, { tenantId: row.tenantId, plate, intakeId: row.id });
    const added: VehicleIntakeFile[] = [];
    for (let index = 0; index < list.length; index++) {
      const put = await this.storage.putBuffer(list[index].buffer, types[index]!, 'vehicle-intakes', list[index].originalname);
      added.push({ objectKey: put.objectKey, fileName: list[index].originalname.slice(0, 255), contentType: types[index]!, source: 'office', uploadedAt: new Date().toISOString() });
    }
    // 已收款后只允许更正联系人等非执行字段；执行依据变化仍必须走原流水核对，不在这里改。
    const executionChanged = JSON.stringify({ plate, garages, garageNumbers, vehicleClass, registrationTerm }) !== JSON.stringify({ plate: row.plate, garages: row.garages, garageNumbers: row.garageNumbers, vehicleClass: row.vehicleClass, registrationTerm: row.registrationTerm });
    if (row.transactionId && executionChanged) throw new BadRequestException('已收款，不能修改车牌、车库、期限或计费分组，请核对原流水');
    // 任何资料变化都生成新版本并让原确认失效；只改非执行字段时保留收款与执行依据。
    const materialChanged = executionChanged || contactName !== row.contactName || contactPhone !== row.contactPhone
      || (row.kind === 'family' && relation !== row.relation)
      || JSON.stringify(indexes) !== JSON.stringify(row.files.map((_, index) => index)) || list.length > 0;
    if (materialChanged) this.revise(row, user.id, input.confirm ? '办公室填写并确认资料' : '办公室保存资料');
    Object.assign(row, { plate, contactName, contactPhone, relation, garages, garageNumbers, vehicleClass, registrationTerm,
      files: [...kept, ...added], inputSource: 'office', status: input.confirm ? 'submitted' : 'waiting', submittedAt: input.confirm ? new Date() : null, updatedBy: user.id });
    if (input.confirm) row.officeConfirmedVersion = row.dataVersion ?? 0;
    row.log = [...row.log, await this.entry(user, input.confirm ? '办公室填写并确认资料' : '办公室保存资料草稿', `资料版本 ${row.dataVersion}；新增办公室资料 ${added.length} 份；尚未审批、未创建旧库写任务`)];
    await this.repo.save(row);
    await this.rememberOperation(input.operationKey, row.houseId, requestHash, row, row.tenantId);
    return this.view(row, true);
  }

  // ---------------- 与收款流水衔接（付费车） ----------------

  /** Validation only without a manager; money creation must use withPaymentTransaction. */
  async claimForPayment(intakeId: number, houseId: number | null | undefined, user: AuthUser, manager?: EntityManager, access?: ResolvedAccess, shopBuildingId?: number) {
    const tenantId = this.tenant(user);
    const repo = manager ? manager.getRepository(VehicleIntake) : this.repo;
    const row = await repo.findOne({ where: { id: intakeId, tenantId }, ...(manager ? { lock: { mode: 'pessimistic_write' as const } } : {}) });
    if (!row || row.kind !== 'paid') throw new BadRequestException('新办付费车登记不存在或已转为亲情车，请刷新后重新选择');
    this.checkScope(row, access);
    await this.assertNoCreatedFamily(row, repo.manager);
    if (row.shopBuildingId != null) {
      if (houseId != null || shopBuildingId !== row.shopBuildingId) throw new BadRequestException('收款商铺与原登记不一致');
      const shop = await this.resolveShop(shopBuildingId, tenantId, access);
      if (shop.communityId !== row.communityId) throw new BadRequestException('原登记的商铺所属小区已变更，请核对');
    } else if (!houseId || row.houseId !== houseId || shopBuildingId != null) throw new BadRequestException('新办车牌登记不属于这一户');
    if (!['waiting', 'submitted', 'reupload', 'approved'].includes(row.status)) throw new BadRequestException('这条新办车牌登记已作废');
    if (row.log.some(entry => (entry as any).registrationVersion === 2) && row.status !== 'approved' && !this.isHomeUpload(row)) throw new BadRequestException('新车登记须先提交资料、选择车库编号并审核通过，才能收款');
    const txns = manager ? manager.getRepository(BusinessTransaction) : this.txnRepo;
    if (row.transactionId || row.familyCarId || await txns.findOne({ where: { tenantId, targetType: 'vehicle_intake', targetId: row.id } })) throw new BadRequestException('这辆新车已关联办理或收款流水，请到「待处理」按原流水核对，不可重复收款');
    if (manager && normalizeFamilyPlate(row.plate)) await claimVehicleRegistration(manager, { tenantId, plate: row.plate, intakeId: row.id });
    if (this.isHomeUpload(row) && ['waiting','reupload'].includes(row.status) && row.expiresAt.getTime() <= Date.now()) throw new BadRequestException('请先更新回家补资料二维码');
    return { row, verifyGarages: this.canConfigureApproved(row) || this.isHomeUpload(row), approved: row.status === 'approved', plate: row.plate, homeUpload: this.isHomeUpload(row) };
  }

  async attachPayment(row: VehicleIntake, txn: BusinessTransaction, user: AuthUser, manager?: EntityManager) {
    if (!this.inTransaction && !manager) return this.locked(row.id, user, undefined, (service) => service.attachPayment(row, txn, user, service.repo.manager));
    const repo = manager ? manager.getRepository(VehicleIntake) : this.repo;
    // Never persist the pre-payment stale entity: conversion/void may have won the lock.
    row = (await repo.findOne({ where: { id: row.id, tenantId: this.tenant(user) }, lock: { mode: 'pessimistic_write' } }))!;
    if (!row || row.kind !== 'paid' || row.familyCarId || row.status === 'void' || row.transactionId) throw new BadRequestException('登记状态已改变或已收款，请刷新后核对原流水');
    if (row.log.some(entry => (entry as any).registrationVersion === 2) && row.status !== 'approved' && !this.isHomeUpload(row)) throw new BadRequestException('新车登记尚未审核通过，不能关联收款流水');
    if (txn.tenantId !== row.tenantId) throw new BadRequestException('收款流水不属于当前物业公司');
    await this.assertNoCreatedFamily(row, repo.manager);
    if (normalizeFamilyPlate(row.plate)) await claimVehicleRegistration(repo.manager, { tenantId: row.tenantId, plate: row.plate, intakeId: row.id });
    if (this.canConfigureApproved(row) || (this.isHomeUpload(row) && row.status !== 'approved')) {
      if (!row.garages.length) throw new BadRequestException('请先选择车库');
      // The cashier can quote a default class without a separate class-selection request.
      const quote = txn.snapshot?.estimate as { vehicleClass?: string | null } | undefined;
      const vehicleClass = row.vehicleClass || this.cls(quote?.vehicleClass);
      if (!vehicleClass) throw new BadRequestException('请先选择车辆类别');
      if (row.garages.includes('deliyun:枫桦景苑') && !row.garages.some(g => g === 'local:phase2_parking' || g === 'local:phase2_main_garage')) throw new BadRequestException('人防车库须同时选择二期地面入口');
      await this.bindSpaces(row, user, repo.manager);
      if (!row.vehicleClass) {
        row.vehicleClass = vehicleClass;
        row.log = [...row.log, await this.entry(user, '收款确认车辆类别', vehicleClass)];
      }
    }
    row.transactionId = txn.id;
    const systems = ((txn.snapshot?.parking as { systems?: Array<{ label?: string }> } | undefined)?.systems ?? []).map((s) => s.label).filter(Boolean);
    if (systems.length) row.log = [...row.log, await this.entry(user, '收款开通车库', systems.join('、'))];
    row.log = [...row.log, await this.entry(user, `已收款 ¥${(txn.amountCents / 100).toFixed(2)}`,
      txn.externalSyncStatus === 'awaiting_docs' ? '资料未齐，收款挂「待处理」，业主提交并审核通过后自动办理' : `流水 ${txn.txnNo}`)];
    row.updatedBy = user.id;
    await repo.save(row);
  }

  /** 物业经理通过非标准金额后：资料还没过的继续等资料 */
  async isApproved(intakeId: number, tenantId: number) {
    const row = await this.repo.findOne({ where: { id: intakeId, tenantId } });
    return row?.status === 'approved';
  }

  /** Current material version of an intake, for binding manager approvals and quotes. */
  async dataVersionOf(intakeId: number, tenantId: number) {
    const row = await this.repo.findOne({ where: { id: intakeId, tenantId }, select: ['id', 'dataVersion'] as never });
    return row ? (row.dataVersion ?? 0) : null;
  }

  /** 资料通过 → 已收款且在等资料的流水进入执行 */
  private async releasePayment(row: VehicleIntake, user: AuthUser) {
    if (!row.transactionId) return;
    const txn = await this.txnRepo.findOne({ where: { id: row.transactionId, tenantId: row.tenantId } });
    if (!txn) return;
    if (this.isHomeUpload(row) && txn.externalSyncStatus === 'review') {
      // A deferred manual quote cannot be approved until the office has verified this plate and the frozen garage selection.
      const intake = txn.snapshot?.intake as {id?: number; plate?: string} | undefined;
      if (intake?.id !== row.id || intake.plate !== row.plate) throw new BadRequestException('原流水与登记车牌不符，请核对');
      await this.txnRepo.update({id:txn.id, tenantId:row.tenantId, externalSyncStatus:'review'}, {snapshot:{...txn.snapshot,intake:{...intake,dataVersion:row.dataVersion ?? 0}} as never});
      return;
    }
    if (txn.externalSyncStatus !== 'awaiting_docs') return;
    // 经理按某一版资料审批了非标准金额：资料变更后原审批失效，转人工重新核对，不静默执行。
    const review = txn.snapshot?.review as { decision?: string; manualAmountCents?: unknown; approvedIntakeVersion?: number } | undefined;
    if (review?.decision === 'approved' && review.manualAmountCents !== undefined
      && review.approvedIntakeVersion !== undefined && (row.dataVersion ?? 0) > review.approvedIntakeVersion) {
      const execution = { ...((txn.snapshot?.execution as object) || {}), lastError: '登记资料在经理审批后已更新，原非标准金额审批失效；请在「待处理」重新核对资料和金额' };
      await this.txnRepo.update({ id: txn.id, tenantId: row.tenantId }, { externalSyncStatus: 'manual', snapshot: { ...(txn.snapshot || {}), execution } as never, updatedBy: user.id });
      await this.logRepo.save(this.logRepo.create({ tenantId: row.tenantId, transactionId: txn.id, action: 'docs_approval_version_stale',
        detail: { intakeId: row.id, approvedIntakeVersion: review.approvedIntakeVersion, currentVersion: row.dataVersion ?? 0 }, createdBy: user.id, updatedBy: user.id }));
      return;
    }
    await claimVehicleRegistration(this.repo.manager, { tenantId: row.tenantId, plate: row.plate, intakeId: row.id });
    const exec = this.execution.initialFor(BusinessServiceType.PARKING_MONTHLY);
    const snapshot = {
      ...(txn.snapshot || {}),
      vehicle: { ...((txn.snapshot?.vehicle as object) || {}), plateNo: row.plate },
      parking: { ...((txn.snapshot?.parking as object) || {}), plate: row.plate },
      ...(exec.execution ? { execution: exec.execution } : {}),
    };
    const done = await this.txnRepo.createQueryBuilder().update(BusinessTransaction)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .set({ externalSyncStatus: exec.status, snapshot: snapshot as any, updatedBy: user.id })
      .where('id = :id AND external_sync_status = :st', { id: txn.id, st: 'awaiting_docs' }).execute();
    if (!done.affected) return;
    await this.logRepo.save(this.logRepo.create({ tenantId: row.tenantId, transactionId: txn.id, action: 'docs_approved', detail: { intakeId: row.id, plate: row.plate }, createdBy: user.id, updatedBy: user.id }));
    if (exec.status === 'queued') {
      if (this.afterCommit) this.afterCommit.push(() => this.execution.kick(txn.id));
      else this.execution.kick(txn.id);
    }
  }

  /** 作废时已收的款转人工（退款或重办），不静默丢掉 */
  private async onVoid(row: VehicleIntake, note: string, user: AuthUser) {
    if (!row.transactionId) return;
    const txn = await this.txnRepo.findOne({ where: { id: row.transactionId, tenantId: row.tenantId } });
    if (!txn || !['awaiting_docs', 'review'].includes(txn.externalSyncStatus)) return;
    const execution = { ...((txn.snapshot?.execution as object) || {}), lastError: `新办车牌登记已作废：${note}；原收款保留、未自动退款，请在「待处理」按原流水联系财务核对退款或重办` };
    await this.txnRepo.update({ id: txn.id, tenantId: row.tenantId }, { externalSyncStatus: 'manual', snapshot: { ...(txn.snapshot || {}), execution } as never, updatedBy: user.id });
    await this.logRepo.save(this.logRepo.create({ tenantId: row.tenantId, transactionId: txn.id, action: 'docs_voided', detail: { intakeId: row.id, note, amountCents: txn.amountCents, paymentStatus: txn.status, refundPerformed: false }, createdBy: user.id, updatedBy: user.id }));
  }

  // ---------------- 业主手机（无登录，凭链接里的随机码） ----------------

  async publicSession(token: string) {
    if (!this.inTransaction) return this.lockedToken(token, (service) => service.publicSession(token));
    const row = await this.byToken(token);
    if (!row.openedAt) {
      row.openedAt = new Date();
      row.log = [...row.log, { at: new Date().toISOString(), userId: null, userName: '业主手机', action: '扫码打开填写页' }];
      await this.repo.save(row);
    }
    return this.publicView(row);
  }

  async publicSubmit(token: string, input: Express.Multer.File[] | undefined, body: Record<string, unknown> | undefined) {
    if (!this.inTransaction) return this.lockedToken(token, (service) => service.publicSubmit(token, input, body));
    const row = await this.byToken(token);
    return this.submitDetails(row, input, body);
  }

  /** 工作人员代填复用同一登记单与校验，不创建车辆、不创建收款流水。 */
  async staffSubmit(id: number, body: Record<string, unknown>, user: AuthUser, access?: ResolvedAccess) {
    if (!this.inTransaction) return this.locked(id, user, access, s => s.staffSubmit(id, body, user, access), String(body?.plate || ''));
    const row = await this.load(id, user, access);
    await this.assertUnlinked(row);
    if (this.isHomeUpload(row)) throw new BadRequestException('已选择住户回家补交，请使用本次二维码填写上传');
    await this.submitDetails(row, [], body, user);
    return this.get(id, user, access);
  }

  async staffUpload(id: number, files: Express.Multer.File[] | undefined, user: AuthUser, access?: ResolvedAccess) {
    if (!this.inTransaction) return this.locked(id, user, access, s => s.staffUpload(id, files, user, access));
    const row = await this.load(id, user, access);
    await this.assertUnlinked(row);
    if (this.isHomeUpload(row)) throw new BadRequestException('已选择住户回家补交，请使用本次二维码填写上传');
    if (!['waiting', 'reupload'].includes(row.status)) throw new BadRequestException('登记已提交，请刷新核对，不能重复上传');
    if (!files?.length || row.files.length + files.length > 10) throw new BadRequestException('请选择附件，资料最多 10 份');
    for (const file of files) {
      const type = detectUploadContentType(file.buffer);
      if (!type || (!type.startsWith('image/') && type !== 'application/pdf')) throw new BadRequestException('只支持照片或 PDF');
      const stored = await this.storage.putBuffer(file.buffer, type, 'vehicle-intakes', file.originalname);
      row.files.push({ objectKey: stored.objectKey, contentType: type, fileName: file.originalname.slice(0, 255), uploadedAt: new Date().toISOString() });
    }
    row.log = [...row.log, await this.entry(user, '工作人员上传登记附件', `${files.length} 份`)];
    row.updatedBy = user.id;
    await this.repo.save(row);
    return this.view(row);
  }

  private async submitDetails(row: VehicleIntake, input: Express.Multer.File[] | undefined, body: Record<string, unknown> | undefined, actor?: AuthUser) {
    if (!['waiting', 'reupload'].includes(row.status)) throw new BadRequestException(row.status === 'submitted' ? '资料已经提交，请等待物业办公室审核' : '这条登记已经办理，无需再提交');
    const read = (key: string, max: number) => String(body?.[key] ?? '').trim().slice(0, max);
    const plate = normalizeFamilyPlate(read('plate', 12));
    const contactName = !actor && body?.contactName === undefined ? row.contactName : read('contactName', 50);
    const contactPhone = read('contactPhone', 30).replace(/\D/g, '');
    const relation = read('relation', 20);
    if (!isValidFamilyPlate(plate)) throw new BadRequestException('车牌格式不正确，例如 豫GQ3N07');
    if (!PHONE.test(contactPhone)) throw new BadRequestException('请填写 11 位手机号，方便物业联系');
    // 关系：选列表里的，或选「其他」后自己写（最多 12 字）
    if (row.kind === 'family' && (!relation || relation === '其他亲属' || relation.length > 12)) throw new BadRequestException('请选择车主与业主的关系；选「其他」请写明是什么关系');
    const files = input ?? [];
    const keep = actor || row.status === 'waiting' || (row.status === 'reupload' && body?.keepFiles === '1') ? row.files : [];
    if (!actor && row.kind === 'paid' && this.ownerFilesRequired(row) && !files.length && !keep.length) throw new BadRequestException('请上传车辆资料后再提交');
    if (row.kind === 'family' && !actor && !files.length && !keep.length) throw new BadRequestException('亲情车请上传资料照片（关系证明等）');
    if (row.kind === 'paid') await this.assertNewPlate(row, plate);
    if (files.length + keep.length > 10) throw new BadRequestException('资料最多 10 份');
    const types = files.map((file) => detectUploadContentType(file.buffer));
    if (types.some((t) => !t || (!t.startsWith('image/') && t !== 'application/pdf'))) throw new BadRequestException('只支持照片（JPG、PNG、HEIC 等）或 PDF');
    if ((row.transactionId || this.isHomeUpload(row)) && row.plate && plate !== row.plate) throw new BadRequestException('已有收款关联，不能更换车牌，请联系办公室核对');
    await claimVehicleRegistration(this.repo.manager, { tenantId: row.tenantId, plate, intakeId: row.id });
    const stored: VehicleIntakeFile[] = [];
    for (let i = 0; i < files.length; i++) {
      const put = await this.storage.putBuffer(files[i].buffer, types[i]!, 'vehicle-intakes', files[i].originalname);
      stored.push({ objectKey: put.objectKey, fileName: files[i].originalname.slice(0, 255), contentType: types[i]!, source: 'owner', uploadedAt: new Date().toISOString() });
    }
    // 并发提交只认第一次
    const done = await this.repo.createQueryBuilder().update(VehicleIntake)
      .set({
        plate, contactName, contactPhone, relation: row.kind === 'family' ? relation : '',
        ...(actor && row.kind === 'family' && body?.registrationTerm !== undefined
          ? { registrationTerm: normalizeRegistrationTerm(body.registrationTerm) } : {}),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        files: [...keep, ...stored] as any, status: 'submitted', submittedAt: new Date(),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        log: [...row.log, actor ? { ...await this.entry(actor, '工作人员代填新车登记', `${plate} · ${stored.length + keep.length} 份附件（附件可选）`), registrationVersion: 2, attachmentsOptional: true } : { at: new Date().toISOString(), userId: null, userName: '业主手机', action: row.status === 'reupload' ? '业主重新提交资料' : '业主提交车牌和资料', note: `${plate} · ${contactName} ${contactPhone} · ${stored.length + keep.length} 份资料` }] as any,
      })
      .where('id = :id AND status IN (:...st)', { id: row.id, st: ['waiting', 'reupload'] }).execute();
    if (!done.affected) throw new BadRequestException('资料已经提交，请等待物业办公室审核');
    await this.notify(row, `${row.houseLabel} 业主已提交${row.kind === 'family' ? '亲情车' : '新办车牌'} ${plate}，请审核资料`);
    return this.publicView((await this.repo.findOne({ where: { id: row.id } }))!);
  }

  // ---------------- 内部 ----------------

  private localAttachmentsOptional(row: VehicleIntake) {
    // Latest submission wins: a subsequent public re-submission cannot inherit a staff-only exception.
    const submission = [...(row.log ?? [])].reverse().find(entry => ['工作人员代填新车登记', '业主重新提交资料', '业主提交车牌和资料'].includes(entry.action));
    return submission?.action === '工作人员代填新车登记' && submission.userId != null && submission.attachmentsOptional === true;
  }

  /** 同一物业车牌串行查重；已有车辆必须走续费/归属核对，绝不伪装新车。 */
  private async assertNewPlate(row: VehicleIntake, plate: string) {
    await this.repo.manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`vehicle-intake:${row.tenantId}:${plate}`]);
    const vehicle = await this.repo.manager.getRepository(ParkingVehicle).findOne({ where: { tenantId: row.tenantId, plateNo: plate } });
    if (vehicle && vehicle.status !== 'deregistered') throw new BadRequestException(vehicle.houseId && vehicle.houseId !== row.houseId ? '该车牌已属于另一户，不能代登记或改绑' : '该车牌已有车辆档案，请使用原车辆续费，不可重复新办');
    const conflicting = () => this.repo.createQueryBuilder('i').where(
      `i.tenant_id = :tenantId AND ${normalizedPlateSql('i.plate')} = :plate AND i.id <> :id AND i.status <> :status AND NOT i.log @> CAST(:released AS jsonb)`,
      { tenantId: row.tenantId, plate, id: row.id, status: 'void', released: JSON.stringify([{ action: CANCELLED_PLATE_RELEASED }]) }).getOne();
    let other = await conflicting();
    if (other?.kind === 'paid' && other.status === 'approved') {
      await releaseConfirmedParkingIntakes(this.repo.manager, row.tenantId, plate);
      other = await conflicting();
    }
    if (other) throw new BadRequestException('该车牌已有登记，请核对原登记及收款流水，不可重复新办');
  }

  /** 一位多车：车位号保存在各办理单/执行快照，不覆盖车位主档；在库互斥由停车系统控制。 */
  private async bindSpaces(row: VehicleIntake, user: AuthUser, manager = this.repo.manager) {
    if (row.vehicleClass === '置业泊位' && !isBerthPair(row.garages)) throw new BadRequestException('置业泊位须同时授权二期地面和人防车库');
    const selected = this.numbersForGarages(row.garages, { main: 'main', civil: 'civil' }, row.kind);
    const repo = manager.getRepository(ParkingSpace);
    const references: Array<{ id: number; garage: string; spaceNo: string }> = [];
    for (const garage of Object.keys(selected).sort() as Array<'main' | 'civil'>) {
      const spaceNo = row.garageNumbers[garage]?.trim();
      if (!spaceNo) throw new BadRequestException(`请选择${garage === 'main' ? '大车库' : '人防车库'}编号`);
      const communityIds = await this.spaceCommunityIds(row, garage);
      const matches = communityIds.length ? await repo.find({ where: { tenantId: row.tenantId, communityId: In(communityIds), garage, spaceNo }, lock: { mode: 'pessimistic_write' } }) : [];
      if (matches.length !== 1) throw new BadRequestException('车位不属于所选车库或档案编号重复，请重新选择');
      const space = matches[0];
      references.push({ id: space.id, garage, spaceNo: space.spaceNo });
    }
    if (references.length) row.log = [...row.log, { ...await this.entry(user, '关联共用车位', references.map(s => `${s.garage}/${s.spaceNo}`).join('、')), spaceReferences: references } as any];
  }

  /** 仅撤回本次未收款的绑定；精确核对快照，绝不覆盖人工后改动。 */
  private async restoreBoundSpaces(row: VehicleIntake, user: AuthUser, options?: { reversed: true }) {
    const last = [...(row.log ?? [])].reverse().find(entry => entry.action === '关联共用车位' || entry.action === '关联车位档案' || entry.action === '恢复登记前车位档案');
    const bindings = (last as any)?.spaceBindings as Array<{ before: ParkingSpace; after: ParkingSpace }> | undefined;
    if (last?.action !== '关联车位档案' || !bindings?.length) return;
    if (!options?.reversed) await this.assertUnlinked(row);
    const repo = this.repo.manager.getRepository(ParkingSpace);
    // 与绑定时统一 civil → main，避免两个登记各锁一个车位互等。
    for (const binding of [...bindings].sort((a, b) => a.after.garage.localeCompare(b.after.garage) || a.after.id - b.after.id)) {
      const current = await repo.findOne({ where: { id: binding.after.id, tenantId: row.tenantId }, lock: { mode: 'pessimistic_write' } });
      if (!current || Object.keys(binding.after).some(key => JSON.stringify((current as any)[key] ?? null) !== JSON.stringify((binding.after as any)[key] ?? null))) {
        throw new BadRequestException('车位档案在登记后已被修改，请先在车位管理核对；本次操作已取消，未释放任何车位');
      }
      // 恢复本次更改的业务字段，审计人仍记录当前操作人，更新时刻交给数据库。
      current.plate = binding.before.plate; current.houseNo = binding.before.houseNo;
      current.ownerName = binding.before.ownerName; current.ownerTel = binding.before.ownerTel; current.updatedBy = user.id;
      await repo.save(current);
    }
    row.log = [...row.log, await this.entry(user, '恢复登记前车位档案', bindings.map(b => `${b.after.garage}/${b.after.spaceNo}`).join('、'))];
  }

  /** 新办付费车审核通过：车牌记下分类，下次续期自动按这一类收费 */
  private async tagPlate(row: VehicleIntake, user: AuthUser) {
    if (!row.vehicleClass || !row.plate) return;
    const tags = this.repo.manager.getRepository(ParkingPlateTag);
    const old = await tags.findOne({ where: { tenantId: row.tenantId, plate: row.plate } });
    if (old) { old.vehicleClass = row.vehicleClass; old.houseId = row.houseId; old.updatedBy = user.id; await tags.save(old); return; }
    await tags.save(tags.create({ tenantId: row.tenantId, plate: row.plate, vehicleClass: row.vehicleClass, houseId: row.houseId, createdBy: user.id, updatedBy: user.id }));
  }

  private cls(value: unknown) {
    try { return normalizeVehicleClass(value); } catch (e) { throw new BadRequestException((e as Error).message); }
  }

  private async notify(row: VehicleIntake, title: string) {
    const ids = [...new Set([row.createdBy, row.updatedBy].filter((x): x is number => !!x))];
    if (!ids.length) return;
    await this.repo.manager.save(Notification, ids.map((receiverId) => this.repo.manager.create(Notification, {
      tenantId: row.tenantId, receiverId, channel: NotifyChannel.IN_APP, eventKey: 'vehicle_intake.submitted', title,
      payload: { intakeId: row.id, page: '/plates?intakeId=' + row.id }, status: NotifyStatus.SENT, readAt: null, createdBy: receiverId, updatedBy: receiverId,
    }))).catch((e) => { if (this.isHomeUpload(row)) throw e; this.logger.warn(`通知失败：${e?.message || e}`); });
  }

  private async view(row: VehicleIntake, withLog = false, joinedFamily?: FamilyCar | null) {
    const family = joinedFamily !== undefined ? joinedFamily
      : row.kind === 'family' && row.status === 'approved' && row.familyCarId && row.houseId != null ? await this.repo.manager.getRepository(FamilyCar).findOne({
        select: { status: true, managerNote: true, managerReviewedAt: true },
        where: { id: row.familyCarId, tenantId: row.tenantId, houseId: row.houseId },
      }) : null;
    const txn = row.transactionId ? await this.txnRepo.findOne({ where: { id: row.transactionId, tenantId: row.tenantId } }) : null;
    const now = Date.now();
    return {
      duplicatePlate: pendingDuplicate(row)?.note ?? null, untouchedDraft: this.isUntouchedDraft(row), canConfigureApproved: this.canConfigureApproved(row), canReleaseReversed: this.canReleaseReversed(row, txn), homeUpload: this.isHomeUpload(row), id: row.id, kind: row.kind, status: row.status, houseId: row.houseId, shopBuildingId: row.shopBuildingId ?? null, communityId: row.communityId, houseLabel: row.houseLabel,
      ownerName: row.ownerName, ownerPhone: row.ownerPhone,
      plate: row.plate, contactName: row.contactName, contactPhone: row.contactPhone, relation: row.relation, vehicleClass: row.vehicleClass,
      garages: row.garages, garageNumbers: row.garageNumbers,
      expiresAt: row.expiresAt.toISOString(), qrValid: ['waiting', 'reupload'].includes(row.status) && row.expiresAt.getTime() > now,
      openedAt: row.openedAt?.toISOString() ?? null, submittedAt: row.submittedAt?.toISOString() ?? null,
      reviewedAt: row.reviewedAt?.toISOString() ?? null, reviewNote: row.reviewNote,
      files: row.files.map((f, index) => ({ index, fileName: f.fileName, contentType: f.contentType, uploadedAt: f.uploadedAt, fileUrl: `/api/v1/upload/file?key=${encodeURIComponent(f.objectKey)}` })),
      transaction: txn ? { id: txn.id, txnNo: txn.txnNo, amountCents: txn.amountCents, startDate: txn.startDate, endDate: txn.endDate, externalSyncStatus: txn.externalSyncStatus, execution: txn.snapshot?.execution ?? null } : null,
      familyCarId: row.familyCarId,
      familyReview: family ? { status: family.status, managerNote: family.status === 'returned' ? family.managerNote : '', managerReviewedAt: family.managerReviewedAt } : null,
      inputSource: row.inputSource ?? 'owner', dataVersion: row.dataVersion ?? 0,
      officeConfirmedVersion: row.officeConfirmedVersion ?? null,
      registrationTerm: row.registrationTerm ?? null, materialHistory: row.materialHistory ?? [],
      createdAt: row.createdAt, updatedAt: row.updatedAt,
      ...(withLog ? { log: row.log } : { log: row.log?.slice(-1) ?? [] }),
    };
  }

  private publicView(row: VehicleIntake) {
    return {
      requiresFiles: this.ownerFilesRequired(row), homeUpload: this.isHomeUpload(row), kind: row.kind, status: row.status, houseLabel: row.houseLabel,
      ownerName: row.ownerName ? `${row.ownerName.slice(0, 1)}**` : '',
      expiresAt: row.expiresAt.toISOString(), reviewNote: row.status === 'reupload' ? row.reviewNote : '',
      plate: row.plate, contactName: row.contactName, contactPhone: row.contactPhone ? row.contactPhone.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') : '', relation: row.relation,
      fileCount: row.files.length, relations: [...FAMILY_RELATIONS],
    };
  }

  private async byToken(token: string) {
    if (!/^[A-Za-z0-9_-]{20,80}$/.test(token || '')) throw new BadRequestException('链接无效');
    const row = await this.repo.findOne({ where: { tokenHash: this.hash(token) } });
    if (!row) throw new NotFoundException('链接无效，请联系物业办公室重新生成二维码');
    this.assertDraftAvailable(row);
    if (row.status === 'void') throw new GoneException('登记已撤销作废，二维码已失效');
    const editable = ['waiting', 'reupload'].includes(row.status);
    if (editable && row.expiresAt.getTime() <= Date.now()) throw new GoneException('二维码已过期，本次扫码已超时关闭，请联系物业办公室重新启用原登记后扫码补充资料');
    return row;
  }

  private checkScope(row: VehicleIntake, access?: ResolvedAccess) {
    const scope = scopeCommunityIds(access);
    if (scope && (row.communityId == null || !scope.includes(row.communityId))) throw new ForbiddenException('不在你的管理范围内');
  }

  private async linkedTransaction(row: VehicleIntake) {
    return row.transactionId
      ? this.txnRepo.findOne({ where: { id: row.transactionId, tenantId: row.tenantId }, lock: { mode: 'pessimistic_write' } })
      : this.txnRepo.findOne({ where: { tenantId: row.tenantId, targetType: 'vehicle_intake', targetId: row.id }, lock: { mode: 'pessimistic_write' } });
  }

  private async assertNoCreatedFamily(row: VehicleIntake, manager = this.repo.manager) {
    // Family creation uses the existing downstream service. If its write survived an
    // intake commit failure, its original audit marker still prevents paid/free reruns.
    const marker = `收银台扫码登记 #${row.id}`;
    const created = row.familyCarId || await manager.getRepository(FamilyCar).findOne({ where: [
      { tenantId: row.tenantId, remark: marker },
      { tenantId: row.tenantId, remark: Like(`${marker} ·%`) },
    ] });
    if (created) throw new BadRequestException('已生成亲情车登记，请到「亲情车管理」按原登记核对，不能转换、重复收款或在登记审核取消');
  }

  private async assertUnlinked(row: VehicleIntake) {
    await this.assertNoCreatedFamily(row);
    if (row.transactionId || await this.linkedTransaction(row)) throw new BadRequestException('已关联收款或业务流水，不能转换或转亲情车；请到「待处理」按原流水核对退款，已入库车辆到「车辆管理」注销车辆');
  }

  private async assertVoidablePayment(row: VehicleIntake) {
    await this.assertNoCreatedFamily(row);
    const txn = await this.linkedTransaction(row);
    if (row.transactionId && !txn) throw new BadRequestException('原收款流水无法核对，请到「待处理」联系财务核对，不能作为取消成功');
    if (!txn) return;
    const execution = txn.snapshot?.execution as { attempts?: number; steps?: unknown[] } | undefined;
    if (txn.id !== row.transactionId || !['awaiting_docs', 'review'].includes(txn.externalSyncStatus) || Number(execution?.attempts) > 0 || execution?.steps?.length) throw new BadRequestException('原流水可能已执行或已入库，请到「待处理」核对原流水及退款，已入库车辆到「车辆管理」注销车辆，不能在登记审核取消');
  }

  private async validateGarages(row: VehicleIntake, kind: VehicleIntakeKind, garages: string[]) {
    const community = row.communityId ? await this.communityRepo.findOne({ where: { id: row.communityId, tenantId: row.tenantId } }) : null;
    const allowed = kind === 'family'
      ? (community && ['枫桦景苑一期', '枫桦景苑二期'].includes(community.name) ? ['phase1', 'phase2', 'main', 'civil'] : [])
      : targetsForCommunity(community?.name ?? null).map((target) => target.key);
    if (garages.some((g) => !allowed.includes(g))) throw new BadRequestException('车库与登记类型或房屋小区不兼容，请按新类型重新选择车库（付费车使用停车目标 key，亲情车使用 phase1/phase2/main/civil）');
  }

  private numbersForGarages(garages: string[], numbers: Record<string, string>, kind: VehicleIntakeKind) {
    const keys = kind === 'family' ? garages : garages.map((g) => g === 'local:phase2_main_garage' ? 'main' : g === 'deliyun:枫桦景苑' ? 'civil' : '');
    return Object.fromEntries(Object.entries(numbers).filter(([key]) => keys.includes(key)));
  }

  private async load(id: number, user: AuthUser, access?: ResolvedAccess) {
    const tenantId = this.tenant(user);
    const row = await this.repo.findOne({ where: { id, tenantId } });
    if (!row) throw new NotFoundException('登记不存在');
    const scope = scopeCommunityIds(access);
    if (scope && (row.communityId == null || !scope.includes(row.communityId))) throw new ForbiddenException('不在你的管理范围内');
    this.assertDraftAvailable(row);
    return row;
  }

  private async resolveShop(shopBuildingId: number, tenantId: number, access?: ResolvedAccess) {
    if (!Number.isSafeInteger(shopBuildingId) || shopBuildingId <= 0) throw new BadRequestException('请选择有效商铺');
    const shop = await this.buildingRepo.findOne({ where: { id: shopBuildingId, tenantId, buildingType: 'shop' } });
    if (!shop?.buildingNo?.trim()) throw new NotFoundException('商铺不存在');
    const community = await this.communityRepo.findOne({ where: { id: shop.communityId, tenantId } });
    const scope = scopeCommunityIds(access);
    if (!community || (scope && !scope.includes(community.id))) throw new ForbiddenException('该商铺不在你的管理范围内');
    const owners: { name: string | null; phone: string | null }[] = await this.repo.manager.query(`
      SELECT u.name, u.phone FROM users u WHERE u.tenant_id = $1 AND u.role = $3 AND u.status = 'active'
      AND (u.owner_building_id = $2 OR EXISTS (SELECT 1 FROM owner_property_links l
        WHERE l.tenant_id = u.tenant_id AND l.owner_id = u.id AND l.building_id = $2))
      ORDER BY u.id LIMIT 2`, [tenantId, shopBuildingId, UserRole.OWNER]);
    const owner = owners.length === 1 ? owners[0] : undefined;
    return { id: null, shopBuildingId, communityId: community.id, label: `${community.name}/${shop.shopName?.trim() || shop.buildingNo.trim()}`.slice(0, 120),
      ownerName: owner?.name ?? '', ownerPhone: owner?.phone ?? '' };
  }

  private async resolveHouse(houseId: number, tenantId: number, access?: ResolvedAccess) {
    if (!Number.isSafeInteger(houseId) || houseId <= 0) throw new BadRequestException('请先选房号');
    const house = await this.houseRepo.findOne({ where: { id: houseId, tenantId } });
    if (!house) throw new NotFoundException('房号不存在');
    const building = await this.buildingRepo.findOne({ where: { id: house.buildingId, tenantId } });
    const community = building ? await this.communityRepo.findOne({ where: { id: building.communityId, tenantId } }) : null;
    const scope = scopeCommunityIds(access);
    if (scope && (!community || !scope.includes(community.id))) throw new ForbiddenException('该房号不在你的管理范围内');
    const owner = await this.userRepo.findOne({ where: { tenantId, houseId: house.id, role: UserRole.OWNER }, order: { id: 'ASC' } });
    const strip = (v?: string | null) => (v || '').trim().replace(/^0+(?=\d)/, '');
    const label = `${community?.name ?? ''}/${[strip(building?.lane) && `${strip(building?.lane)}弄`, strip(building?.buildingNo) && `${strip(building?.buildingNo)}号`, strip(house.roomNo)].filter(Boolean).join('')}`;
    return { id: house.id, communityId: community?.id ?? null, label: label.slice(0, 120), ownerName: owner?.name ?? '', ownerPhone: owner?.phone ?? '' };
  }

  private checkFormBase(value: string) {
    const base = String(this.config.get('APP_PUBLIC_BASE_URL') || '').replace(/\/+$/, '');
    let url: URL;
    try { url = new URL(String(value || '')); } catch { throw new BadRequestException('填写页地址无效'); }
    if (url.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(url.hostname)) throw new BadRequestException('填写页必须是 https 地址');
    if (base && new URL(base).host !== url.host) throw new BadRequestException('填写页地址不属于本系统');
    return url.toString().replace(/\/+$/, '');
  }

  private async qr(base: string, token: string, expiresAt: Date) {
    const url = `${base}/${token}`;
    return { url, expiresAt: expiresAt.toISOString(), dataUrl: await QRCode.toDataURL(url, { width: 520, margin: 1, errorCorrectionLevel: 'M' }) };
  }

  private async entry(user: AuthUser, action: string, note?: string) {
    const actor = user.id ? await this.userRepo.findOne({ where: { id: user.id }, select: ['id', 'name', 'loginAccount'] as (keyof User)[] }) : null;
    return { at: new Date().toISOString(), userId: user.id || null, userName: actor?.name || (actor as { loginAccount?: string } | null)?.loginAccount || '系统', action, ...(note ? { note } : {}) };
  }

  private cleanList(value: unknown) {
    return Array.isArray(value) ? [...new Set(value.map((x) => String(x).trim()).filter(Boolean))].slice(0, 10) : [];
  }

  private cleanNumbers(value: unknown) {
    const out: Record<string, string> = {};
    if (value && typeof value === 'object') for (const [k, v] of Object.entries(value as Record<string, unknown>)) { const t = String(v ?? '').trim().slice(0, 20); if (t) out[k.slice(0, 20)] = t; }
    return out;
  }

  private hm(d: Date) {
    return d.toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false });
  }

  private hash(value: string) { return createHash('sha256').update(value).digest('hex'); }

  /** 链接里的码由种子 + 服务端密钥算出，库里不存明文码 */
  private tokenOf(nonce: string) {
    const secret = String(this.config.get('JWT_SECRET') || 'change-me-in-prod');
    return createHmac('sha256', `${secret}:vehicle-intake-qr`).update(nonce).digest('base64url').slice(0, 32);
  }

  private tenant(user: AuthUser) {
    if (!user.tenantId) throw new BadRequestException('当前账号没有物业公司范围');
    return user.tenantId;
  }

}
