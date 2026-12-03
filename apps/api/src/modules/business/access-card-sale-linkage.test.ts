import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BusinessService } from './business.service';

const user: any = { id: 9, tenantId: 1, role: 'tenant_admin' };

function service(issuance: unknown) {
  const svc: any = Object.create(BusinessService.prototype);
  svc.issuance = issuance;
  return svc;
}

test('门禁卡收费建立真实发卡批次，办理记录可关联批次节点', async () => {
  const calls: any[] = [];
  const svc = service({
    create: async (dto: any, actor: any, access: any) => {
      calls.push({ dto, actor, access });
      return { id: 77 };
    },
  });
  const access = { scopeAll: true } as any;
  const result = await svc.issueAccessCards({ houseId: 5, quantity: 2 }, 1, 9, user, access);
  assert.deepEqual(result, { batchId: 77, quantity: 2, error: null });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].dto.houseId, 5);
  assert.equal(calls[0].dto.quantity, 2);
  assert.deepEqual(calls[0].dto.extraBuildingIds, []);
  assert.match(calls[0].dto.idempotencyKey, /^sale-1-5-[0-9a-f]{12}$/);
  assert.equal(calls[0].actor, user);
  assert.equal(calls[0].access, access);
});

test('发卡路由未配置时收费不失败，原因写进办理记录由发卡页补办', async () => {
  const svc = service({ create: async () => { throw new Error('二期 40 号楼尚未配置门禁路由，不能发卡'); } });
  const result = await svc.issueAccessCards({ houseId: 5, quantity: 1 }, 1, 9, user, undefined);
  assert.equal(result.batchId, null);
  assert.equal(result.quantity, 1);
  assert.match(String(result.error), /尚未配置门禁路由/);
});

test('未接入门禁发卡服务时退回旧占位卡号，不阻断收费', async () => {
  const svc = service(undefined);
  const saved: any[] = [];
  svc.cardRepo = { create: (row: any) => row, save: async (rows: any[]) => { saved.push(...rows); return rows.map((row, index) => ({ ...row, id: index + 1 })); } };
  const result = await svc.issueAccessCards({ houseId: 5, quantity: 2 }, 1, 9, user, undefined);
  assert.equal(result.batchId, null);
  assert.match(String(result.error), /未接入门禁发卡服务/);
  assert.equal(saved.length, 2);
  assert.ok(saved.every((row) => row.houseId === 5 && row.status === 'active'));
});
