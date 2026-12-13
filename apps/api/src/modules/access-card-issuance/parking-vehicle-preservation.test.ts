import 'reflect-metadata';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { assertPreservedReceipt, familyTypeExpiryDate, validatePreservedOperation, VEHICLE_IDENTITIES } from './parking-vehicle-preservation';
import { changeLinkedSpacePlate, preservePlateBilling, supersededParkingPlates, syncLinkedSpaceDetails } from './parking-plate-billing';
import { Community } from '../../entities/community.entity';
import { ParkingSpace } from '../../entities/parking-space.entity';
import { AccessCardIssuanceService } from './access-card-issuance.service';
import { DataSource } from 'typeorm';
import { ParkingOperation } from '../../entities/parking-operation.entity';

test('actual TypeORM claim SQL groups every OR behind tenant/status/capability filters', async () => {
  const ds = new DataSource({ type: 'postgres', entities: [ParkingOperation] });
  await (ds as any).buildMetadatas(); // No network connection; compile the real service query.
  for (const capable of [false, true]) {
    let sql = '';
    const service: any = Object.create(AccessCardIssuanceService.prototype);
    service.authenticateAgent = async () => ({ tenantId: 77, agentKey: 'gateway', kind: 'parking_gateway', version: '2.6.9', capabilities: { parkingDbWrite: true, parkingVehiclePreservationV1: capable, parkingFamilyTypeExpiryV1: capable } });
    const repository = ds.getRepository(ParkingOperation), actualBuilder = repository.createQueryBuilder.bind(repository);
    const fakeRepo = { createQueryBuilder: (alias: string) => {
      const builder = actualBuilder(alias);
      builder.getOne = async () => { sql = builder.getSql(); assert.equal(builder.getParameters().tenantId, 77); return null; };
      return builder;
    } };
    service.parkingOperationRepo = { manager: { transaction: async (run: any) => run({ getRepository: () => fakeRepo }) } };
    await service.claimParkingOperation('gateway', 'token');
    const condition = sql.slice(sql.indexOf(' WHERE '), sql.indexOf(' ORDER BY '));
    let depth = 0;
    for (let i = 0; i < condition.length; i++) {
      if (condition[i] === '(') depth++; else if (condition[i] === ')') depth--;
      if (condition.slice(i, i + 4) === ' OR ') assert.ok(depth > 0, `ungrouped OR: ${sql}`);
    }
    assert.equal(depth, 0); assert.match(sql, /tenant_id/); assert.match(sql, /lease_expires_at/);
    assert.match(sql, /batchTargets/); assert.match(sql, /sourceQueryId/); assert.match(sql, /FOR UPDATE SKIP LOCKED/);
    assert.match(sql, /preservationAgentKey/); assert.match(sql, /preservationContract/);
    if (!capable) {
      assert.match(sql, /NOT IN \('change_plate', 'update_vehicle_type'\)/);
      assert.match(sql, /familyTypeExpiryDate/);
    } else assert.doesNotMatch(sql, /familyTypeExpiryDate/);
  }
});

const payload = () => ({ plate: '测A12345', newPlate: '测B12345', batchId: 'original-batch-123', sourceQueryId: 18 });
const before = (identity: unknown = null) => ({ P_id: 5045, P_plate: '测A12345', Car_Lei: null, Car_Beand: identity,
  Owner_ID: 'original-owner', End_Time: '2027-01-02', Sart_Time: null, Car_Money: 20, Car_Deposit: 3, Car_Zt: 0,
  Car_ID: 'raw-card', P_Color: null, P_note: '原备注', P_Effective: '001000', P_Download: '01000', P_Spaces: '原车位', P_Admin: '旧管理员' });
const task = (database = 'parking1') => ({ id: 1, tenantId: 2, createdBy: 3, kind: 'change_plate', database, sourceRecordId: '5045',
  payload: payload(), status: 'running', expected: { preservationContract: 1, preservationAgentKey: 'gateway', billingTag: { id: 9, vehicleClass: '住户车-1', houseId: 7 },
    batchTargets: [{ database: 'parking1', sourceRecordId: '5045' }, { database: 'parking2', sourceRecordId: '5046' }] } });
const receipt = (identity: unknown = null) => ({ verified: true, preserved: true, preservationContract: 1, database: 'parking1', issueId: 5045,
  plate: '测B12345', previousPlate: '测A12345', before: before(identity), after: { ...before(identity), P_plate: '测B12345', P_Admin: 'PMS' } });

test('snapshot recovery remains pinned to the original assistant, never a second gateway', async () => {
  const op: any = { ...task(), attempt: 0, expected: { preservationContract: 1 } };
  const service: any = Object.create(AccessCardIssuanceService.prototype);
  let agentKey = 'gateway';
  service.authenticateAgent = async () => ({ agentKey, tenantId: 2, kind: 'parking_gateway', version: '2.5.53', capabilities: { parkingDbWrite: true, parkingVehiclePreservationV1: true } });
  const chain: any = { where() { return this; }, andWhere() { return this; }, orderBy() { return this; }, setLock() { return this; }, setOnLocked() { return this; }, getOne: async () => op };
  const repo = { createQueryBuilder: () => chain, save: async (value: any) => value };
  service.parkingOperationRepo = { manager: { transaction: async (run: any) => run({ getRepository: () => repo }) } };
  await service.claimParkingOperation('gateway', 'token'); assert.equal(op.expected.preservationAgentKey, 'gateway'); assert.equal(op.attempt, 1);
  agentKey = 'other-machine'; await assert.rejects(() => service.claimParkingOperation(agentKey, 'token')); assert.equal(op.attempt, 1);
  agentKey = 'gateway'; await service.claimParkingOperation('gateway', 'token'); assert.equal(op.attempt, 2);
});

function creationHarness() {
  const service: any = Object.create(AccessCardIssuanceService.prototype);
  const state: any = { existing: null, sibling: null, duplicate: null, saved: null, capable: true, familyExpiryCapable: false,
    query: { id: 18, database: null, status: 'completed', queryKind: 'vehicle', term: '测A12345', completedAt: new Date(),
      rows: [{ database: 'parking1', fields: before() }, { database: 'parking2', fields: { ...before('租户车'), P_id: 5046 } }] } };
  service.requireTenant = () => 2; service.parkingOperationResponse = (value: any) => value;
  service.agentRepo = { find: async () => [{ kind: 'parking_gateway', version: '2.6.9', status: 'online', enabled: true, lastSeenAt: new Date(), capabilities: { parkingDbWrite: true, parkingVehiclePreservationV1: state.capable, parkingFamilyTypeExpiryV1: state.familyExpiryCapable } }] };
  service.parkingQueryRepo = { findOne: async () => state.query };
  let builderCount = 0;
  service.parkingOperationRepo = { findOne: async () => state.existing,
    create: (value: any) => value, save: async (value: any) => (state.saved = value),
    manager: { getRepository: () => ({ findOne: async () => null }) },
    createQueryBuilder: () => { const index = builderCount++; const chain: any = { where() { return this; }, andWhere() { return this; }, orderBy() { return this; }, getOne: async () => index === 0 ? state.sibling : state.duplicate }; return chain; } };
  return { service, state, dto: { idempotencyKey: 'original-key', kind: 'change_plate', database: 'parking1', sourceRecordId: '5045', payload: payload() } };
}

test('直接换牌入口不能跳过经理审核',async()=>{
  const {service,state,dto}=creationHarness();
  await assert.rejects(service.createParkingOperation(dto,{id:3}),/经理审批/);
  assert.equal(state.saved,null);
  await assert.rejects(service.changeDeliyunPlate({plate:'沪AAAA11',newPlate:'沪BBBB22'},{id:3}),/经理审批/);
});

test('creation derives exact dual-database targets and ignores client-owned expected values', async () => {
  const { service, state, dto } = creationHarness();
  const created = await service.createParkingOperation({ ...dto, expected: { preservationContract: 999, preservationAgentKey: 'attacker', billingTag: { vehicleClass: '伪造' } } }, { id: 3 }, undefined, true);
  assert.equal(created.status,'review');
  assert.equal(created.expected.preservationContract, 1); assert.equal(created.expected.preservationAgentKey, undefined); assert.equal(created.expected.billingTag, null);
  assert.deepEqual(created.expected.batchTargets, [{ database: 'parking1', sourceRecordId: '5045' }, { database: 'parking2', sourceRecordId: '5046' }]);
  assert.equal(state.saved, created);
});

test('creation rejects incomplete/stale/foreign query targets and non-capable gateways', async () => {
  for (const mutate of [
    (s: any) => { s.query.status = 'failed'; },
    (s: any) => { s.query.database = 'parking1'; },
    (s: any) => { s.query.completedAt = new Date(Date.now() - 301_000); },
    (s: any) => { s.query.rows[1].database = 'unknown'; },
    (s: any) => { s.query.rows[1].database = 'parking1'; },
    (s: any) => { s.capable = false; },
  ]) {
    const { service, state, dto } = creationHarness(); mutate(state);
    await assert.rejects(() => service.createParkingOperation(dto, { id: 3 }, undefined, true)); assert.equal(state.saved, null);
  }
});

test('immutable request keys cannot change sources, kind, payload, or create a duplicate batch target', async () => {
  for (const change of [{ database: 'parking2' }, { sourceRecordId: '5046' }, { payload: { ...payload(), newPlate: '测C12345' } }, { kind: 'renew_vehicle' }]) {
    const { service, state, dto } = creationHarness(); state.existing = task();
    await assert.rejects(() => service.createParkingOperation({ ...dto, ...change }, { id: 3 }, undefined, true)); assert.equal(state.saved, null);
  }
  const { service, state, dto } = creationHarness(); state.duplicate = { id: 44 };
  await assert.rejects(() => service.createParkingOperation(dto, { id: 3 }, undefined, true), /原任务 #44/); assert.equal(state.saved, null);
});

test('plate allows only identifiers and a completed-query credential; raw null extras are rejected', () => {
  validatePreservedOperation('change_plate', payload(), '5045');
  for (const key of ['identity', 'carType', 'vehicleClass', 'endDate', 'ownerName', 'expected'])
    assert.throws(() => validatePreservedOperation('change_plate', { ...payload(), [key]: null }, '5045'));
  assert.throws(() => validatePreservedOperation('change_plate', payload(), ''));
  assert.throws(() => validatePreservedOperation('change_plate', { ...payload(), sourceQueryId: 0 }, '5045'));
});
test('independent identity accepts three literals, never numeric coding or billing labels', () => {
  for (const identity of VEHICLE_IDENTITIES) validatePreservedOperation('update_vehicle_type', { plate: '测A12345', identity }, '5045');
  for (const identity of ['1', 1, '', '住户车-1', null, '月租']) assert.throws(() => validatePreservedOperation('update_vehicle_type', { plate: '测A12345', identity }, '5045'));
});
test('plate receipt preserves null/nonstandard/string code originals independently', () => {
  for (const identity of [null, '历史 非标准', '1', '租户车']) assertPreservedReceipt(task(), receipt(identity));
  const other = { ...task('parking2'), sourceRecordId: '5046' };
  const second = receipt('亲情车'); second.database = 'parking2'; second.issueId = 5046; second.before.P_id = 5046; second.after.P_id = 5046;
  assertPreservedReceipt(other, second);
  second.after.P_Effective = '001'; assert.throws(() => assertPreservedReceipt(other, second));
});
test('every original business field drift and incomplete receipt fails closed', () => {
  for (const key of Object.keys(before())) {
    if (['P_plate', 'P_Admin'].includes(key)) continue;
    const value: any = receipt(); value.after[key] = 'changed'; assert.throws(() => assertPreservedReceipt(task(), value), key);
    const missing: any = receipt(); delete missing.before[key]; delete missing.after[key];
    if (key !== 'Car_Beand') assert.throws(() => assertPreservedReceipt(task(), missing), `missing ${key}`);
    else assert.throws(() => assertPreservedReceipt(task(), missing));
  }
  const conflicting: any = receipt(); conflicting.before.Car_Brand = '1'; conflicting.after.Car_Brand = '1';
  assert.throws(() => assertPreservedReceipt(task(), conflicting));
  assert.throws(() => assertPreservedReceipt(task(), { verified: true }));
});
test('type change ignores only intended identity columns', () => {
  const typeTask = { ...task(), kind: 'update_vehicle_type', payload: { plate: '测A12345', identity: '住户车' } };
  const value: any = { ...receipt('1'), plate: '测A12345', after: { ...before('住户车'), P_Admin: 'PMS' } };
  assertPreservedReceipt(typeTask, value);
  value.after.Car_Lei = '1'; assert.throws(() => assertPreservedReceipt(typeTask, value));
});

test('family conversion must read back exactly the frozen expiry date and preserve all other fields', () => {
  const date = '2026-11-22';
  const typeTask = { ...task(), kind: 'update_vehicle_type', payload: { plate: '测A12345', identity: '住户车' }, expected: { familyTypeExpiryDate: date } };
  const value = { ...receipt('亲情车'), plate: '测A12345', after: { ...before('住户车'), End_Time: date }, endDate: date, familyAuthorizationExpired: true };
  assertPreservedReceipt(typeTask, value);
  assert.throws(() => assertPreservedReceipt(typeTask, { ...value, endDate: '2026-11-23' }));
  assert.throws(() => assertPreservedReceipt(typeTask, { ...value, after: { ...value.after, End_Time: '2026-11-23' } }));
  assert.throws(() => assertPreservedReceipt(typeTask, { ...value, after: { ...value.after, Sart_Time: '2026-11-23' } }));
  assert.throws(() => assertPreservedReceipt(typeTask, { ...value, familyAuthorizationExpired: false }));
  assert.throws(() => assertPreservedReceipt(typeTask, { ...value, before: before('租户车') }));
});

test('车类转出使用北京时间昨日，日期由服务端生成并沿用原任务', async () => {
  assert.equal(familyTypeExpiryDate(new Date('2026-12-31T15:59:59Z')), '2026-12-30');
  assert.equal(familyTypeExpiryDate(new Date('2026-12-31T16:00:00Z')), '2026-12-31');
  const { service, state, dto } = creationHarness();
  const request = { ...dto, kind: 'update_vehicle_type', payload: { plate: '测A12345', ownerRoom: '228/3/501', identity: '住户车' }, expected: { familyTypeExpiryDate: '2099-01-01' } };
  await assert.rejects(() => service.createParkingOperation(request, { id: 3 }), /2\.6\.9/);
  state.familyExpiryCapable = true;
  const created = await service.createParkingOperation(request, { id: 3 });
  assert.equal(created.expected.familyTypeExpiryDate, familyTypeExpiryDate(created.requestedAt));
  state.existing = created;
  assert.equal(await service.createParkingOperation(request, { id: 3 }), created);
});

function billingFixture(hasTag = true) {
  const first: any = task(); const second: any = { ...task('parking2'), id: 2, sourceRecordId: '5046' };
  if (!hasTag) { first.expected.billingTag = null; second.expected.billingTag = null; }
  const rows: any[] = hasTag ? [{ id: 9, tenantId: 2, plate: '测A12345', vehicleClass: '住户车-1', houseId: 7 }] : [];
  const siblings = [first, second]; let locks = 0;
  const builder = { where() { return this; }, andWhere() { return this; }, orderBy() { return this; }, setLock() { locks++; return this; }, async getMany() { return rows; } };
  const tags: any = { createQueryBuilder: () => builder, create: (v: any) => ({ id: 10, ...v }),
    save: async (v: any) => { if (!rows.some(row => row.id === v.id)) rows.push(v); return v; },
    remove: async (v: any) => { rows.splice(rows.findIndex(row => row.id === v.id), 1); return v; } };
  const ops: any = { createQueryBuilder: () => ({ where() { return this; }, andWhere() { return this; }, async getMany() { assert.ok(locks > 0); return siblings; } }) };
  return { first, second, rows, tags, ops };
}
test('first-source success keeps exact original billing on old and new plates; second finalizes original ID', async () => {
  const f = billingFixture(); await preservePlateBilling(f.first, f.tags, f.ops);
  assert.deepEqual(f.rows.map(r => [r.plate, r.vehicleClass, r.houseId]), [['测A12345', '住户车-1', 7], ['测B12345', '住户车-1', 7]]);
  assert.equal(f.first.expected.billingTargetTagId, 10);
  f.first.status = 'completed'; f.first.result = { verified: true, preserved: true };
  await preservePlateBilling(f.second, f.tags, f.ops);
  assert.equal(f.rows.length, 1); assert.equal(f.rows[0].id, 9); assert.equal(f.rows[0].plate, '测B12345');
});
test('failed or unknown second source keeps both categories without early source migration', async () => {
  const f = billingFixture(); f.second.status = 'failed'; await preservePlateBilling(f.first, f.tags, f.ops);
  assert.equal(f.rows[0].plate, '测A12345'); assert.equal(f.rows[1].vehicleClass, '住户车-1');
});
test('unknown target provenance and original billing drift never overwrite categories', async () => {
  const f = billingFixture(); f.rows.push({ id: 20, plate: '测B12345', vehicleClass: '住户车-1', houseId: 7 });
  await assert.rejects(() => preservePlateBilling(f.first, f.tags, f.ops));
  f.rows.pop(); f.rows[0].vehicleClass = '其他档'; await assert.rejects(() => preservePlateBilling(f.first, f.tags, f.ops));
});
test('旧库已换牌但新牌收费档位冲突时保留回执并停止重复执行', async () => {
  const f = billingFixture();
  f.rows.push({id:11, plate:'测B12345', vehicleClass:'亲情车', houseId:8});
  const op = f.first;
  op.leaseAgentKey = 'gateway';
  const service: any = Object.create(AccessCardIssuanceService.prototype);
  service.authenticateAgent = async () => ({tenantId:2,kind:'parking_gateway',agentKey:'gateway',capabilities:{parkingVehiclePreservationV1:true}});
  const repo = {...f.ops, create:(x:any)=>x, findOne:async()=>op, save:async()=>op};
  service.parkingOperationRepo = {manager:{transaction:async(run:any)=>run({query:async()=>[],getRepository:(entity:any)=>entity.name==='ParkingPlateTag'?f.tags:repo})}};
  await service.reportParkingOperation('gateway','token',{taskId:op.id,result:'success',values:receipt()});
  assert.equal(op.status,'completed'); assert.equal(op.result.verified,true); assert.equal(op.leaseAgentKey,null);
  assert.equal(op.result.billingNeedsReview,true);
  await service.reportParkingOperation('gateway','token',{taskId:op.id,result:'success',values:receipt()});
  assert.equal(op.status,'completed');
  assert.equal(f.rows[1].vehicleClass,'亲情车');
});
test('no original category never fabricates a default or copies another plate category', async () => {
  const f = billingFixture(false); await preservePlateBilling(f.first, f.tags, f.ops); assert.equal(f.rows.length, 0);
  f.rows.push({ id: 20, plate: '测B12345', vehicleClass: '住户车-1', houseId: 7 });
  await assert.rejects(() => preservePlateBilling(f.first, f.tags, f.ops));
});

test('旧车牌只有在全部停车库逐条回读后才从 PMS 占位名单移除', () => {
  const f = billingFixture();
  const complete = (row: any) => {
    row.status = 'completed';
    row.result = { verified: true, preserved: true, plate: row.payload.newPlate, issueId: row.sourceRecordId };
  };
  complete(f.first);
  assert.deepEqual(supersededParkingPlates([f.first, f.second]), []);
  complete(f.second);
  assert.deepEqual(supersededParkingPlates([f.first, f.second]), [f.first.payload.plate]);
});

test('产权车换牌、续期和住户资料更新只变更匹配卡片且保留备注和其他车辆', async () => {
  const before = { houseId: 7, houseNo: '228/19/101', ownerName: '验收联系人', ownerPhone: '02112345678',
    contactPhone: null, endDate: '2027-12-31', transactionId: 33 };
  const card: any = { id: 114, tenantId: 2, spaceNo: '114', garage: 'main', plate: '沪A66667',
    endDate: before.endDate, note: '手填备注', category: 'property',
    vehicleBindings: { 沪A66667: before, 沪A00001: { ...before, houseId: 22 } } };
  const updates: any[] = [];
  const builder = {
    addSelect() { return this; }, where() { return this; }, andWhere() { return this; },
    orderBy() { return this; }, setLock() { return this; }, getMany: async () => [card],
  };
  const manager: any = { getRepository: (entity: unknown) => {
    if (entity === Community) return { findBy: async () => [{ id: 2 }] };
    if (entity === ParkingSpace) return { createQueryBuilder: () => builder, update: async (where: any, patch: any) => {
      assert.deepEqual(where, { id: 114, tenantId: 2 }); updates.push(patch); Object.assign(card, patch);
    } };
    throw new Error('Unexpected repository');
  } };
  const base = { tenantId: 2, operatorId: 9, garage: 'main' as const };
  const change = { ...base, oldPlate: '沪A66667', newPlate: '沪A00852' };
  assert.match((await changeLinkedSpacePlate(manager, { ...change, spaceNumber: '113' })).reason!, /原牌 沪A66667 对应 114.*新牌 沪A00852 对应 无.*113/);
  assert.equal(updates.length, 0);
  assert.deepEqual(await changeLinkedSpacePlate(manager, { ...change, garage: 'civil', spaceNumber: change.oldPlate }), { spaceNo: '114' });
  assert.deepEqual(await changeLinkedSpacePlate(manager, { ...change, spaceNumber: '114' }), { spaceNo: '114' });
  assert.match((await changeLinkedSpacePlate(manager, { ...change, spaceNumber: '113' })).reason!, /新牌 沪A00852 对应 114.*113/);
  assert.equal(updates.length, 1);
  assert.deepEqual(card.vehicleBindings.沪A00852, before);
  assert.equal(card.vehicleBindings.沪A66667, undefined);
  await syncLinkedSpaceDetails(manager, { ...base, plate: '沪A00852', houseId: 8, houseNo: '228/19/102',
    ownerName: '新住户', ownerPhone: '02156789012', endDate: '2028-01-31' });
  assert.equal(card.plate, '沪A00852');
  assert.equal(card.endDate, '2028-01-31');
  assert.equal(card.houseNo, '228/19/102');
  assert.equal(card.ownerName, '新住户');
  assert.equal(card.ownerTel, '02156789012');
  assert.equal(card.vehicleBindings.沪A00852.houseId, 8);
  assert.equal(card.vehicleBindings.沪A00001.houseId, 22);
  assert.equal(card.note, '手填备注');
  assert.equal(card.category, 'property');
});
test('completed duplicate receipt is acknowledged once with no history/tag writes, still capability gated', async () => {
  const op: any = { ...task(), status: 'completed', result: receipt() };
  const service: any = Object.create(AccessCardIssuanceService.prototype);
  const agent: any = { kind: 'parking_gateway', tenantId: 2, agentKey: 'gateway', capabilities: { parkingVehiclePreservationV1: true } };
  service.authenticateAgent = async () => agent;
  const repo = { findOne: async ({ where }: any) => { assert.equal(where.tenantId, 2); return op; }, save: () => assert.fail('duplicate must not write') };
  service.parkingOperationRepo = { manager: { transaction: async (run: any) => run({ getRepository: () => repo }) } };
  await service.reportParkingOperation('gateway', 'token', { taskId: 1, result: 'success', values: receipt() });
  const altered: any = receipt(); altered.before.P_note = 'other'; altered.after.P_note = 'other';
  await assert.rejects(() => service.reportParkingOperation('gateway', 'token', { taskId: 1, result: 'success', values: altered }));
  agent.capabilities.parkingVehiclePreservationV1 = false;
  await assert.rejects(() => service.reportParkingOperation('gateway', 'token', { taskId: 1, result: 'success', values: receipt() }));
});

for (const [key, vehicleClass, identity] of [
  ['propertyBillingClass','产权车位','住户车'], ['billingClass','产权车位','住户车'],
  ['billingClass','住户车-2','住户车'], ['billingClass','租户车-2','租户车'], ['billingClass','亲情车','亲情车'],
]) test(vehicleClass+' changes billing only after a verified receipt and only once ('+key+')', async () => {
  const op: any = { ...task(), kind: 'update_vehicle_type', leaseAgentKey: 'gateway',
    payload: { plate: '测A12345', identity, [key]: vehicleClass } };
  validatePreservedOperation(op.kind, op.payload, op.sourceRecordId);
  assert.throws(() => validatePreservedOperation(op.kind, { ...op.payload, identity:'错误类型' }, op.sourceRecordId));
  const values = { ...receipt(), identity, plate: op.payload.plate, after: before(identity) };
  const service: any = Object.create(AccessCardIssuanceService.prototype);
  service.authenticateAgent = async () => ({ kind: 'parking_gateway', agentKey: 'gateway', tenantId: 2, capabilities: { parkingVehiclePreservationV1: true } });
  let updates = 0;
  const tags = {
    findOne: async ({ where }: any) => { assert.deepEqual(where, { tenantId: 2, plate: op.payload.plate }); return { id: 9, houseId: 7, vehicleClass: '原档位' }; },
    update: async (id: number, changes: any) => { assert.equal(id, 9); assert.deepEqual(changes, { vehicleClass, updatedBy: 3 }); updates++; },
  };
  const history = { create: (v: any) => v, save: async (v: any) => {
    assert.deepEqual(v.changes.find((c: any) => c.field === 'vehicleClass'), { field:'vehicleClass', label:'收费档位', before:'原档位', after:vehicleClass });
  } };
  const ops = { findOne: async () => op, save: async () => op };
  service.parkingOperationRepo = { manager: { transaction: (run: any) => run({
    getRepository: (entity: any) => entity === ParkingOperation ? ops : entity.name === 'ParkingPlateTag' ? tags : history,
  }) } };
  const report = (value: any) => service.reportParkingOperation('gateway', 'token', { taskId: 1, result: 'success', values: value });
  await assert.rejects(() => report({ ...values, after: before('产权车') }));
  assert.equal(updates, 0);
  await report(values);
  await report(values);
  assert.equal(updates, 1);
});

test('经理审核仅从待审原单释放所有子任务，重复审核无效；驳回不进入队列', async()=>{
  for(const approve of [true,false]) {
    const service:any=Object.create(AccessCardIssuanceService.prototype);
    const parent:any={id:10,tenantId:1,status:'review',expected:{communityIds:[1]},payload:{ids:[20,21]}};
    const repo={findOne:async()=>parent,update:async(where:any,patch:any)=>{
      assert.equal(where.status,'review');assert.equal(where.tenantId,1);
      assert.equal(patch.status,approve?'pending':'cancelled');return {affected:2};
    },save:async(row:any)=>row};
    service.requireTenant=()=>1;service.assertPlateReviewScope=()=>{};
    service.parkingOperationRepo={manager:{transaction:(fn:any)=>fn({getRepository:()=>repo})}};
    await service.decidePlateReview(10,approve,{id:4},{});
    assert.equal(parent.status,approve?'approved':'cancelled');assert.equal(parent.result.reviewerId,4);
    await assert.rejects(service.decidePlateReview(10,approve,{id:4},{}),/已处理/);
  }
});

test('选择有效类别后沿用原回执，重复确认不重复迁移，过时选择不可保存', async () => {
  const op:any = {...task(),status:'completed',result:{...receipt(),billingNeedsReview:true,pmsBindings:{status:'synced'}}};
  const parent:any = {id:8,status:'approved',expected:{communityIds:[1]},payload:{...payload(),ids:[1]},result:{billingChoicePending:true}};
  const rows:any[] = [{id:10,plate:op.payload.plate,vehicleClass:'租户车',houseId:5},{id:11,plate:op.payload.newPlate,vehicleClass:'产权车',houseId:null}];
  const tags = {find:async()=>rows, save:async()=>{}, remove:async(item:any)=>rows.splice(rows.indexOf(item),1)};
  const repo = {findOne:async()=>parent,findBy:async()=>[op],save:async()=>{}};
  const rules = {findBy:async()=>[{communityId:1,config:{vehicleClass:'租户车'}},{communityId:2,config:{vehicleClass:'其他管理处'}}]};
  const service:any=Object.create(AccessCardIssuanceService.prototype);
  service.requireTenant=()=>2;service.assertPlateReviewScope=()=>{};
  service.parkingOperationRepo={manager:{transaction:async(fn:any)=>fn({getRepository:(entity:any)=>({ParkingOperation:repo,ParkingPlateTag:tags,BusinessRule:rules})[entity.name as 'ParkingOperation']})}};
  const call=(selection?:any)=>service.plateBillingChoice(8,{id:33},{},selection);
  const options=await call();
  assert.deepEqual(options.options,['租户车']);
  await assert.rejects(call({vehicleClass:'租户车',revision:'stale'}),/发生变化/);
  await assert.rejects(call({vehicleClass:'其他管理处',revision:options.revision}),/启用的收费类别/);
  const selection={vehicleClass:'租户车',revision:options.revision};
  await call(selection); await call(selection);
  assert.equal(rows.length,1); assert.equal(rows[0].plate,op.payload.newPlate);
  assert.equal(rows[0].vehicleClass,'租户车'); assert.equal(parent.result.billingChoiceBy,33);
  assert.equal(op.status,'completed'); assert.equal(op.result.billingNeedsReview,false);
});

test('待审核修改沿用全部车库任务；已领取、已审核或过时的修改均拒绝',async()=>{
  const parent:any={id:10,status:'review',payload:{...payload(),ids:[11,12]},expected:{communityIds:[1]}};
  const children:any[]=[11,12].map(id=>({id,status:'review',attempt:0,payload:{...payload()}}));
  const builder={where(){return this;},getCount:async()=>0};
  const repo={findOne:async()=>parent,createQueryBuilder:()=>builder,findBy:async()=>children,save:async()=>{}};
  const manager={query:async()=>[],getRepository:(e:any)=>e.name==='ParkingOperation'?repo:{findOneBy:async()=>null}};
  const service:any=Object.create(AccessCardIssuanceService.prototype);
  service.requireTenant=()=>2;service.assertPlateReviewScope=()=>{};
  service.parkingOperationRepo={manager:{transaction:async(fn:any)=>fn(manager)}};
  const revise=(previousPlate:string,newPlate:string)=>service.revisePlateReview(10,{previousPlate,newPlate},{id:5},{});
  children[0].attempt=1; await assert.rejects(revise(parent.payload.newPlate,'沪A12345'),/已有变化/);
  children[0].attempt=0; await revise(parent.payload.newPlate,'沪A12345');
  assert.ok(children.every(c=>c.payload.newPlate==='沪A12345' && c.status==='review'));
  await assert.rejects(revise('沪A99999','沪A12346'),/其他人已修改/);
  await assert.rejects(service.decidePlateReview(10,true,{id:5},{},'沪A99999'),/最新车牌审核/);
  parent.status='approved';await assert.rejects(revise('沪A12345','沪A12346'),/已审核/);
});
