import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { BusinessService } from './business.service';

const plate = '沪T12345';
const local = { kind: 'local', database: 'parking1', sourceRecordId: '42', targetKey: 'local:phase1_parking', queryId: 9 };
const cloud = { kind: 'deliyun', park: '枫桦景苑', targetKey: 'deliyun:枫桦景苑', queryId: 9 };
const vehicle = { plate, civilDefenseAuthorized: true, endDate: '2026-12-31' };

async function resolveTargets(systems: Array<typeof local | typeof cloud>, hits = [vehicle]) {
  const service = Object.assign(Object.create(BusinessService.prototype), {
    findRule: async () => ({ communityId: 1 }),
    communityRepo: { findBy: async () => [{ id: 1, name: '枫桦景苑一期' }] },
    deliyun: { findVehiclesByPlate: async () => ({ rows: hits }) },
  });
  const query = { completedAt: new Date(), rows: [{ database: 'parking1',
    fields: { P_plate: plate, P_id: '42', End_Time: '2027-12-31' } }] };
  const dto = { plateNo: plate, parkingSystems: systems, expectedAmountCents: 100 };
  await service.plateRenewalContext(dto, { tenantId: 1, id: 1 }, { scopeAll: true },
    { getRepository: () => ({ findOneBy: async () => query }) });
  return dto.parkingSystems;
}

test('按车牌收费保留所选库及各自核实的原到期日', async () => {
  const targets = await resolveTargets([local, cloud]);
  assert.deepEqual(targets.map(t => [t.targetKey, Reflect.get(t, 'previousEndDate')]),
    [[local.targetKey, '2027-12-31'], [cloud.targetKey, '2026-12-31']]);
  assert.deepEqual((await resolveTargets([cloud])).map(t => t.targetKey), [cloud.targetKey]);
  assert.deepEqual((await resolveTargets([local], [])).map(t => t.targetKey), [local.targetKey]);
});

test('人防续期拒绝无授权、多条同牌或混用不同查询', async () => {
  await assert.rejects(resolveTargets([cloud], [{ ...vehicle, civilDefenseAuthorized: false }]), /未能核实/);
  await assert.rejects(resolveTargets([cloud], [vehicle, vehicle]), /未能核实/);
  await assert.rejects(resolveTargets([local, { ...cloud, queryId: 10 }]), /重新查询/);
});
