import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { BusinessService } from './business.service';
import { BusinessLog, BusinessTransaction, ParkingPlateTag, ParkingQuery } from '../../entities';
import { parkingRenewalWindow } from './parking-renewal-window';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CompleteBusinessDto, EstimateBusinessDto } from './dto';

test('试算和收款DTO都不能把空白实收转换为0元', async () => {
  for (const Dto of [EstimateBusinessDto, CompleteBusinessDto]) {
    for (const manualAmountCents of ['', ' ', false]) {
      const errors = await validate(plainToInstance(Dto, { serviceType: 'parking_monthly', ruleId: 18, manualAmountCents }));
      assert.ok(errors.some(e => e.property === 'manualAmountCents'), JSON.stringify({ dto: Dto.name, manualAmountCents }));
    }
  }
});

const service: any = Object.create(BusinessService.prototype);
service.today = () => '2026-11-05';
const rule: any = { id: 18, billingUnit: 'month', unitPriceCents: 15000, config: { vehicleClass: '住户车-1', tiers: [{ months: 1, amountCents: 15000 }, { months: 12, amountCents: 150000 }] } };

test('停车试算列出北京时间当天同车牌的已收款原流水，并保留不同收费时段', async () => {
  const db = new PGlite();
  const svc: any = Object.create(BusinessService.prototype);
  svc.today = () => '2026-11-23';
  svc.findRule = async () => rule;
  svc.txnRepo = { query: async (sql: string, args: unknown[]) => (await db.query(sql, args)).rows };
  try {
    await db.exec(`
      CREATE TABLE business_transactions (
        id int, tenant_id int, community_id int, txn_no text, service_type text, status text,
        amount_cents int, start_date date, end_date date, created_at timestamptz, snapshot jsonb
      );
      INSERT INTO business_transactions VALUES
        (1,1,2,'PK-A','parking_monthly','paid',75000,'2026-12-01','2027-04-30','2026-11-23 09:57:53Z','{"parking":{"plate":"苏U93·5Z7"}}'),
        (2,1,2,'PK-B','parking_monthly','paid',12000,'2027-05-01','2027-05-31','2026-11-23 13:08:07Z','{"vehicle":{"plateNo":"苏U935Z7"}}'),
        (3,1,2,'PK-REFUND','parking_monthly','refunded',75000,NULL,NULL,'2026-11-23 13:08:07Z','{"vehicle":{"plateNo":"苏U935Z7"}}'),
        (4,1,3,'PK-HIDDEN','parking_monthly','paid',75000,NULL,NULL,'2026-11-23 13:08:07Z','{"vehicle":{"plateNo":"苏U935Z7"}}'),
        (5,2,2,'PK-TENANT','parking_monthly','paid',75000,NULL,NULL,'2026-11-23 13:08:07Z','{"vehicle":{"plateNo":"苏U935Z7"}}'),
        (6,1,2,'PK-TOMORROW','parking_monthly','paid',75000,NULL,NULL,'2026-11-23 16:00:00Z','{"vehicle":{"plateNo":"苏U935Z7"}}');
    `);
    const dto = { serviceType: 'parking_monthly', ruleId: 18, plateNo: '苏u935z7', months: 1, currentEndDate: '2027-05-31' };
    const user = { id: 1, tenantId: 1 };
    const access = { scopeAll: false, communityIds: [2] };
    const quote = await svc.estimate(dto, user, access);
    assert.equal(quote.startDate, '2027-06-01');
    assert.equal(quote.amountCents, 15000);
    assert.deepEqual(quote.recordedPaymentsToday, [
      { txnNo: 'PK-B', paidAt: '21:08:07', amountCents: 12000, startDate: '2027-05-01', endDate: '2027-05-31' },
      { txnNo: 'PK-A', paidAt: '17:57:53', amountCents: 75000, startDate: '2026-12-01', endDate: '2027-04-30' },
    ]);
    assert.deepEqual((await svc.estimate({ ...dto, plateNo: '苏U99999' }, user, access)).recordedPaymentsToday, []);
    await db.exec(`UPDATE business_transactions SET snapshot=snapshot || '{"collectionDate":"2026-11-22"}'::jsonb WHERE id=2`);
    const newPlate = await svc.estimate({...dto, intakeId: 37, currentEndDate: undefined, collectionDate:'2026-11-20'},user,access);
    assert.equal(newPlate.startDate,'2026-11-20','登记按所选收款日开始，报价和提交共用日期规则');
    const prior = await svc.estimate({ ...dto, collectionDate: '2026-11-22' }, user, access);
    assert.deepEqual(prior.recordedPaymentsToday.map((item: any) => [item.txnNo, item.paidAt]), [['PK-B', '2026-11-22']]);
    assert.deepEqual((await svc.estimate(dto, user, access)).recordedPaymentsToday.map((item: any) => item.txnNo), ['PK-A']);
    assert.equal(prior.startDate, quote.startDate);
    assert.equal((await svc.estimate(dto, user)).recordedPaymentsToday, undefined, 'internal settlement estimate stays unchanged');
    svc.txnRepo.query = async () => { throw new Error('lookup unavailable'); };
    const unavailable = await svc.estimate(dto, user, access);
    assert.equal(unavailable.recordedPaymentsToday, null);
    assert.equal(unavailable.amountCents, quote.amountCents);
  } finally {
    await db.close();
  }
});

test('无 PMS 房号按现场查询锁定旧库车辆，登记一笔流水并保留档案归属', async () => {
  const svc: any = Object.create(BusinessService.prototype);
  const plate = '沪AAV7788';
  const actor = { id: 8, tenantId: 2 } as any;
  const scope = { scopeAll: false, communityIds: [12] } as any;
  const txnRows: any[] = [];
  const entries: any[] = [];
  const operations: number[] = [];
  const tags: any[] = [];
  const vehicleRow = { database: 'parking2', fields: { P_id: 22, P_plate: plate, End_Time: '2027-01-31', P_Effective: '0000000000100' } };
  const phase1Row = { database: 'parking1', fields: { P_id: 11, P_plate: plate, End_Time: '2026-09-30', P_Effective: '0000101' } };
  const local = { id: 9, status: 'completed', term: plate, completedAt: new Date(), rows: [vehicleRow, phase1Row] };
  const builder: any = { where: () => builder, andWhere: () => builder, getCount: async () => txnRows.some(row => row.externalSyncStatus === 'queued') ? 1 : 0 };
  const repo: any = { findOneBy: async ({txnNo}: any) => txnRows.find(row => row.txnNo === txnNo),
    createQueryBuilder: () => builder, create: (row: any) => row,
    save: async (row: any) => { const saved = { ...row, id: txnRows.length + 1 }; txnRows.push(saved); return saved; } };
  const manager: any = {
    query: async (sql: string) => { assert.match(sql, /pg_advisory_xact_lock/); },
    transaction: async (fn: (em: any) => unknown) => fn(manager),
    save: repo.save,
    getRepository: (entity: unknown) => {
      if (entity === BusinessTransaction) return repo;
      if (entity === BusinessLog) return { create: (item: any) => item, save: async (items: any[]) => entries.push(...items) };
      if (entity === ParkingPlateTag) return { upsert: async (tag: any) => tags.push(tag) };
      if (entity === ParkingQuery) return { findOneBy: async (where: any) => {
        assert.equal(where.tenantId, 2); assert.equal(where.createdBy, 8); assert.equal(where.term, plate);
        return local;
      } };
      throw new Error('Unexpected repository');
    },
  };
  repo.manager = manager;
  Object.assign(svc, {
    today: () => '2026-11-23', txnRepo: repo, findRule: async () => ({ ...rule, communityId: 12 }),
    communityRepo: { findBy: async () => [{ id: 11, name: '枫桦景苑一期' }, { id: 12, name: '枫桦景苑二期' }],
      findOne: async () => ({ id: 12, name: '枫桦景苑二期' }) },
    tagRepo: { findOne: async () => null },
    vehicleRepo: { save: () => assert.fail('Must not change the residential vehicle record') },
    execution: { initialFor: () => ({ status: 'queued', execution: { mode: 'on' } }), kick: (id: number) => operations.push(id) },
  });
  const payment = () => ({ serviceType: 'parking_monthly', ruleId: 18, months: 1, plateNo: plate,
    collectionDate: '2026-11-22',
    expectedAmountCents: 15000, confirmedVehicleClass: '住户车-1', paymentMethod: 'cash',
    parkingSystems: [{ kind: 'local', queryId: 9, database: 'parking2', sourceRecordId: '22',
      targetKey: 'local:phase2_parking', previousEndDate: '2050-01-01', label: '二期' },
      { kind: 'local', queryId: 9, database: 'parking1', sourceRecordId: '11',
        targetKey: 'local:phase1_parking', previousEndDate: '2026-09-30', label: '一期' }] });
  const first = await svc.complete(payment(), actor, scope);
  assert.equal(first.snapshot.collectionDate, '2026-11-22');
  for (const collectionDate of ['2026-11-24', '2026-02-30', '2026-11-2', '']) {
    await assert.rejects(svc.complete({ ...payment(), collectionDate }, actor, scope), /收费日期/);
  }
  await assert.rejects(svc.complete({ ...payment(), serviceType:'access_card' }, actor, scope), /仅停车收费/);
  assert.equal(first.houseId, null);
  assert.equal(first.communityId, 12);
  assert.equal(first.targetType, 'parking_plate');
  assert.equal(first.snapshot.vehicle.plateNo, plate);
  assert.equal(first.snapshot.parking.systems[0].sourceRecordId, '22');
  assert.equal(first.snapshot.parking.systems[0].previousEndDate, '2027-01-31');
  assert.equal(first.snapshot.parking.systems[1].previousEndDate, '2026-09-30');
  assert.equal(first.endDate, '2027-02-28');
  assert.ok(tags.every(tag => !Object.hasOwn(tag, 'houseId')));
  assert.equal((await svc.complete(payment(), actor, scope)).id, first.id);
  assert.deepEqual(operations, [first.id]);
  assert.equal(entries.filter(entry => entry.action === 'payment_confirmed').length, 1);
  assert.equal(entries.find(entry => entry.action === 'payment_confirmed').detail.collectionDate, '2026-11-22');
  await assert.rejects(svc.complete({ ...payment(), collectionDate: '2026-11-21' }, actor, scope), /本次车牌查询已有收款记录/);
  const wrong = payment();
  wrong.parkingSystems[0].sourceRecordId = '23';
  await assert.rejects(svc.complete(wrong, actor, scope), /档案不唯一或已变化/);
  await assert.rejects(svc.complete(payment(), actor, { scopeAll: false, communityIds: [11] }), /不在可办理的小区范围/);
  local.rows.push({ ...vehicleRow, fields: { ...vehicleRow.fields, P_id: 23 } });
  await assert.rejects(svc.complete(payment(), actor, scope), /档案不唯一或已变化/);
  assert.equal(txnRows.length, 1);
});

test('配置的0元价格按真实服务试算保留，不因免费拒绝续期', () => {
  const free = { ...rule, config: { priceMode: 'table', tiers: [{ months: 1, amountCents: 0 }] } };
  assert.equal(service.estimateParking(free, { months: 1, currentEndDate: '2026-11-30' }, 91).amountCents, 0);
  assert.equal(service.estimateParking(free, { months: 1, currentEndDate: '2026-11-30' }, 91).endDate, '2026-12-31');
});

test('自定日期明确实收150元不被缺少2个月标准档位拦截', () => {
  const table = { ...rule, config: { ...rule.config, priceMode: 'table', tiers: [{ months: 12, amountCents: 150000 }] } };
  const result = service.estimateParking(table, { serviceType: 'parking_monthly', startDate: '2026-11-06', endDate: '2026-12-31', manualAmountCents: 15000, customReason: '优惠减免' }, 91);
  assert.equal(result.amountCents, 15000);
  assert.equal(result.standardAmountCents, null, '没有配置标准价必须保留未知，不能编造成0元');
  assert.equal(result.requiresReview, false);
  assert.equal(result.startDate, '2026-11-06');
  assert.equal(result.endDate, '2026-12-31');
});

test('历史分组11个月真实试算与收款重新计算一致，不信任客户端金额', async () => {
  const table = { ...rule, communityId: 1, config: { priceMode: 'table', vehicleClass: '亲情车', tiers: [1,2,3,6,12].map(months => ({ months, amountCents: months === 12 ? 150000 : months * 15000 })) } };
  const before = JSON.stringify(table);
  const svc: any = Object.create(BusinessService.prototype);
  const saved: any[] = [];
  Object.assign(svc, {
    today: () => '2026-11-05',
    ruleRepo: { findOne: async () => table },
    houseRepo: { findOne: async () => ({ id: 1, buildingId: 2 }) },
    buildingRepo: { findOne: async () => ({ id: 2, communityId: 1 }) },
    tagRepo: { findOne: async () => ({ vehicleClass: '亲情车' }) },
    vehicleRepo: { findOne: async () => ({ id: 3, plateNo: '沪TEST01' }), save: async (v: any) => v },
    txnRepo: { create: (v: any) => v, save: async (v: any) => { const row = { id: 40, ...v }; saved.push(row); return row; } },
    logRepo: { create: (v: any) => v, save: async (v: any) => v },
    execution: { initialFor: () => ({ status: 'queued' }), kick: () => {} },
  });
  const dto: any = { serviceType: 'parking_monthly', ruleId: 18, houseId: 1, plateNo: '沪TEST01', months: 11, currentEndDate: '2027-01-31', paymentMethod: 'cash', amountCents: 1 };
  const estimate = svc.estimateParking(table, dto, 91);
  assert.equal(estimate.amountCents, 165000);
  assert.equal(estimate.standardAmountCents, 165000);
  assert.equal(estimate.quantity, 11);
  assert.equal(estimate.startDate, '2027-02-01');
  assert.equal(estimate.endDate, '2027-12-31');
  const result = await svc.complete(dto, { id: 7, tenantId: 91 }, { scopeAll: false, communityIds: [1] });
  assert.equal(saved.length, 1);
  assert.equal(result.amountCents, estimate.amountCents);
  assert.equal(result.quantity, 11);
  assert.equal(JSON.stringify(table), before, '读取、试算、收款均不改配置');
});

test('日期边界与合法月份范围', () => {
  for (const [today, end] of [['2026-11-10', '2026-11-30'], ['2026-11-11', '2026-12-31']]) {
    assert.equal(parkingRenewalWindow({ today, months: 1 }).endDate, end);
  }
  for (const months of [0, 1.5, 61]) assert.throws(() => parkingRenewalWindow({ today: '2026-11-05', months }));
  assert.throws(() => parkingRenewalWindow({ today: '2026-02-30', months: 1 }));
});

test('真实服务试算按规则减免，但实际续期月数不减少', () => {
  for (const [months, expected] of [[1,15000],[3,45000],[6,90000],[11,165000],[12,150000],[13,165000],[24,300000]]) {
    const result = service.estimateParking(rule, { serviceType: 'parking_monthly', months, currentEndDate: '2027-01-31' }, 91);
    assert.equal(result.amountCents, expected);
    assert.equal(result.quantity, months);
    assert.equal(result.startDate, '2027-02-01');
    assert.equal(result.vehicleClass, '住户车-1');
    assert.equal(result.tenantId, 91);
  }
});

test('真实服务拒绝非法月份及无月价时的未配置档位', () => {
  for (const months of [0, 1.5, 61]) {
    assert.throws(() => service.estimateParking(rule, { months }, 91), (e: any) => e.getStatus() === 400);
  }
  const annual = { ...rule, config: { ...rule.config, priceMode: 'table', tiers: [{ months: 12, amountCents: 150000 }] } };
  assert.throws(() => service.estimateParking(annual, { months: 3 }, 91), (e: any) => e.getStatus() === 400);
});


test('自定日期明确0元合法，缺价不能替代明确金额和原因', async () => {
  const table = { ...rule, config: { ...rule.config, priceMode: 'table', tiers: [{ months: 12, amountCents: 150000 }] } };
  const dto: any = { serviceType: 'parking_monthly', ruleId: 18, startDate: '2026-11-06', endDate: '2026-12-31', manualAmountCents: 0, customReason: '优惠减免' };
  for (const Dto of [EstimateBusinessDto, CompleteBusinessDto]) {
    assert.equal((await validate(plainToInstance(Dto, dto))).length, 0);
  }
  const result = service.estimateParking(table, dto, 91);
  assert.equal(result.amountCents, 0); assert.equal(result.requiresReview, false); assert.equal(result.standardAmountCents, null);
  for (const invalid of [
    { ...dto, manualAmountCents: undefined }, { ...dto, manualAmountCents: null },
    { ...dto, manualAmountCents: -1 }, { ...dto, manualAmountCents: 0.1 },
    { ...dto, customReason: ' ' }, { ...dto, endDate: '2026-02-30' },
    { ...dto, startDate: undefined }, { ...dto, endDate: undefined },
    { ...dto, startDate: '2027-01-01' }, { ...dto, startDate: undefined, endDate: undefined, months: 1 },
  ]) assert.throws(() => service.estimateParking(table, invalid, 91));
});


test('新办与已有车辆的0元/150元自定日期记录原因与金额并仅启动一次续期', async () => {
  for (const intake of [false, true]) for (const amount of [0, 15000]) {
    const saved: any[] = [], logs: any[] = []; let kicked = 0, attached = 0, notified = 0;
    const svc: any = Object.create(BusinessService.prototype);
    Object.assign(svc, {
      ruleRepo: { findOne: async () => ({ ...rule, communityId: 1, config: { ...rule.config, priceMode: 'table' } }) },
      houseRepo: { findOne: async () => ({ id: 1, buildingId: 2 }) },
      buildingRepo: { findOne: async () => ({ id: 2, communityId: 1 }) },
      tagRepo: { findOne: async () => ({ vehicleClass: '住户车-1' }) },
      vehicleRepo: { findOne: async () => ({ id: 3, plateNo: '沪TEST01' }), save: async (v: any) => v },
      txnRepo: { create: (v: any) => v, save: async (v: any) => { const row = { id: 40, ...v }; saved.push(row); return row; } },
      logRepo: { create: (v: any) => v, save: async (v: any) => { logs.push(...v); return v; } },
      intakes: { withPaymentTransaction: async (_id: number, _user: any, _access: any, work: any) => work({ getRepository: (entity: any) => entity === BusinessTransaction ? svc.txnRepo : svc.logRepo }), claimForPayment: async () => ({ row: { id: 5, vehicleClass: '住户车-1' }, plate: '沪TEST01', approved: true }), attachPayment: async () => { attached++; } },
      execution: { initialFor: () => ({ status: 'queued' }), kick: () => { kicked++; } },
      notifyReviewers: async () => { notified++; },
    });
    const result = await svc.complete({ serviceType: 'parking_monthly', ruleId: 18, houseId: 1, plateNo: '沪TEST01', startDate: '2026-11-06', endDate: '2026-12-31', manualAmountCents: amount, customReason: '优惠减免', paymentMethod: 'cash', ...(intake ? { intakeId: 5, collectionDate:"2026-11-04" } : {}) }, { id: 7, tenantId: 91 }, { scopeAll: false, communityIds: [1] });
    if(intake)assert.equal(result.snapshot.collectionDate,"2026-11-04");
    assert.equal(saved.length, 1); assert.equal(result.amountCents, amount); assert.equal(result.externalSyncStatus, 'queued');
    assert.equal(result.snapshot.pricingAdjustment.standardAmountCents, 30000); assert.equal(result.snapshot.pricingAdjustment.manualAmountCents, amount);
    assert.equal(result.snapshot.review,undefined);
    const log=logs.find(v=>v.action==='parking_price_recorded');
    assert.equal(log.detail.reason,'优惠减免');assert.equal(log.detail.manualAmountCents,amount);assert.equal(log.createdBy,7);
    assert.equal(kicked, 1); assert.equal(notified, 0); assert.equal(attached, intake ? 1 : 0);
  }
});


test('收费标准保存月单价及满减设置，六类规则覆盖1至60个月且试算不改价格配置', () => {
  for (const [name, monthlyPriceCents, discountMonths] of [
    ['住户车-1',15000,2], ['住户车-2',15000,0], ['住户车-3',25000,0],
    ['租户车-1',15000,0], ['租户车-2',25000,0], ['产权车位',6750,0],
  ] as const) {
    const dto: any = { serviceType: 'parking_monthly', billingUnit: 'month', name, unitPriceCents: 0, config: { priceMode: 'monthly', vehicleClass: name, monthlyPriceCents, discountCycleMonths: 12, discountMonths } };
    service.assertRuleShape(dto);
    assert.equal(dto.unitPriceCents, monthlyPriceCents); assert.equal(dto.config.priceMode,'monthly');
    const serialized = JSON.stringify(dto.config);
    for (let m=1;m<=60;m++) {
      const quote=service.estimateParking({ ...rule, unitPriceCents:dto.unitPriceCents, config:dto.config }, { serviceType:'parking_monthly', months:m }, 91);
      assert.equal(quote.amountCents, monthlyPriceCents*(m-Math.floor(m/12)*discountMonths), name+' / '+m);
    }
    assert.equal(JSON.stringify(dto.config),serialized);
  }
});

test('按户续期同一确认键重试只登记一次，金额变化不复用旧单', async () => {
  const api: any = Object.create(BusinessService.prototype);
  const user = { id: 8, tenantId: 1 };
  const dto = { serviceType:'parking_monthly', houseId:17, plateNo:'沪A12345', ruleId:4,
    expectedAmountCents:100, parkingPaymentKey:'1841adf8-8b92-4893-9436-d7efff596bac' };
  let saved: any;
  let writes = 0;
  const repo = { findOneBy: async () => saved };
  const manager = { getRepository: () => repo, query: async () => [] };
  api.txnRepo = { manager: { transaction: (run: any) => run(manager) } };
  api.completePayment = async (_dto:any,_user:any,_access:any,_manager:any,_plate:any,_card:any, intent:any) => {
    writes++;
    return saved = { txnNo:intent.txnNo, communityId:3, status:'paid', snapshot:{parkingPaymentSignature:intent.signature} };
  };
  await api.complete(dto,user);
  assert.equal((await api.complete(dto,user)).txnNo,saved.txnNo);
  await assert.rejects(()=>api.complete({...dto,expectedAmountCents:105},user),/收款资料/);
  assert.equal(writes,1);
});

test('付费新办先查旧库，重复、缺失或失效的查重凭证不能入账', async () => {
  const svc: any = Object.create(BusinessService.prototype);
  svc.intakes = { claimForPayment: async () => ({ row: { garages: ['local:phase2_parking'] }, plate: '沪FQF186' }) };
  svc.estimate = async () => { throw new Error('已进入报价'); };
  const query = { term:'沪FQF186', status:'completed', completedAt:new Date(), rows:[{database:'parking2',fields:{P_plate:'沪FQF186'}}] };
  const manager = { getRepository: () => ({findOneBy: async (where:any) => {
    assert.equal(where.tenantId,91); assert.equal(where.createdBy,7); assert.equal(where.queryKind,'vehicle');
    return query;
  }}) };
  const submit = (duplicateCheckQueryId?:number) => svc.completePayment({intakeId:5,serviceType:'parking_monthly', duplicateCheckQueryId}, {tenantId:91,id:7}, undefined, manager);
  await assert.rejects(submit(), /查重/);
  await assert.rejects(submit(3), /已存在/);
  query.rows = [];
  await assert.rejects(submit(3), /已进入报价/);
  query.completedAt = new Date(0);
  await assert.rejects(submit(3), /超过 5 分钟/);
});
