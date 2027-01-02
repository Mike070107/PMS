import {pendingOperators} from '../pending-operators';
import { expiredDraftSql } from './vehicle-draft-expiry';
import { isBerthPair } from './parking-targets';
import { pendingParkingOperationCountSql } from '../access-card-issuance/pending-garage';
import { parkingDownloadsCovered, phaseTwoReceipts } from '../access-card-issuance/parking-history.util';
import { CANCELLED_PLATE_RELEASED } from '../../common/vehicle-registration-claim';
import { Injectable, Logger, NotFoundException, BadRequestException, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, Repository } from 'typeorm';
import { Building, BusinessLog, BusinessRule, BusinessTransaction, House, ParkingOperation, VehicleIntake } from '../../entities';
import { findParkingTarget } from './parking-targets';
import { updatePropertySpaces, type PropertySpaceRef } from './property-space-ledger';
import { legacyRegistrationProfile } from './parking-registration-profile';
import { assertFreshParkingPlateCheck, exactParkingPlateMatches } from '../access-card-issuance/parking-query.util';
import { BusinessServiceType } from '../../common/enums';
import { AuthUser } from '../../common/current-user.decorator';
import { DeliyunParkingService, shanghaiDateOnly } from '../access-card-issuance/deliyun-parking.service';
import { AccessCardIssuanceService } from '../access-card-issuance/access-card-issuance.service';
import { ParkingReceipt, subscribeParkingReceipts } from '../access-card-issuance/parking-receipts';
import { plateKey } from '../access-card-issuance/parking-vehicle-preservation';
import { hasLaterParkingPayment, LATER_PARKING_PAYMENT, parkingDate, planVerifiedParkingReversal } from './parking-validity-reversal';
import {
  aggregateSteps,
  ExecutionStep,
  ParkingSystemRef,
  planLocalRenewal,
  splitAmountCents,
  stepKey,
  classifyFailure,
  ExternalSyncStatus,
  nextRetryAt,
  parseSyncMode,
  planDeliyunRenewal,
  RETRYABLE_BY_HAND,
  SyncMode,
} from './business-execution.util';

const PENDING_STATUSES: ExternalSyncStatus[] = ['awaiting_docs', 'review', 'rejected', 'queued', 'running', 'retry', 'manual', 'failed', 'dry_run'];

/** snapshot.execution 的形状 */
export interface ExecutionState {
  connector: 'deliyun';
  mode: SyncMode;
  /** 停车目标 key（来自收费规则 config.parkingTarget） */
  target?: string | null;
  attempts: number;
  nextAt?: string | null;
  lastError?: string | null;
  operationId?: number | null;
  planned?: { vehicleId: string; previousEndDate: string; endDate: string } | null;
  result?: Record<string, unknown> | null;
  finishedAt?: string | null;
  /** 一辆车要在多套停车系统一起续期时，每套一步 */
  steps?: ExecutionStep[];
  deviceRecovery?: boolean;
  resumeToken?: string;
  recheckRegistrationDownload?: boolean;
  downloadQueryIds?: Record<string, number>;
  registrationQueryId?: number | null;
}

const STALE_RUNNING_MS = 5 * 60_000;

/**
 * 收费后的执行层（P1：停车月租 → 德立云有效期续期）。
 *
 * - 收银确认后排队（queued），立即在后台执行一次；现场回执提交后唤醒，另有每5秒一次的兜底扫描；
 * - 多进程安全：靠 UPDATE ... WHERE external_sync_status IN (queued, retry) 原子领取；
 * - 写入走既有 DeliyunParkingService.renewVehicle（自带幂等：已是目标即成功；写后回读校验）；
 * - 每次真实写入在 parking_operations 留一条 database='deliyun' 记录，与旧页续期同一本账。
 *   注意只写 running/completed/failed 且 lease 为空——现场助手只领 pending 或租约过期的 running，不会误领。
 * - BUSINESS_DELIYUN_SYNC 默认 dry-run：只读查车、记下「将要写什么」，不写入。
 */
@Injectable()
export class BusinessExecutionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BusinessExecutionService.name);
  private sweeping = false;
  private unsubscribeReceipts?: () => void;

  constructor(
    @InjectRepository(BusinessTransaction) private readonly txnRepo: Repository<BusinessTransaction>,
    @InjectRepository(BusinessLog) private readonly logRepo: Repository<BusinessLog>,
    @InjectRepository(ParkingOperation) private readonly opRepo: Repository<ParkingOperation>,
    @InjectRepository(BusinessRule) private readonly ruleRepo: Repository<BusinessRule>,
    private readonly deliyun: DeliyunParkingService,
    private readonly config: ConfigService,
    private readonly issuance: AccessCardIssuanceService,
  ) {}

  onModuleInit() {
    this.unsubscribeReceipts?.();
    this.unsubscribeReceipts = subscribeParkingReceipts(receipt => {
      this.resumeAfterParkingReceipt(receipt).catch(error => this.logger.error(`receipt wakeup failed: ${error?.message || error}`));
    });
    this.logger.log('Parking execution receipt wakeups active; fallback scan every 5 seconds');
  }

  onModuleDestroy() {
    this.unsubscribeReceipts?.();
    this.unsubscribeReceipts = undefined;
  }

  /** 回执只推进关联的等待中流水，不重排 manual/failed，也不越过 retry 退避。 */
  async resumeAfterParkingReceipt(receipt: ParkingReceipt) {
    if (this.mode() === 'off' || !Number.isSafeInteger(receipt.tenantId) || receipt.tenantId <= 0 ||
        !Number.isSafeInteger(receipt.id) || receipt.id <= 0 || !['operation', 'query'].includes(receipt.kind)) return;
    const due = this.txnRepo.createQueryBuilder('t').select('t.id', 'id')
      .where('t.tenant_id = :tenantId', { tenantId: receipt.tenantId })
      .andWhere('t.service_type = :st', { st: BusinessServiceType.PARKING_MONTHLY })
      .andWhere('t.external_sync_status = :status', { status: 'queued' });
    if (receipt.kind === 'query') {
      due.andWhere("t.snapshot->'execution'->>'registrationQueryId' = :receiptId", { receiptId: String(receipt.id) });
    } else {
      due.andWhere("(t.snapshot->'execution'->>'operationId' = :receiptId OR t.snapshot->'execution'->'steps' @> CAST(:step AS jsonb) OR t.snapshot->'execution'->'steps' @> CAST(:deviceStep AS jsonb))",
        { receiptId: String(receipt.id), step: JSON.stringify([{ operationId: receipt.id }]), deviceStep: JSON.stringify([{ downloadOperationId: receipt.id }]) });
    }
    // nextAt 是等待轮询时间；已收到对应回执即可继续。runOne 仍按原子状态条件领取。
    for (const { id } of await due.orderBy('t.id', 'ASC').limit(20).getRawMany<{ id: number }>()) {
      await this.runOne(Number(id), true);
    }
  }

  mode(): SyncMode {
    return parseSyncMode(this.config.get<string>('BUSINESS_DELIYUN_SYNC'));
  }

  /** complete() 落单前调用：决定初始状态与 snapshot.execution */
  initialFor(serviceType: BusinessServiceType): { status: ExternalSyncStatus; execution: ExecutionState | null } {
    if (serviceType !== BusinessServiceType.PARKING_MONTHLY) return { status: 'mocked', execution: null };
    const mode = this.mode();
    if (mode === 'off') return { status: 'mocked', execution: null };
    return { status: 'queued', execution: { connector: 'deliyun', mode, attempts: 0, nextAt: null } };
  }

  /** 落单后立刻在后台跑一次，不阻塞收银返回 */
  kick(id: number) {
    setImmediate(() => { this.runOne(id).catch((e) => this.logger.error(`execution ${id} crashed: ${e?.message || e}`)); });
  }

  // 只接回已有成功续期回执、且剩余步骤全部是设备确认的老单。领取时再次校验快照。
  private lastDeviceScan = 0;
  private async recoverDeviceBacklog() {
    if (this.mode() !== 'on' || Date.now() - this.lastDeviceScan < 60_000) return;
    this.lastDeviceScan = Date.now();
    const rows = await this.txnRepo.createQueryBuilder('t')
      .where("t.service_type = 'parking_monthly' AND t.status = 'paid' AND t.external_sync_status IN ('manual','failed')")
      .andWhere("t.snapshot #>> '{execution,lastError}' LIKE :msg", { msg: '%有效期已回读，设备下发任务 #%缺少有效的逐机回执%' })
      .andWhere("t.snapshot #>> '{execution,deviceRecovery}' IS NULL")
      .orderBy('t.id','ASC').limit(50).getMany();
    for (const txn of rows) {
      const state = txn.snapshot?.execution as ExecutionState;
      const parking = txn.snapshot?.parking as { systems?: ParkingSystemRef[]; newVehicle?: boolean };
      const systems = parking?.systems ?? [];
      const steps = state?.steps ?? [];
      if (parking?.newVehicle || txn.targetType === 'parking_reversal' || txn.snapshot?.reversedByTxnNo ||
          !steps.length || systems.length !== steps.length || !systems.every(sys => steps.some(s => s.key === stepKey(sys))) ||
          !steps.some(s => s.status === 'manual') || !steps.every(s => s.status === 'done' ||
          (s.kind === 'local' && s.status === 'manual' && s.operationId && s.downloadOperationId &&
            s.note === `有效期已回读，设备下发任务 #${s.downloadOperationId} 缺少有效的逐机回执`))) continue;
      const execution = { ...state, deviceRecovery: true, nextAt: null, lastError: null };
      const claimed = await this.txnRepo.createQueryBuilder().update(BusinessTransaction)
        .set({ externalSyncStatus:'queued', snapshot: { ...txn.snapshot, execution } as any })
        .where("id=:id AND tenant_id=:tenant AND status='paid' AND external_sync_status=:status AND snapshot=CAST(:old AS jsonb)",
          { id:txn.id, tenant:txn.tenantId, status:txn.externalSyncStatus, old:JSON.stringify(txn.snapshot) }).execute();
      if (claimed.affected) await this.log(txn,'device_recovery', { previous:state.lastError },txn.createdBy);
    }
  }

  @Cron(CronExpression.EVERY_5_SECONDS)
  async sweep() {
    if (this.sweeping || this.mode() === 'off') return;
    this.sweeping = true;
    try {
      await this.recoverDeviceBacklog().catch(e => this.logger.error('device backlog: '+e.message));
      // 进程中途退出留下的 running：超过 5 分钟没动静，放回重试
      await this.txnRepo.update(
        { externalSyncStatus: 'running', serviceType: BusinessServiceType.PARKING_MONTHLY, updatedAt: LessThan(new Date(Date.now() - STALE_RUNNING_MS)) },
        { externalSyncStatus: 'retry' },
      );
      const due = await this.txnRepo.createQueryBuilder('t')
        .select('t.id', 'id')
        .where('t.service_type = :st', { st: BusinessServiceType.PARKING_MONTHLY })
        .andWhere('t.external_sync_status IN (:...ss)', { ss: ['queued', 'retry'] })
        .andWhere("(t.snapshot->'execution'->>'nextAt' IS NULL OR (t.snapshot->'execution'->>'nextAt')::timestamptz <= now())")
        .orderBy('t.id', 'ASC').limit(20).getRawMany<{ id: number }>();
      for (const { id } of due) await this.runOne(Number(id));
    } catch (e) {
      this.logger.error(`sweep failed: ${(e as Error)?.message || e}`);
    } finally {
      this.sweeping = false;
    }
  }

  /** 人工重试（转人工 / 失败 / 演练 → 重新排队） */
  /** 人工已在停车系统办好（自动执行转人工的单）：记下谁、何时、备注，状态改为已生效 */
  async markDone(id: number, note: string | undefined, user: AuthUser, scope: number[] | null) {
    const txn = await this.txnRepo.findOne({ where: { id, tenantId: user.tenantId! } });
    if (!txn) throw new NotFoundException('流水不存在');
    if (scope && (txn.communityId == null || !scope.includes(txn.communityId))) throw new BadRequestException('这笔不在你的管理范围内');
    if (!['manual', 'failed', 'dry_run'].includes(txn.externalSyncStatus)) throw new BadRequestException('只有转人工、失败或演练的单可以标记已办好');
    if ((txn.snapshot?.execution as ExecutionState | undefined)?.steps?.some(s=>s.kind==='local' && s.status!=='done')) throw new BadRequestException('旧库或设备回执尚未确认，请点继续未完成步骤核对原单');
    const text = (note || '').trim().slice(0, 200);
    if (!text) throw new BadRequestException('请写明在哪个系统怎么办好的，供审计');
    const execution = { ...((txn.snapshot?.execution as object) || {}), manualDone: { by: user.id, at: new Date().toISOString(), note: text }, lastError: null, nextAt: null };
    const done = await this.txnRepo.createQueryBuilder().update(BusinessTransaction)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .set({ externalSyncStatus: 'synced', snapshot: { ...(txn.snapshot || {}), execution } as any, updatedBy: user.id })
      .where('id = :id AND external_sync_status IN (:...ss)', { id, ss: ['manual', 'failed', 'dry_run'] }).execute();
    if (!done.affected) throw new BadRequestException('状态已变化，请刷新');
    await this.txnRepo.manager.save(BusinessLog, this.txnRepo.manager.create(BusinessLog, { tenantId: txn.tenantId, transactionId: id, action: 'manual_done', detail: { note: text }, createdBy: user.id, updatedBy: user.id }));
    return { id, externalSyncStatus: 'synced' as const };
  }

  async retry(id: number, user: AuthUser, scope: number[] | null = null) {
    const txn = await this.txnRepo.findOne({ where: { id, tenantId: user.tenantId! } });
    if (!txn) throw new NotFoundException('流水不存在');
    if (scope && (txn.communityId == null || !scope.includes(txn.communityId))) throw new BadRequestException('这笔不在你的管理范围内');
    if (txn.serviceType !== BusinessServiceType.PARKING_MONTHLY) throw new BadRequestException('这笔业务还没有接入自动执行');
    if (!RETRYABLE_BY_HAND.includes(txn.externalSyncStatus as ExternalSyncStatus) && txn.externalSyncStatus !== 'mocked') {
      throw new BadRequestException(`当前状态「${txn.externalSyncStatus}」不能重试`);
    }
    const prev = (txn.snapshot?.execution as ExecutionState | undefined) ?? null;
    // 保留各系统步骤：已完成的不重做，只重跑失败/转人工的那几套
    const steps = prev?.steps?.map((s) => (s.status === 'done' || s.status === 'waiting' ? s : { ...s, status: 'pending' as const }));
    const execution: ExecutionState = { ...prev, resumeToken: new Date().toISOString(), downloadQueryIds: {}, connector: 'deliyun', mode: this.mode(), attempts: 0, nextAt: null, lastError: null, operationId: prev?.operationId ?? null, recheckRegistrationDownload: true, ...(steps ? { steps } : {}) };
    const claimed = await this.txnRepo.update({ id, tenantId: txn.tenantId, externalSyncStatus: txn.externalSyncStatus }, { externalSyncStatus: 'queued', // eslint-disable-next-line @typescript-eslint/no-explicit-any
      snapshot: { ...(txn.snapshot || {}), execution } as any, updatedBy: user.id });
    if (!claimed.affected) throw new BadRequestException('状态已变化，请刷新');
    await this.log(txn, 'external_sync_retry_requested', { from: txn.externalSyncStatus, by: user.id }, user.id);
    this.kick(id);
    return { id, externalSyncStatus: 'queued' };
  }

  async runOne(id: number, queuedOnly = false) {
    // 原子领取：同一笔只会有一个进程执行
    const claimed = await this.txnRepo.createQueryBuilder().update(BusinessTransaction)
      .set({ externalSyncStatus: 'running' })
      .where('id = :id AND external_sync_status IN (:...ss)', { id, ss: queuedOnly ? ['queued'] : ['queued', 'retry'] })
      .execute();
    if (!claimed.affected) return;

    const txn = await this.txnRepo.findOneOrFail({ where: { id } });
    const prev = (txn.snapshot?.execution as ExecutionState | undefined) ?? { connector: 'deliyun', mode: this.mode(), attempts: 0 };
    const mode = this.mode();
    const attempts = (prev.attempts || 0) + 1;
    const plate = String((txn.snapshot?.vehicle as { plateNo?: string } | undefined)?.plateNo || '').trim().toUpperCase();
    const targetEndDate = (txn.endDate as unknown as string | null) || null;
    let op: ParkingOperation | null = null;

    if (txn.targetType === 'parking_reversal') return this.runValidityReversal(txn, prev, mode, attempts, plateKey(plate));

    const parkingSnap = txn.snapshot?.parking as { systems?: ParkingSystemRef[]; newVehicle?: boolean } | undefined;
    const systems = parkingSnap?.systems ?? [];
    if (parkingSnap?.newVehicle) return this.runRegistration(txn, prev, mode, attempts, plate, targetEndDate);
    if (plate && systems.length) return this.runSystems(txn, prev, mode, attempts, plate, targetEndDate, systems);

    try {
      if (!plate) throw new BadRequestException('这笔停车收费没有车牌，无法同步停车系统');
      // 按收费规则绑定的停车目标分发：德立云哪个场 / 本地停车库
      const rule = txn.ruleId ? await this.ruleRepo.findOne({ where: { id: txn.ruleId, tenantId: txn.tenantId } }) : null;
      const target = findParkingTarget(rule?.config?.parkingTarget);
      prev.target = target?.key ?? null;
      if (!target) {
        return await this.finish(txn, 'manual', { ...prev, mode, attempts, nextAt: null,
          lastError: `收费规则「${rule?.name || txn.ruleId}」没有绑定停车场，无法判断续哪套停车系统；请在「收费标准」给规则选好停车场，或人工续期` });
      }
      if (target.system === 'local') {
        return await this.finish(txn, 'manual', { ...prev, mode, attempts, nextAt: null,
          lastError: `「${target.label}」在本地停车库，自动续期正在接入；请暂在旧「停车管理」页给 ${plate} 续期到 ${targetEndDate || '本次到期日'}` });
      }
      const parkName = target.deliyunPark!;
      const found = await this.deliyun.findVehiclesByPlate(plate, parkName);
      const plan = planDeliyunRenewal({
        plate, targetEndDate,
        rows: found.rows.map((r) => ({ id: r.id, plate: r.plate, endDate: r.endDate, cardPoolId: r.cardPoolId })),
      });

      if (plan.action === 'manual') {
        return await this.finish(txn, 'manual', { ...prev, mode, attempts, lastError: `[${target.label}] ${plan.reason}`, nextAt: null });
      }
      if (plan.action === 'noop') {
        return await this.finish(txn, 'synced', { ...prev, mode, attempts, lastError: null, nextAt: null, result: { vehicleId: plan.vehicleId, endDate: plan.endDate, verified: true, note: plan.reason } });
      }
      const planned = { vehicleId: plan.vehicleId, previousEndDate: plan.previousEndDate, endDate: plan.endDate };
      if (mode !== 'on') {
        return await this.finish(txn, 'dry_run', { ...prev, mode, attempts, planned, lastError: null, nextAt: null });
      }

      op = await this.opRepo.save(this.opRepo.create({
        tenantId: txn.tenantId, kind: 'renew_vehicle', database: 'deliyun',
        idempotencyKey: `biz:${txn.txnNo}:${attempts}`, sourceRecordId: plan.vehicleId, pmsUserId: null,
        payload: { plate, previousEndDate: plan.previousEndDate, endDate: plan.endDate, businessTxnNo: txn.txnNo, park: parkName },
        expected: { previousEndDate: plan.previousEndDate }, result: null,
        status: 'running', attempt: 1, requestedAt: new Date(), completedAt: null,
        leaseAgentKey: null, leaseExpiresAt: null, lastError: null, rollbackOfOperationId: null,
        createdBy: txn.createdBy, updatedBy: txn.createdBy,
      }));
      const result = await this.deliyun.renewVehicle({ vehicleId: plan.vehicleId, plate, previousEndDate: plan.previousEndDate, endDate: plan.endDate, parkName });
      op.status = 'completed'; op.result = result as unknown as Record<string, unknown>; op.completedAt = new Date();
      await this.opRepo.save(op);
      return await this.finish(txn, 'synced', { ...prev, mode, attempts, planned, operationId: op.id, lastError: null, nextAt: null, result: result as unknown as Record<string, unknown> });
    } catch (error) {
      const { status, message } = classifyFailure(error, attempts);
      if (op) {
        op.status = 'failed'; op.lastError = message; op.completedAt = new Date();
        await this.opRepo.save(op).catch(() => undefined);
      }
      return await this.finish(txn, status, {
        ...prev, mode, attempts, operationId: op?.id ?? prev.operationId ?? null, lastError: message,
        nextAt: status === 'retry' ? nextRetryAt(attempts).toISOString() : null,
      });
    }
  }

  /**
   * 收银台登记了这辆车在哪几套系统（旧库一期/二期记录、德立云某场）时，逐套续到同一个到期日。
   * - 旧库：经现场助手的 parking_operations 队列（renew_vehicle，助手写后回读）；这里只建任务，下一轮扫描读结果；
   * - 德立云：直接调接口续期并回读；
   * - 已完成的步骤不重做；任何一步对不上转人工，不退款、不影响其他步骤；
   * - 演练模式只核对、写下每套系统「将要怎么续」，不建任务、不写入。
   */
  private async runValidityReversal(txn: BusinessTransaction, prev: ExecutionState, mode: SyncMode, attempts: number, plate: string) {
    const state = { ...prev, mode, attempts, nextAt: null };
    const original = txn.targetId ? await this.txnRepo.findOne({ where: { tenantId: txn.tenantId, id: txn.targetId } }) : null;
    if (mode !== 'on' || (txn.snapshot?.reversal as {reviewValidity?: boolean} | undefined)?.reviewValidity !== true || !plate || !original || original.snapshot?.reversedByTxnNo !== txn.txnNo)
      return this.finish(txn, 'manual', { ...state, lastError: '原收款无法确认或停车同步未启用，请人工核对有效期' });
    const execution = original.snapshot.execution as ExecutionState | undefined;
    const systems = (original.snapshot.parking as { systems?: ParkingSystemRef[] } | undefined)?.systems ?? [];
    const sourceSteps = execution?.steps?.length ? execution.steps : execution?.operationId ? [
      { key: 'original', label: '原续期停车系统', kind: 'deliyun' as const, status: 'done' as const, operationId: execution.operationId },
    ] : [];
    if (!sourceSteps.length) return this.finish(txn, 'manual', { ...state, lastError: '原单没有可核对的停车续期回执' });

    const previous = new Map(prev.steps?.map(step => [step.key, step]));
    const steps: ExecutionStep[] = [];
    for (const source of sourceSteps) {
      const key = `reversal:${source.key}`;
      const old = previous.get(key);
      if (old?.status === 'done') { steps.push(old); continue; }
      const step: ExecutionStep = { key, label: source.label, kind: source.kind, status: 'manual', operationId: null, note: '原续期的现场回执不足，请人工核对' };
      steps.push(step);
      const sys = systems.find(item => stepKey(item) === source.key);
      if (source.status !== 'done') continue;
      if (!source.operationId) {
        if (sys?.kind === 'local' && parkingDate(sys.previousEndDate) === parkingDate(original.endDate) && parkingDate(original.endDate)) {
          step.status = 'done'; step.note = '原单到期日未改变';
        }
        continue;
      }
      const operation = await this.opRepo.findOne({ where: { tenantId: txn.tenantId, id: source.operationId } });
      const plan = operation ? planVerifiedParkingReversal(original, operation, plate) : null;
      if (plan === 'unchanged') { step.status = 'done'; step.note = '原单到期日未改变'; continue; }
      if (!plan || !operation) continue;
      const park = typeof operation.payload.park === 'string' ? operation.payload.park : undefined;
      if (operation.database === 'deliyun' && !park) continue;
      step.previousEndDate = plan.appliedEndDate;
      step.targetEndDate = plan.restoreEndDate;
      const idempotencyKey = `parking-reversal:${txn.id}:${operation.id}`;
      try {
        const restored = await this.opRepo.manager.transaction(async manager => {
          await manager.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [`parking-payment:${txn.tenantId}`, plate]);
          const repo = manager.getRepository(ParkingOperation);
          const existing = await repo.findOne({ where: { tenantId: txn.tenantId, idempotencyKey } });
          if (existing) {
            const expected = existing.expected?.validityReversal as typeof plan | undefined;
            if (existing.rollbackOfOperationId !== operation.id || existing.database !== operation.database ||
                existing.sourceRecordId !== operation.sourceRecordId || expected?.originalId !== plan.originalId ||
                expected.restoreEndDate !== plan.restoreEndDate || expected.appliedEndDate !== plan.appliedEndDate)
              throw new BadRequestException('原有效期回退任务与本单不一致，请人工核对');
            return existing;
          }
          if (await hasLaterParkingPayment(manager, txn.tenantId, original.id, plate)) throw new BadRequestException(LATER_PARKING_PAYMENT);
          const local = operation.database !== 'deliyun';
          const result = local ? null : await this.deliyun.renewVehicle({ vehicleId: operation.sourceRecordId!, plate,
            previousEndDate: plan.appliedEndDate, endDate: plan.restoreEndDate, customEndDate: true, parkName: park });
          const now = new Date();
          return repo.save(repo.create({ tenantId: txn.tenantId, database: operation.database, kind: 'renew_vehicle', idempotencyKey,
            sourceRecordId: operation.sourceRecordId, pmsUserId: operation.pmsUserId, rollbackOfOperationId: operation.id,
            payload: { plate, previousEndDate: plan.appliedEndDate, endDate: plan.restoreEndDate, businessTxnNo: txn.txnNo, ...(park ? { park } : {}) },
            expected: { validityReversal: plan }, status: local ? 'pending' : 'completed', result, attempt: local ? 0 : 1,
            requestedAt: now, completedAt: local ? null : now, leaseAgentKey: null, leaseExpiresAt: null, lastError: null,
            createdBy: txn.createdBy, updatedBy: txn.createdBy }));
        });
        step.operationId = restored.id;
        if (restored.status === 'completed' && restored.result?.verified === true && restored.result.endDate === plan.restoreEndDate) {
          step.status = 'done'; step.note = `有效期已由 ${plan.appliedEndDate} 回退到 ${plan.restoreEndDate}，已回读`;
        } else if (restored.status === 'pending' || restored.status === 'running') {
          step.status = 'waiting'; step.note = `等待现场助手回退到 ${plan.restoreEndDate} 并读回`;
        } else step.note = restored.lastError || '有效期回退未确认，请核对现场';
      } catch (error) {
        step.note = error instanceof Error ? error.message : '有效期回退结果未知，请人工核对';
      }
    }
    const waiting = steps.some(step => step.status === 'waiting');
    const errors = steps.filter(step => step.status === 'manual').map(step => `[${step.label}] ${step.note}`);
    return this.finish(txn, waiting ? 'queued' : errors.length ? 'manual' : 'synced', { ...state, steps,
      attempts: waiting ? attempts - 1 : attempts, nextAt: waiting ? new Date(Date.now() + 30_000).toISOString() : null,
      lastError: errors.join('；') || null });
  }

  private async reconcileRenewalDevice(txn: BusinessTransaction, step: ExecutionStep, database: 'parking1'|'parking2',
    plate: string, issue: string, endDate: string, expected: string | undefined, key: string, prior: ParkingOperation | null) {
    const user = { id: txn.createdBy ?? 0, tenantId: txn.tenantId } as AuthUser;
    const wait = (note: string, until?: number) => {
      step.deviceWait = true; step.status = 'waiting'; step.note = note;
      step.deviceNext = until ?? Date.now() + 30_000;
    };
    const stop = (note: string) => {
      step.status = 'manual'; step.note = note; delete step.deviceWait; delete step.deviceNext; delete step.deviceQuery;
    };
    const create = (effective?: string, failed?: ParkingOperation, machines?: number[]) => this.issuance.createParkingOperation({
      database, kind:'download_vehicle', sourceRecordId:issue, idempotencyKey:failed ? key + ':check:' + failed.id : key,
      payload:{plate,endDate,effective,businessTxnNo:txn.txnNo,selectiveDownload:true,
        ...(machines ? { receiptRetryMachines:machines.join(','), receiptQueryId:step.receiptRead?.queryId } : {}),
        ...(failed ? { originalDownloadId:prior?.id, previousDownloadId:failed.id } : {})}
    }, user);
    try {
      const task = step.downloadOperationId && step.downloadOperationId !== prior?.id
        ? await this.opRepo.findOne({where:{tenantId:txn.tenantId,id:step.downloadOperationId}}) : prior;
      if (!task && step.downloadOperationId) return stop('找不到原设备任务，请核对原流水。');
      if (!task) {
        step.downloadOperationId = (await create(expected)).id;
        return wait('有效期已回读，正在等待各授权通道的下载回执。');
      }
      if (task.kind !== 'download_vehicle' || task.database !== database || task.sourceRecordId !== issue ||
          task.payload.plate !== plate || task.payload.endDate !== endDate || task.payload.businessTxnNo !== txn.txnNo)
        return stop('设备任务与原流水的车牌、登记或有效期不符，请核对车辆档案。');
      step.downloadOperationId = task.id;
      if (task.status === 'pending' || task.status === 'running')
        return wait('有效期已回读，正在等待各授权通道的下载回执。');
      if (task.status === 'completed') {
        const r = task.result;
        if (r?.verified === true && r.channelEvidenceVersion === 1 && r.deviceVerification === 'confirmed' &&
            r.plate === plate && String(r.issueId) === issue && r.endDate === endDate &&
            (!task.payload.effective || task.payload.effective === r.effective) &&
            (!expected || parkingDownloadsCovered(database,expected,r.effective)) &&
            parkingDownloadsCovered(database,r.effective,r.download)) {
          step.status='done'; step.note='有效期至 '+endDate+'，各授权通道已回读';
          delete step.deviceWait; delete step.deviceNext; delete step.deviceQuery; delete step.deviceTimeoutAt; return;
        }
      }
      const error = task.lastError || '';
      if (task.status !== 'completed' && !/队列和车辆下载位|未确认通道|授权通道与本次任务不一致|未确认全部授权通道|超时|离线|连接失败/.test(error))
        return stop('有效期已回读，设备任务 #'+task.id+'：'+(error || '未返回有效状态')+'。请核对车辆档案和设备配置。');
      const channels = error.match(/未确认通道[：:]([0-9、, ]+)/)?.[1];
      if (task.status === 'failed' && channels && task.completedAt) {
        step.deviceTimeoutAt = new Date(task.completedAt).toISOString();
      }
      const note = '有效期已回读，'+(channels ? '待确认通道 '+channels : '等待核对当前授权和设备回执');
      const due = new Date(task.completedAt ?? task.requestedAt).getTime() +
        [2,5,15,30,60][Math.min(4,step.deviceAttempts ?? 0)] * 60_000;
      if (due > Date.now()) return wait(note,due);
      if (txn.status !== 'paid' || txn.snapshot?.reversedByTxnNo ||
          await hasLaterParkingPayment(this.txnRepo.manager,txn.tenantId,txn.id,plateKey(plate)))
        return stop('收款已变化或已有后续续费，请核对最新流水，未按旧日期补发。');
      const query = step.deviceQuery ? await this.issuance.getParkingQuery(step.deviceQuery,user)
        : await this.issuance.createParkingQuery({term:plate,database},user);
      step.deviceQuery = query.id;
      if (query.status === 'pending' || query.status === 'running') return wait(note+'，正在查询当前授权。');
      delete step.deviceQuery;
      if (query.status !== 'completed' || !query.completedAt || Date.now()-new Date(query.completedAt).getTime()>180_000)
        return wait(note+'，现场查询未完成，系统稍后再查。',Date.now()+120_000);
      const rows = query.rows.filter(row=>row.database===database)
        .map(row=>Object.fromEntries(Object.entries(row.fields).map(([k,v])=>[k.toLowerCase(),v])))
        .filter(f=>String(f.p_plate || '').trim().toUpperCase()===plate);
      const f=rows[0], current=String(f?.p_effective || '');
      if (query.term!==plate || rows.length!==1 || String(f.p_id)!==issue ||
          (String(f.car_zt)!=='1' && !(database==='parking2' && String(f.car_zt)==='0' && phaseTwoReceipts(f).complete)) ||
          String(f.end_time || '').slice(0,10)!==endDate)
        return stop('原登记或到期日已变化，请核对车辆档案与最新流水，未覆盖现场数据。');
      if (!parkingDownloadsCovered(database,expected || current,current))
        return stop('原授权通道已减少或不可识别，请在车辆档案核实车库授权。');
      let machines: number[] | undefined;
      if (database === 'parking2') {
        const { complete, ...states } = phaseTwoReceipts(f);
        const at = new Date(query.completedAt);
        if (!Number.isFinite(at.getTime()) || (task.completedAt && at < new Date(task.completedAt)))
          return wait('原设备任务之后没有新回执，等待重新查询。', Date.now()+120_000);
        step.receiptRead = { queryId:query.id, at:at.toISOString(), ...states };
        if (complete) {
          step.status='done';
          step.note='只读复查 #'+query.id+' 已确认通道 '+states.confirmed.join('、')+'，有效期至 '+endDate+'，无需补发';
          delete step.deviceWait; delete step.deviceNext; delete step.deviceTimeoutAt;
          return;
        }
        machines = states.failed;
        if (!machines.length) {
          const reason = states.confirmed.length && !states.pending.length && !states.unknown.length && String(f.car_zt) === '1'
            ? '当前授权通道已确认，但车辆仍待下载，请核对历史通道'
            : f.pmsmeta__deviceread == null ? '请将停车网关助手升级至 2.6.25 后复查'
            : states.unknown.length ? '回执不完整，请核对车辆档案及现场队列' : '现场队列仍在处理';
          return wait('有效期已回读，'+reason+'，未补发。', Date.now()+120_000);
        }
      }
      const next = await create(current,task,machines);
      step.downloadOperationId=next.id;
      step.deviceAttempts=(step.deviceAttempts ?? 0)+1;
      return wait(machines ? '复查后仅补发失败通道 '+machines.join('、') : note+'，仅补发未确认通道。');
    } catch (err) {
      const message=err instanceof Error ? err.message : '';
      if (/助手|网关|离线|超时|连接失败|停车查询不存在/.test(message)) {
        if (/停车查询不存在/.test(message)) delete step.deviceQuery;
        return wait('有效期已回读，等待现场助手恢复后自动核对。',Date.now()+120_000);
      }
      throw err;
    }
  }

  private async confirmDatedDownload(txn: BusinessTransaction, step: ExecutionStep, database: 'parking1' | 'parking2',
    plate: string, issue: string, endDate: string, mode: SyncMode, effective?: string, purpose = 'renew-download', resumeToken?: string, manualRenewalCheck = false) {
    const idempotencyKey = `biz:${txn.txnNo}:${purpose}:${database}:${issue}`;
    const prior = await this.opRepo.findOne({ where: { tenantId: txn.tenantId, idempotencyKey } });
    if (mode === 'on' && purpose === 'renew-download' && (!manualRenewalCheck || (database==='parking2' && prior))) {
      return this.reconcileRenewalDevice(txn,step,database,plate,issue,endDate,effective,idempotencyKey,prior);
    }
    if (!prior && mode !== 'on') { step.status = 'dry_run'; step.note = '将核对续期后的设备下发'; return; }
    let task = prior ?? await this.issuance.createParkingOperation({ database, kind: 'download_vehicle', sourceRecordId: issue,
      idempotencyKey, payload: { plate, endDate, ...(effective ? { effective } : {}), ...(manualRenewalCheck || purpose === 'registration-recheck' ? { selectiveDownload: true } : {}), businessTxnNo: txn.txnNo } },
      { id: txn.createdBy ?? 0, tenantId: txn.tenantId } as AuthUser);
    if (resumeToken && mode === 'on' && (task.status === 'failed' ||
        (task.status === 'completed' && !(task.result?.verified === true && task.result.channelEvidenceVersion === 1 &&
          task.result.deviceVerification === 'confirmed' && task.result.plate === plate && String(task.result.issueId) === issue &&
          task.result.endDate === endDate && (!effective || task.result.effective === effective) &&
          parkingDownloadsCovered(database, task.result.effective, task.result.download))))) {
      const previous = step.downloadOperationId && step.downloadOperationId !== task.id
        ? await this.opRepo.findOne({ where: { id: step.downloadOperationId, tenantId: txn.tenantId } }) : null;
      if (previous && previous.status !== 'failed') task = previous;
      else task = await this.issuance.createParkingOperation({ database, kind: 'download_vehicle', sourceRecordId: issue,
        idempotencyKey: `${idempotencyKey}:resume:${resumeToken}`, payload: { plate, endDate, ...(effective ? { effective } : {}),
          businessTxnNo: txn.txnNo, selectiveDownload: true, originalDownloadId: prior?.id } },
        { id: txn.createdBy ?? 0, tenantId: txn.tenantId } as AuthUser);
    }
    step.downloadOperationId = task.id;
    const result = task.result;
    if (task.status === 'completed' && result?.verified === true && result.channelEvidenceVersion === 1 &&
        result.deviceVerification === 'confirmed' && result.plate === plate && String(result.issueId) === issue &&
        result.endDate === endDate && (!effective || result.effective === effective) &&
        parkingDownloadsCovered(database, result.effective, result.download)) {
      step.status = 'done'; step.note = `有效期至 ${endDate}，各授权通道已回读`; return;
    }
    step.status = task.status === 'pending' || task.status === 'running' ? 'waiting' : 'manual';
    step.note = `有效期已回读，设备下发任务 #${task.id} ${step.status === 'waiting' ? '等待逐机确认' : '缺少有效的逐机回执'}`;
  }

  private async runSystems(txn: BusinessTransaction, prev: ExecutionState, mode: SyncMode, attempts: number,
    plate: string, targetEndDate: string | null, systems: ParkingSystemRef[]) {
    const legacyStart = (txn.snapshot?.parking as { legacyStartDate?: string } | undefined)?.legacyStartDate;
    const paidClass = (txn.snapshot?.parking as { vehicleClass?: string } | undefined)?.vehicleClass;
    const renewalIdentity = paidClass && legacyRegistrationProfile(paidClass)?.identity;
    const old = new Map((prev.steps ?? []).map((s) => [s.key, s]));
    const locals = systems.filter((s) => s.kind === 'local');
    const amounts = splitAmountCents(txn.amountCents, locals.length);
    const steps: ExecutionStep[] = [];
    for (const sys of systems) {
      const key = stepKey(sys);
      const was = old.get(key);
      const step: ExecutionStep = { ...was, key, label: sys.label, kind: sys.kind, status: 'pending', operationId: was?.operationId ?? null, note: null };
      steps.push(step);
      if (was?.status === 'done') { Object.assign(step, was); continue; }
      delete step.verifiedFamilyEnd;
      try {
        if (sys.kind === 'deliyun') {
          const found = await this.deliyun.findVehiclesByPlate(plate, sys.park);
          const plan = planDeliyunRenewal({ plate, targetEndDate, rows: found.rows.map((r) => ({ id: r.id, plate: r.plate, endDate: r.endDate, cardPoolId: r.cardPoolId })) });
          if (plan.action === 'manual') { step.status = 'manual'; step.note = plan.reason; continue; }
          if (plan.action === 'noop') { step.status = 'done'; step.note = plan.reason; continue; }
          if (mode !== 'on') { step.status = 'dry_run'; step.note = `将把 ${plan.previousEndDate} 续到 ${plan.endDate}`; continue; }
          const result = await this.deliyun.renewVehicle({ vehicleId: plan.vehicleId, plate, previousEndDate: plan.previousEndDate, endDate: plan.endDate, parkName: sys.park });
          const op = await this.opRepo.save(this.opRepo.create({
            tenantId: txn.tenantId, kind: 'renew_vehicle', database: 'deliyun', idempotencyKey: `biz:${txn.txnNo}:${key}:${attempts}`,
            sourceRecordId: plan.vehicleId, pmsUserId: null,
            payload: { plate, previousEndDate: plan.previousEndDate, endDate: plan.endDate, businessTxnNo: txn.txnNo, park: sys.park },
            expected: { previousEndDate: plan.previousEndDate }, result: result as unknown as Record<string, unknown>,
            status: 'completed', attempt: 1, requestedAt: new Date(), completedAt: new Date(),
            leaseAgentKey: null, leaseExpiresAt: null, lastError: null, rollbackOfOperationId: null,
            createdBy: txn.createdBy, updatedBy: txn.createdBy,
          }));
          step.status = 'done'; step.operationId = op.id; step.note = `已续到 ${plan.endDate}（已回读）`;
          continue;
        }
        // 本地旧库：先看上一轮建的任务有没有结果
        if (step.operationId) {
          const op = await this.opRepo.findOne({ where: { id: step.operationId, tenantId: txn.tenantId } });
          if (prev.deviceRecovery && op?.status !== 'completed') {
            step.status='manual'; step.note='原续期回执状态已变化，未重复续费，请核对原流水。'; continue;
          }
          if (op?.status === 'completed') {
            const actual = op.result?.endDate;
            if (prev.deviceRecovery && (op.kind !== 'renew_vehicle' || op.database !== sys.database ||
                op.sourceRecordId !== sys.sourceRecordId || op.payload.businessTxnNo !== txn.txnNo ||
                op.result?.verified !== true || op.result.plate !== plate || String(op.result.issueId) !== sys.sourceRecordId)) {
              step.status='manual'; step.note='原续期回执与本单不匹配，请核对原流水。';
            } else if ((op.result?.pmsBindings as { needsReview?: boolean } | undefined)?.needsReview) {
              step.status = 'manual';
              step.note = '现场续期已完成，车位卡片绑定待核对';
            } else if (!targetEndDate || actual !== targetEndDate || (legacyStart && op.result?.startDate !== legacyStart) || (renewalIdentity && op.result?.identity !== renewalIdentity)) {
              step.status = 'manual';
              step.note = `现场助手回读到期日 ${actual || '未返回'}，本次提交到期日 ${targetEndDate || '未填写'}，请核对旧库有效期和车辆类别`;
            } else {
              if (renewalIdentity === '亲情车' && op.result?.verified === true) step.verifiedFamilyEnd = targetEndDate;
              await this.confirmDatedDownload(txn, step, sys.database, plate, sys.sourceRecordId, targetEndDate, mode,
                typeof op.result?.effective === 'string' ? op.result.effective : undefined, 'renew-download', prev.resumeToken);
            }
            continue;
          }
          if (op && (op.status === 'pending' || op.status === 'running')) { step.status = 'waiting'; step.note = '现场助手处理中'; continue; }
          if (op?.status === 'failed') {
            step.status = 'manual';
            step.note = `续期任务 #${op.id}：${op.lastError || '现场未返回成功回执'}。请核对这辆车的有效期，再继续原流水。`;
            if (!prev.recheckRegistrationDownload || !targetEndDate) continue;
            const user = { id: txn.createdBy ?? 0, tenantId: txn.tenantId } as AuthUser;
            const queryId = prev.downloadQueryIds?.[key];
            const query = queryId ? await this.issuance.getParkingQuery(queryId, user)
              : await this.issuance.createParkingQuery({ term: plate, database: sys.database }, user);
            prev = { ...prev, downloadQueryIds: { ...prev.downloadQueryIds, [key]: query.id } };
            if (['pending','running'].includes(query.status)) {
              step.status = 'waiting'; step.note = `正在按原任务 #${op.id} 核对旧库日期`; continue;
            }
            if (query.status !== 'completed' || query.term !== plate) {
              step.note = query.error || '旧库查询未完成，请检查现场助手后再次继续'; continue;
            }
            const matches = query.rows.filter(r => r.database === sys.database)
              .map(r => Object.fromEntries(Object.entries(r.fields).map(([k,v]) => [k.toLowerCase(),v])))
              .filter(f => String(f.p_plate || '').trim().toUpperCase() === plate);
            const fields = matches.length === 1 ? matches[0] : null;
            const receipts = fields && sys.database === 'parking2' ? phaseTwoReceipts(fields) : null;
            const readAt = new Date(query.completedAt ?? 0);
            const downloaded = receipts?.complete && Date.now() - readAt.getTime() <= 180000 &&
              (!op.completedAt || readAt >= new Date(op.completedAt));
            if (!fields || String(fields.p_id) !== sys.sourceRecordId || (String(fields.car_zt) !== '1' && !downloaded)) {
              step.note = '原车辆登记已变化，请在车辆档案核对车牌、状态及归属'; continue;
            }
            const actual = String(fields.end_time || '').slice(0,10);
            if (actual !== targetEndDate && prev.resumeToken &&
                await this.issuance.resumeOriginalRenewal(op.id,txn.tenantId,sys.sourceRecordId,plate,actual,targetEndDate,prev.resumeToken,txn.updatedBy ?? txn.createdBy ?? 0)){
              step.status='waiting';step.note=`仍为原到期日，已恢复原续期任务 #${op.id}`;continue;
            }
            if (String(fields.end_time).replace('T',' ') !== targetEndDate+' 23:59:59' || (legacyStart && String(fields.sart_time || '').slice(0,10) !== legacyStart)
              || (renewalIdentity && (fields.car_beand ?? fields.car_brand) !== renewalIdentity)) {
              step.note = `旧库到期日 ${actual || '未知'}，原单到期日 ${targetEndDate}。请在车辆档案核对日期、类别和原收费回执，修正后继续核对。`; continue;
            }
            if (renewalIdentity === '亲情车') step.verifiedFamilyEnd = targetEndDate;
            if (downloaded && receipts) {
              const { confirmed, failed, pending, unknown } = receipts;
              step.receiptRead = { queryId:query.id, at:readAt.toISOString(), confirmed, failed, pending, unknown };
              step.status='done';
              step.note='已核对授权，有效至 '+targetEndDate;
              continue;
            }
            await this.confirmDatedDownload(txn, step, sys.database, plate, sys.sourceRecordId, targetEndDate, mode, String(fields.p_effective || ''), 'renew-download', prev.resumeToken, true);
            continue;
          }
          if (!op) { step.status = 'manual'; step.note = `找不到原续期任务 #${step.operationId}，请核对原流水和旧库日期`; continue; }
        }
        if (prev.deviceRecovery) { step.status='manual'; step.note='未找到已完成的原续期回执，未重新续费。'; continue; }
        const plan = planLocalRenewal({ previousEndDate: sys.previousEndDate, targetEndDate });
        if (plan.action === 'manual') { step.status = 'manual'; step.note = plan.reason ?? null; continue; }
        if (plan.action === 'noop' && !legacyStart && !renewalIdentity && targetEndDate) {
          await this.confirmDatedDownload(txn, step, sys.database, plate, sys.sourceRecordId, targetEndDate, mode, undefined, 'renew-download', prev.resumeToken); continue;
        }
        if (mode !== 'on') { step.status = 'dry_run'; step.note = `将经现场助手把 ${(sys.previousEndDate || '无到期日').slice(0, 10)} 续到 ${targetEndDate}`; continue; }
        const created = await this.issuance.createParkingOperation({
          database: sys.database, kind: 'renew_vehicle', sourceRecordId: sys.sourceRecordId,
          idempotencyKey: `biz:${txn.txnNo}:${key}:1`,
          payload: { plate, ...(renewalIdentity ? { renewalIdentity, vehicleClass: paidClass } : {}), ...(legacyStart ? { startDate: legacyStart } : {}), endDate: targetEndDate, previousEndDate: (sys.previousEndDate || '').slice(0, 10), amount: amounts[locals.indexOf(sys)] / 100, businessTxnNo: txn.txnNo },
        } as never, { id: txn.createdBy ?? 0, tenantId: txn.tenantId } as unknown as AuthUser);
        step.operationId = Number((created as { id?: number }).id) || null;
        step.status = 'waiting'; step.note = '已交给现场助手';
      } catch (error) {
        const { status, message } = classifyFailure(error, attempts);
        step.status = status === 'manual' ? 'manual' : 'failed';
        step.note = message;
        if (status === 'retry') step.status = 'pending';
      }
    }
    const status = aggregateSteps(steps);
    const waiting = steps.some((s) => s.status === 'waiting');
    const retrying = steps.some((s) => s.status === 'pending');
    const finalStatus: ExternalSyncStatus = retrying ? (attempts >= 3 ? 'failed' : 'retry') : status;
    const problems = steps.filter((s) => ['manual', 'failed', 'pending'].includes(s.status)).map((s) => `[${s.label}] ${s.note || s.status}`);
    // 等待现场助手时按设备指定时间复查，未指定则五秒后允许复查，不增加失败次数
    const wake = steps.filter(s=>s.status==='waiting').map(s=>s.deviceNext ?? Date.now()+5000);
    const nextAt = waiting ? new Date(Math.min(...wake)).toISOString() : retrying ? nextRetryAt(attempts).toISOString() : null;
    return this.finish(txn, finalStatus, {
      ...prev, mode, attempts: waiting && !retrying ? attempts - 1 : attempts, steps, nextAt,
      lastError: problems.length ? problems.join('；') : null,
    });
  }

  /** 新办付费车：审核凭证 → 双库查重 → 稳定幂等新增 → 回读 → 设备确认。 */
  private async runRegistration(txn: BusinessTransaction, prev: ExecutionState, mode: SyncMode, attempts: number,
    plate: string, endDate: string | null) {
    const user = { id: txn.createdBy!, tenantId: txn.tenantId } as AuthUser;
    const steps: ExecutionStep[] = [];
    const legacyStart = (txn.snapshot?.parking as { legacyStartDate?: string } | undefined)?.legacyStartDate;
    const wait = () => this.finish(txn, 'queued', { ...prev, mode, attempts: attempts - 1, steps,
      nextAt: new Date(steps.some(s=>s.deviceWait) ? Math.min(...steps.filter(s=>s.status==='waiting').map(s=>s.deviceNext ?? Date.now()+5000)) : Date.now()+5000).toISOString(), lastError: null });
    try {
      const reference = txn.snapshot?.intake as { id?: number; shopBuildingId?: number } | undefined;
      const intakeId = Number(reference?.id);
      const intake = await this.txnRepo.manager.getRepository(VehicleIntake).findOne({ where: { id: intakeId || 0, tenantId: txn.tenantId } });
      if (!intake || intake.kind !== 'paid' || intake.status !== 'approved' || intake.houseId !== txn.houseId ||
          (intake.shopBuildingId ?? null) !== (reference?.shopBuildingId ?? null) ||
          intake.transactionId !== txn.id || intake.plate !== plate) throw new BadRequestException('新车资料未通过审核或与原收款记录不一致，禁止自动开通');
      if (!plate || !endDate || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) || !txn.startDate || !txn.createdBy) throw new BadRequestException('新车登记缺少车牌、有效期或原办理人');
      // The original quote starts a new registration on the payment day unless a date was specified.
      const registrationStart = legacyStart || txn.startDate;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(registrationStart) || registrationStart > endDate) throw new BadRequestException('新车登记开始日期无效或晚于到期日');
      const property = intake.houseId == null ? null : await this.txnRepo.manager.getRepository(House).findOne({
        where: { tenantId: txn.tenantId, id: intake.houseId }, relations: { building: true, unit: true },
      });
      const shop = intake.shopBuildingId == null ? null : await this.txnRepo.manager.getRepository(Building).findOneBy({
        tenantId: txn.tenantId, id: intake.shopBuildingId, buildingType: 'shop',
      });
      const building = shop ?? property?.building;
      if ((!shop && !property?.roomNo?.trim()) || !building || building.tenantId !== txn.tenantId ||
          building.communityId !== intake.communityId || building.communityId !== txn.communityId ||
          !building.buildingNo?.trim()) {
        throw new BadRequestException('原登记的房产或所属小区已变更，请核对后重试原流水');
      }
      const parts = [building.lane, building.buildingNo, property?.unit?.unitNo, property?.roomNo]
        .map(value => value?.trim()).filter((value): value is string => !!value);
      const numericHome = !shop && parts.every(value => /^\d+$/.test(value));
      const ownerAddress = shop ? (shop.shopName?.trim() || shop.buildingNo.trim()) :
        (numericHome ? parts.map(value => value.replace(/^0+(?=\d)/, '')) : parts).join('/');
      // 旧库的 owner_Name 是 varchar(20)，不同房产共用同名门牌时仍须独立。
      // 常规住宅沿用既有编码；商铺、公寓保留完整地址，并以房产 ID 区分同名档案。
      const ownerRoom = shop ? `PMS-S${shop.id}` : numericHome && !property?.unitId && building.lane && Buffer.byteLength(ownerAddress) <= 20
        ? ownerAddress : `PMS-${property!.id}`;
      if (Buffer.byteLength(ownerAddress, 'utf8') > 80) throw new BadRequestException('房产地址超过旧停车库地址栏长度，请核对原登记');
      const selected = [...new Set(intake.garages)];
      const defs = selected.map(key => findParkingTarget(key));
      if (!defs.length || defs.some(d => !d)) throw new BadRequestException('新车登记未选择有效车库');
      // 不把其它德立云场套入枫桦人防新增接口；未选择人防不访问德立云。
      if (defs.some(d => d!.system !== 'local' && d!.key !== 'deliyun:枫桦景苑')) throw new BadRequestException('该云停车场没有已验证的新增协议，未执行；不能套用枫桦人防接口');
      const civil = selected.includes('deliyun:枫桦景苑');
      if (civil && (!intake.garageNumbers.civil?.trim() || !selected.some(k => k === 'local:phase2_parking' || k === 'local:phase2_main_garage'))) throw new BadRequestException('人防新办须明确人防车位号并同时选择二期地面入口');
      const databases = [...new Set(defs.filter(d => d!.system === 'local').map(d => d!.database!))];
      const garages = selected.flatMap(k => k === 'local:phase1_parking' ? ['phase1'] : k === 'local:phase2_parking' ? ['phase2'] : k === 'local:phase2_main_garage' ? ['phase2', 'main'] : []);
      if (garages.includes('main') && !intake.garageNumbers.main?.trim()) throw new BadRequestException('大车库新办缺少车位号，未执行');
      // 收费在扫码前完成时，登记单类别可为空；原收款快照才是已确认收费口径。
      const quotedClass = (txn.snapshot?.estimate as { vehicleClass?: unknown } | undefined)?.vehicleClass;
      const vehicleClass = (typeof quotedClass === 'string' ? quotedClass.trim() : '') || intake.vehicleClass?.trim() || String(txn.snapshot?.ruleName ?? '').trim();
      if (vehicleClass === '置业泊位' && (!isBerthPair(selected) || !intake.garageNumbers.civil?.trim()))
        throw new BadRequestException('置业泊位需要二期地面、人防授权和人防车位号，未执行');
      const legacyProfile = legacyRegistrationProfile(vehicleClass);
      if (!legacyProfile) throw new BadRequestException('新办车辆类别无法对应停车库授权类型，请核对');
      const { identity, carType } = legacyProfile;
      if (identity === '亲情车') throw new BadRequestException('亲情车须走亲情车登记及凭证审核流程，不能按付费新车直接开通；原收款保留待核对，不会重复收费');
      const adds: Array<(Pick<ParkingOperation, 'id' | 'status' | 'result'> & { lastError?: string | null }) | null> = await Promise.all(databases.map(database => this.opRepo.findOne({ where: { tenantId: txn.tenantId, idempotencyKey: `biz:${txn.txnNo}:register:${database}` } })));
      if (mode !== 'on') return this.finish(txn, 'dry_run', { ...prev, mode, attempts, nextAt: null, lastError: null,
        result: { action: 'add_vehicle', plate, endDate, systems: defs.map(d => d!.label) } });
      // 幂等任务已存在时直接读取，不要求重新查重（新增后当然会查到自己）。
      let query: Awaited<ReturnType<AccessCardIssuanceService['getParkingQuery']>> | null = null;
      if (adds.some(op => !op)) {
        if (adds.some(Boolean)) throw new BadRequestException('部分车库已创建登记任务，其余未建；为避免跨库重复新增已停止，请核对原任务');
        query = prev.registrationQueryId ? await this.issuance.getParkingQuery(prev.registrationQueryId, user) : await this.issuance.createParkingQuery({ term: plate }, user);
        prev = { ...prev, registrationQueryId: query.id };
        if (query.status === 'pending' || query.status === 'running') { steps.push({ key: 'registration:check', kind: 'local', label: '一期、二期车牌查重', status: 'waiting', operationId: null, note: '等待现场助手查重，尚未新增' }); return wait(); }
        if (query.status !== 'completed') throw new BadRequestException('现场车牌查重失败，未执行新增，请核对后重试');
        if (exactParkingPlateMatches(query.rows, plate).length) {
          return this.finish(txn, 'manual', { ...prev, mode, attempts, steps, nextAt: null,
            lastError: `车牌 ${plate} 已存在，已收款，未重复新增。请核对原流水和车辆有效期，勿再次收款。` });
        }
        assertFreshParkingPlateCheck(query as never, plate);
      }
      let registrationPhone = intake.ownerPhone || intake.contactPhone;
      for (let index = 0; index < databases.length; index++) {
        const database = databases[index];
        const label = database === 'parking1' ? '一期停车库' : '二期停车库';
        const effective = Array(256).fill('0');
        const channels = database === 'parking1' ? [5, 7] : garages.includes('main') ? [9, 11, 13, 15, 17, 19, 21] : [9, 11, 13];
        channels.forEach(c => effective[c - 1] = '1');
        const bits = effective.join('');
        let add = adds[index];
        if (!add) add = await this.issuance.createParkingOperation({ database, kind: 'add_vehicle',
          idempotencyKey: `biz:${txn.txnNo}:register:${database}`,
          payload: { plate, ownerRoom, ownerName: intake.ownerName || ownerRoom, ownerAddress,
            ownerPhone: intake.contactPhone || intake.ownerPhone, identity, carType, amount: index === 0 ? txn.amountCents / 100 : 0,
            startDate: registrationStart, endDate, effective: bits, download: '0'.repeat(256), state: 1,
            garages: [...new Set(garages.filter(g => database === 'parking1' ? g === 'phase1' : g !== 'phase1'))],
            garageNumbers: intake.garageNumbers, spaces: database === 'parking2' ? intake.garageNumbers.main || '' : '',
            duplicateCheckQueryId: query!.id, businessTxnNo: txn.txnNo, note: `操作来源：PMS系统；新办流水 ${txn.txnNo}` },
        }, user);
        const step: ExecutionStep = { key: `registration:${database}`, kind: 'local', label, status: 'waiting', operationId: add.id, note: '等待现场助手新增登记并回读' };
        steps.push(step);
        if (add.status === 'failed') { step.status = 'manual'; step.note = add.lastError || '新增任务失败；保留原任务，禁止重复新增'; continue; }
        if (add.status !== 'completed') continue;
        const result = add.result;
        if (!result || result.verified !== true || result.plate !== plate || result.endDate !== endDate || (legacyStart && result.startDate !== legacyStart) || result.effective !== bits || Number(result.state) !== 1 || !result.issueId) {
          step.status = 'manual'; step.note = '新增后车牌、到期日、有效状态或授权回读不一致，未下发设备'; continue;
        }
        if (database === 'parking2') registrationPhone = String(result.ownerPhone || result.phone || intake.contactPhone || registrationPhone || '');
        let download: (Pick<ParkingOperation, 'id' | 'status' | 'result'> & { lastError?: string | null }) | null = await this.opRepo.findOne({ where: { tenantId: txn.tenantId, idempotencyKey: `biz:${txn.txnNo}:register-download:${database}` } });
        if (!download) download = await this.issuance.createParkingOperation({ database, kind: 'download_vehicle', sourceRecordId: String(result.issueId),
          idempotencyKey: `biz:${txn.txnNo}:register-download:${database}`, payload: { plate, effective: bits, endDate, businessTxnNo: txn.txnNo, selectiveDownload: true } }, user);
        step.operationId = download.id; step.note = '旧库已新增并回读，等待停车设备下发确认';
        if (database === 'parking2' && mode === 'on' && download.status === 'failed' &&
            /队列和车辆下载位|未确认通道|超时/.test(download.lastError ?? '')) {
          const previous = prev.steps?.find(s=>s.key===step.key && s.operationId===download.id);
          if (previous?.status==='done') { Object.assign(step,previous); continue; }
          if (previous) Object.assign(step,previous);
          const original = await this.opRepo.findOne({where:{tenantId:txn.tenantId,id:download.id}});
          if (!original) { step.status='manual';step.note='未找到原下发记录，请核对原单';continue; }
          await this.reconcileRenewalDevice(txn,step,database,plate,String(result.issueId),endDate,bits,
            'biz:'+txn.txnNo+':register-download:'+database,original);
          continue;
        }
        if (download.status === 'failed') { step.status = 'manual'; step.note = download.lastError || '设备下发失败，旧库登记保留，禁止重复新增'; }
        const confirmed = download.result?.verified === true && download.result?.deviceVerification === 'confirmed' &&
          download.result?.channelEvidenceVersion === 1 && download.result.plate === plate &&
          String(download.result.issueId) === String(result.issueId) && download.result.endDate === endDate &&
          download.result.effective === bits && parkingDownloadsCovered(database, bits, download.result?.download);
        if ((download.status === 'failed' || (download.status === 'completed' && !confirmed)) && prev.recheckRegistrationDownload) {
          step.status = 'manual';
          const queryId = prev.downloadQueryIds?.[database];
          const query = queryId ? await this.issuance.getParkingQuery(queryId, user)
            : await this.issuance.createParkingQuery({ term: plate, database }, user);
          prev = { ...prev, downloadQueryIds: { ...prev.downloadQueryIds, [database]: query.id } };
          if (query.status === 'pending' || query.status === 'running') {
            step.status = 'waiting'; step.note = '正在核对旧库登记和通道下载状态';
            continue;
          }
          if (query.status !== 'completed' || query.term !== plate) {
            step.note = query.error || '现场查询失败，请重试核对';
            continue;
          }
          const matches = query.rows.filter(row => row.database === database)
            .map(row => Object.fromEntries(Object.entries(row.fields).map(([key, value]) => [key.toLowerCase(), value])))
            .filter(fields => String(fields.p_plate ?? '').trim().toUpperCase() === plate);
          const fields = matches.length === 1 ? matches[0] : null;
          if (!fields || String(fields.p_id) !== String(result.issueId) || String(fields.end_time).slice(0, 10) !== endDate ||
              fields.p_effective !== bits) {
            step.note = '现场登记与原任务的车辆、期限或授权不一致，请核对';
            continue;
          }
          await this.confirmDatedDownload(txn, step, database, plate, String(result.issueId), endDate, mode, bits, 'registration-recheck', prev.resumeToken);
        } else if (download.status === 'completed') {
          if (confirmed) { step.status = 'done'; step.note = `已新增至 ${endDate}，旧库回读及停车设备下发确认完成`; }
          else { step.status = 'manual'; step.note = '设备任务结束但没有有效设备确认，不能标为已生效'; }
        }
      }
      if (steps.some(s => s.status === 'manual')) return this.finish(txn, 'manual', { ...prev, mode, attempts, steps, nextAt: null, lastError: steps.filter(s => s.status === 'manual').map(s => `[${s.label}] ${s.note}`).join('；') });
      if (civil && steps.every(s => s.status === 'done')) {
        steps.push(await this.runCivilRegistration(txn, plate, ownerAddress, intake.garageNumbers.civil, endDate, registrationPhone));
        if (steps.some(s => s.status === 'manual')) return this.finish(txn, 'manual', { ...prev, mode, attempts, steps, nextAt: null, lastError: steps.at(-1)!.note });
      }
      if (steps.every(s => s.status === 'done')) {
        if (txn.snapshot.propertySpaces && txn.snapshot.propertyContact) {
          // 回家补资料的登记可能先收款，按最终获准开通的车牌、联系手机写入卡片。
          txn.snapshot = {...txn.snapshot, vehicle:{...txn.snapshot.vehicle as object,plateNo:plate},
            propertyContact:{...txn.snapshot.propertyContact as object,contactPhone:intake.contactPhone || null}};
        }
        return this.finish(txn, 'synced', { ...prev, mode, attempts, steps, nextAt: null, lastError: null });
      }
      return wait();
    } catch (error) {
      const failure = classifyFailure(error, attempts);
      return this.finish(txn, failure.status, { ...prev, mode, attempts, steps, lastError: failure.message,
        nextAt: failure.status === 'retry' ? nextRetryAt(attempts).toISOString() : null });
    }
  }

  /** 仅枫桦人防：新增前查重，持久记录再调用；未知写结果不自动重放。 */
  private async runCivilRegistration(txn: BusinessTransaction, plate: string, ownerRoom: string, parkingSpace: string, endDate: string, ownerPhone?: string | null): Promise<ExecutionStep> {
    const step: ExecutionStep = { key: 'registration:deliyun:枫桦景苑', kind: 'deliyun', label: '二期人防车库', status: 'manual', operationId: null, note: null };
    const idempotencyKey = `biz:${txn.txnNo}:register:deliyun:枫桦景苑`;
    const existing = await this.opRepo.findOne({ where: { tenantId: txn.tenantId, idempotencyKey } });
    if (existing) {
      step.operationId = existing.id;
      if (existing.status === 'completed' && existing.result?.verified === true && existing.result?.plate === plate && existing.result?.ownerRoom === ownerRoom && existing.result?.parkingSpace === parkingSpace && existing.result?.endDate === endDate) { step.status = 'done'; step.note = '人防新增已回读核对，不重复新增'; }
      else step.note = '人防已有原新增任务，执行结果未确认；保留任务，禁止自动重放，请核对后处理';
      return step;
    }
    let op: ParkingOperation | null = null;
    try {
      const found = await this.deliyun.findVehiclesByPlate(plate, '枫桦景苑');
      if (found.rows.length) { step.note = '德立云已有该车牌，不能将他人或已有车辆当作新车覆盖；请核对原登记'; return step; }
      op = await this.opRepo.save(this.opRepo.create({ tenantId: txn.tenantId, database: 'deliyun', kind: 'add_vehicle', idempotencyKey,
        payload: { plate, ownerRoom, parkingSpace, endDate, businessTxnNo: txn.txnNo, park: '枫桦景苑' }, expected: {}, sourceRecordId: null, pmsUserId: null,
        status: 'running', attempt: 1, requestedAt: new Date(), completedAt: null, result: null,
        leaseAgentKey: null, leaseExpiresAt: null, lastError: null, rollbackOfOperationId: null, createdBy: txn.createdBy, updatedBy: txn.createdBy }));
      step.operationId = op.id;
      // 现有人防新增接口始期固定为办理当天；历史起期不能悄悄改成今天。
      const today = shanghaiDateOnly(new Date());
      if (String(txn.startDate).slice(0, 10) !== today) throw new BadRequestException('人防新增接口仅支持办理当天起效；此单起期不是今天，未调用新增，请核对');
      const created = await this.deliyun.setCivilDefenseAuthorization({ plate, authorized: true, createOnly: true, ownerRoom, ownerPhone, parkingSpace, beginDate: txn.startDate!, endDate, remark: '来自PMS' });
      const after = await this.deliyun.findVehiclesByPlate(plate, '枫桦景苑');
      const row = after.rows[0];
      if (!created.verified || !created.created || after.rows.length !== 1 || row.id !== created.vehicleId || row.plate !== plate ||
          row.ownerName !== ownerRoom || row.cardNo !== parkingSpace || row.endDate !== endDate || !row.civilDefenseAuthorized) throw new BadRequestException('人防已发出新增但车牌、房号、车位、日期或授权回读不一致；请核对原任务，勿重复新增');
      op.status = 'completed'; op.completedAt = new Date(); op.sourceRecordId = created.vehicleId;
      op.result = { ...created, ownerRoom, parkingSpace, endDate, verified: true };
      await this.opRepo.save(op);
      step.status = 'done'; step.note = `人防新车已建立并回读至 ${endDate}；云授权已核对，现场通行未验`;
    } catch (error) {
      step.note = error instanceof Error ? error.message.slice(0, 300) : '人防新增结果未确认，请核对原任务';
      if (op) { op.status = 'failed'; op.lastError = step.note; op.completedAt = new Date(); await this.opRepo.save(op); }
    }
    return step;
  }

  private async finish(txn: BusinessTransaction, status: ExternalSyncStatus, execution: ExecutionState): Promise<{ id:number; externalSyncStatus:ExternalSyncStatus }> {
    const final = status === 'synced' || status === 'manual' || status === 'failed' || status === 'dry_run';
    const exec = { ...execution, finishedAt: final ? new Date().toISOString() : null };
    const refs = txn.snapshot?.propertySpaces as PropertySpaceRef[] | undefined;
    const changes = { externalSyncStatus: status, snapshot: { ...(txn.snapshot || {}), execution: exec } as any };
    // 仅凭车牌办理时保留流水中的车位编号，不推断或覆盖房屋归属。
    if (status === 'synced' && refs?.length && txn.targetType !== 'parking_plate') {
      try {
        await this.txnRepo.manager.transaction(async manager => {
          await updatePropertySpaces(manager, txn, refs);
          await manager.update(BusinessTransaction, {id:txn.id,tenantId:txn.tenantId}, changes);
        });
      } catch (error) {
        return this.finish(txn, 'manual', { ...exec, nextAt:null, lastError:
          '停车系统办理已完成，PMS 车位台账待核对：' + (error instanceof Error ? error.message : '保存失败') });
      }
    } else await this.txnRepo.update({ id: txn.id, tenantId:txn.tenantId }, changes);
    // 等现场助手回执的轮询（queued→queued）不重复记日志
    const prevStatus = (txn.snapshot?.execution as ExecutionState | undefined)?.steps?.length ? txn.externalSyncStatus : null;
    if (!(status === 'queued' && (prevStatus === 'queued' || prevStatus === 'running'))) {
      await this.log(txn, `external_sync_${status}`, {
        connector: 'deliyun', mode: exec.mode, attempts: exec.attempts, lastError: exec.lastError ?? null,
        planned: exec.planned ?? null, operationId: exec.operationId ?? null,
        steps: exec.steps?.map((s) => ({ label: s.label, status: s.status, note: s.note ?? null })) ?? null,
      }, txn.createdBy);
    }
    return { id: txn.id, externalSyncStatus: status };
  }

  private log(txn: BusinessTransaction, action: string, detail: Record<string, unknown>, by: number | null) {
    return this.logRepo.save(this.logRepo.create({
      tenantId: txn.tenantId, transactionId: txn.id, action: action.slice(0, 60), detail, createdBy: by, updatedBy: by,
    })).catch((e) => this.logger.warn(`log ${action} failed: ${e?.message || e}`));
  }

  /** 给前端的执行状态汇总（待处理页用） */
  async pendingCount(tenantId: number, scope: number[] | null, visible = { intakes: true, families: true, transactions: true, reviews: true }) {
    if (scope && !scope.length) return { count: 0 };
    const [row] = await this.txnRepo.query(`
      WITH visible_intakes AS (
        SELECT i.id FROM vehicle_intakes i WHERE i.tenant_id = $1 AND ($2::int[] IS NULL OR i.community_id = ANY($2))
          AND $4 AND NOT ${expiredDraftSql('i')} AND (i.status IN ('waiting','reupload','submitted') OR
            (i.kind='paid' AND i.status='approved' AND i.transaction_id IS NULL AND NOT i.log @> $8::jsonb))
      )
      SELECT (SELECT count(*) FROM visible_intakes) + (
        SELECT count(*) FROM family_cars f WHERE $5 AND f.tenant_id=$1
          AND f.status IN ('upload','office','manager','returned','opening')
          AND ($2::int[] IS NULL OR EXISTS (SELECT 1 FROM houses h JOIN buildings b ON b.id=h.building_id
            WHERE h.id=f.house_id AND b.community_id=ANY($2)))
      ) + (SELECT count(*) FROM parking_operations p WHERE ($6 OR $7) AND p.tenant_id=$1
        AND p.database='plate-review' AND p.status IN ('review','approved','failed')
        AND ($2::int[] IS NULL OR p.expected->'communityIds' <@ to_jsonb($2::int[]))) + CASE WHEN $6 THEN ${pendingParkingOperationCountSql} ELSE 0 END + count(*) AS count
      FROM business_transactions t
      WHERE t.tenant_id = $1 AND ($2::int[] IS NULL OR t.community_id = ANY($2))
        AND (($6 AND t.service_type = 'parking_monthly' AND t.external_sync_status = ANY($3)) OR ($7 AND t.service_type='parking_monthly' AND t.external_sync_status='review'))
        AND (t.external_sync_status <> 'awaiting_docs' OR NOT EXISTS (
          SELECT 1 FROM visible_intakes i WHERE i.id::text = t.snapshot #>> '{intake,id}'
        ))`, [tenantId, scope, PENDING_STATUSES, visible.intakes, visible.families, visible.transactions, visible.reviews, JSON.stringify([{ action: CANCELLED_PLATE_RELEASED }])]);
    return { count: Number(row.count) };
  }

  async pending(tenantId: number, scope: number[] | null, beforeId?: number) {
    const where = {
      tenantId,
      serviceType: BusinessServiceType.PARKING_MONTHLY,
      externalSyncStatus: In(PENDING_STATUSES),
      ...(beforeId && Number.isSafeInteger(beforeId) && beforeId > 0 ? { id: LessThan(beforeId) } : {}),
      ...(scope ? { communityId: In(scope) } : {}),
    };
    return pendingOperators(this.txnRepo.manager,tenantId,await this.txnRepo.find({ where, order: { id: 'DESC' }, take: 200 }),row=>row.createdBy);
  }
}
