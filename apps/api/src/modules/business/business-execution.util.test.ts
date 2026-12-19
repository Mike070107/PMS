import assert from 'node:assert/strict';
import test from 'node:test';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { addMonthsClamped, aggregateSteps, classifyFailure, nextRetryAt, parseSyncMode, planDeliyunRenewal, planLocalRenewal, renewalWindow, splitAmountCents } from './business-execution.util';

const car = (over: Partial<{ id: string; plate: string; endDate: string | null; cardPoolId: string | null }> = {}) =>
  ({ id: 'v1', plate: '沪A12345', endDate: '2026-10-31', cardPoolId: null, ...over });

test('模式：默认演练，只有明确 on 才真写', () => {
  assert.equal(parseSyncMode(undefined), 'dry-run');
  assert.equal(parseSyncMode(''), 'dry-run');
  assert.equal(parseSyncMode('ON'), 'on');
  assert.equal(parseSyncMode('true'), 'on');
  assert.equal(parseSyncMode('off'), 'off');
  assert.equal(parseSyncMode('乱写'), 'dry-run');
});

test('正常续期：当前到期早于目标 → 续到目标，带上当前到期日做并发校验', () => {
  assert.deepEqual(planDeliyunRenewal({ plate: '沪A12345', targetEndDate: '2026-11-30', rows: [car()] }),
    { action: 'renew', vehicleId: 'v1', previousEndDate: '2026-10-31', endDate: '2026-11-30' });
});

test('幂等：德立云已是目标到期日 → 不再写', () => {
  const p = planDeliyunRenewal({ plate: '沪A12345', targetEndDate: '2026-10-31', rows: [car()] });
  assert.equal(p.action, 'noop');
});

test('德立云原到期日更晚也按本次目标同步', () => {
  const p = planDeliyunRenewal({ plate: '沪A12345', targetEndDate: '2026-09-30', rows: [car()] });
  assert.equal(p.action, 'renew');
  if (p.action === 'renew') assert.equal(p.endDate, '2026-09-30');
});

test('对不上就转人工：未登记 / 多条 / 车位池 / 无到期日 / 无目标', () => {
  for (const [rows, target, re] of [
    [[], '2026-11-30', /未登记/],
    [[car(), car({ id: 'v2' })], '2026-11-30', /2 条/],
    [[car({ cardPoolId: 'p1' })], '2026-11-30', /车位池/],
    [[car({ endDate: null })], '2026-11-30', /没有到期日/],
    [[car()], null, /没有到期日/],
  ] as const) {
    const p = planDeliyunRenewal({ plate: '沪A12345', targetEndDate: target, rows: [...rows] });
    assert.equal(p.action, 'manual');
    assert.match((p as { reason: string }).reason, re);
  }
});

test('失败分类：数据类错误转人工，服务类错误重试，3 次后 failed', () => {
  assert.equal(classifyFailure(new BadRequestException('德立云车辆已变化'), 1).status, 'manual');
  assert.equal(classifyFailure(new ServiceUnavailableException('德立云有效期写入尚未启用'), 1).status, 'manual');
  assert.equal(classifyFailure(new ServiceUnavailableException('暂时不可用'), 1).status, 'retry');
  assert.equal(classifyFailure(new Error('ETIMEDOUT'), 2).status, 'retry');
  assert.equal(classifyFailure(new Error('ETIMEDOUT'), 3).status, 'failed');
});

test('重试间隔：1 / 5 / 15 分钟', () => {
  const t0 = new Date('2026-10-28T00:00:00Z');
  assert.equal((nextRetryAt(1, t0).getTime() - t0.getTime()) / 60000, 1);
  assert.equal((nextRetryAt(2, t0).getTime() - t0.getTime()) / 60000, 5);
  assert.equal((nextRetryAt(3, t0).getTime() - t0.getTime()) / 60000, 15);
  assert.equal((nextRetryAt(9, t0).getTime() - t0.getTime()) / 60000, 15);
});

test('续期区间：未到期顺延完整自然月，已过期走10号规则并落月末', () => {
  assert.deepEqual(renewalWindow({ currentEndDate: '2026-12-31', today: '2026-10-29', months: 6 }), { startDate: '2027-01-01', endDate: '2027-06-30' });
  assert.deepEqual(renewalWindow({ currentEndDate: '2026-10-29', today: '2026-10-29', months: 1 }), { startDate: '2026-10-30', endDate: '2026-11-30' });
  assert.deepEqual(renewalWindow({ currentEndDate: '2024-12-31', today: '2026-10-29', months: 12 }), { startDate: '2026-10-29', endDate: '2027-10-31' });
  assert.deepEqual(renewalWindow({ currentEndDate: null, today: '2026-11-01', months: 3 }), { startDate: '2026-11-01', endDate: '2027-01-31' });
  assert.equal(addMonthsClamped('2027-01-31', 1), '2027-02-28');
  assert.equal(addMonthsClamped('2028-01-31', 1), '2028-02-29');
});

test('金额拆分：按分均分，余数给第一条，总额不变', () => {
  assert.deepEqual(splitAmountCents(100000, 3), [33334, 33333, 33333]);
  assert.equal(splitAmountCents(99999, 2).reduce((a, b) => a + b, 0), 99999);
  assert.deepEqual(splitAmountCents(500, 1), [500]);
});

test('多系统汇总：有在等的算排队，失败优先于人工，全部完成才算已同步', () => {
  const st = (status: 'pending' | 'waiting' | 'done' | 'manual' | 'failed' | 'dry_run') => ({ key: status, label: '', kind: 'local' as const, status });
  assert.equal(aggregateSteps([st('done'), st('waiting')]), 'queued');
  assert.equal(aggregateSteps([st('done'), st('failed'), st('manual')]), 'failed');
  assert.equal(aggregateSteps([st('done'), st('manual')]), 'manual');
  assert.equal(aggregateSteps([st('dry_run'), st('dry_run')]), 'dry_run');
  assert.equal(aggregateSteps([st('done'), st('done')]), 'synced');
});

test('旧库续期按提交日期写入，同日幂等', () => {
  assert.equal(planLocalRenewal({ previousEndDate: '2026-12-31 23:59:59', targetEndDate: '2027-06-30' }).action, 'renew');
  assert.equal(planLocalRenewal({ previousEndDate: '2027-06-30 23:59:59', targetEndDate: '2027-06-30' }).action, 'noop');
  assert.equal(planLocalRenewal({ previousEndDate: '2027-11-30', targetEndDate: '2027-10-31' }).action, 'renew');
  assert.equal(planLocalRenewal({ previousEndDate: null, targetEndDate: '2027-06-30' }).action, 'renew');
});

test('已转人工的旧库步骤重试按原流水日期派发，回读一致才完成', async () => {
  const { BusinessExecutionService } = await import('./business-execution.service');
  const calls: any[] = [];
  const op = { id: 7, status: 'pending', result: {} as Record<string, unknown> };
  const service = Object.assign(Object.create(BusinessExecutionService.prototype), {
    issuance: { createParkingOperation: async (input: unknown) => { calls.push(input); return op; } },
    opRepo: { findOne: async ({where}:any) => where.id ? op : {id:8,status:'completed',kind:'download_vehicle',
      database:'parking1',sourceRecordId:'42',payload:{plate:'测试车牌',endDate:'2027-10-31',businessTxnNo:'TEST-RENEW'},result:{
      plate:'测试车牌',issueId:'42',endDate:'2027-10-31',verified:true,deviceVerification:'confirmed',channelEvidenceVersion:1,
      effective:'0000101',download:'0000101'}} },
    finish: async (_txn: unknown, status: string, state: any) => ({ status, state }),
  });
  const txn = { txnNo: 'TEST-RENEW', tenantId: 1, amountCents: 150000 };
  const system = { kind: 'local', database: 'parking1', sourceRecordId: '42', label: '一期地面车库', previousEndDate: '2027-11-30' };
  const run = (previous: unknown) => service.runSystems(txn,previous,'on',1,'测试车牌','2027-10-31',[system]);
  const submitted = await run({ steps: [{key:'local:parking1:42',status:'pending'}] });
  assert.equal(submitted.status,'queued');
  assert.equal(calls[0].database,'parking1');
  assert.equal(calls[0].payload.endDate,'2027-10-31');
  assert.equal(calls[0].payload.businessTxnNo,txn.txnNo);
  op.status = 'completed';
  for (const endDate of ['2027-11-30',undefined]) {
    op.result = {endDate};
    assert.equal((await run(submitted.state)).status,'manual');
  }
  op.result = {endDate:'2027-10-31'};
  assert.equal((await run(submitted.state)).status,'synced');
  assert.equal(calls.length,1);
  assert.equal(calls[0].payload.startDate,undefined);
  Object.assign(txn,{snapshot:{parking:{legacyStartDate:'2027-01-02', vehicleClass:'住户车1'}}});
  system.previousEndDate='2027-10-31';
  op.status='pending';
  const updated=await run({steps:[]});
  assert.equal(calls[1].payload.startDate,'2027-01-02');
  assert.equal(calls[1].payload.renewalIdentity,'住户车');
  op.status='completed';
  op.result={endDate:'2027-10-31',startDate:'2027-01-02',identity:'亲情车'};
  assert.equal((await run(updated.state)).status,'manual');
  op.result.identity='住户车';
  assert.equal((await run(updated.state)).status,'synced');
});
