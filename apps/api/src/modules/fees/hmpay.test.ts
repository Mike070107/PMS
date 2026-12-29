import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { PGlite } from '@electric-sql/pglite';
import { Hmpay1798400000000 } from '../../migrations/1798400000000-Hmpay';
import { bindHmpay, decide, normalize } from './hmpay';
import { HmpayController } from './hmpay.controller';
import { hashAgentToken } from '../access-card-issuance/agent-auth';
const c = {
  tenant: 1,
  office: 0,
  users: [1, 2],
  merchant: 'm',
  store: 's',
  terminal: 't',
  tokenHash: hashAgentToken('test'),
};
const u = { tenantId: 1, id: 1, role: 'user' };
const trade = {
  merchantNo: 'm',
  branchStoreNo: 's',
  termNo: 't',
  trxType: 'EXPENSE',
  status: 'SUCCESS',
  successRefundAmount: 0,
  payWayCode: 'WEIXIN',
  trxNo: 'trx1',
  orderAmount: 12.34,
  paySuccessTime: Date.now(),
};
test('only fresh and unique eligible merchant transactions match', () => {
  const now = Date.now(),
    s = { started: now - 10000, amount: 1234 };
  const rows = normalize(c, [trade], now);
  assert.equal(rows[0].amount, 1234);
  assert.equal(normalize(c, [{ ...trade, payWayCode: 'ALIPAY' }], now)[0].method, 'alipay');
  for (const changes of [
    { termNo: 'other' },
    { merchantNo: 'x' },
    { branchStoreNo: 'x' },
    { status: 'CLOSED' },
    { successRefundAmount: 1 },
    { payWayCode: 'CARD' },
    { orderAmount: 1.234 },
    { trxType: 'REFUND' },
  ])
    assert.equal(normalize(c, [{ ...trade, ...changes }], now).length, 0);
  const feed = { rows, state: 'ok', checked: now };
  assert.equal(decide(feed, s, now).state, 'match');
  assert.equal(decide(feed, { ...s, started: now + 1 }, now).state, 'prior');
  assert.equal(decide(feed, { ...s, amount: 100 }, now).state, 'different');
  assert.equal(decide({ ...feed, rows: [...rows, ...rows] }, s, now).state, 'ambiguous');
  assert.equal(decide({ ...feed, state: 'login' }, s, now).state, 'login');
  assert.equal(decide(feed, s, now + 11000).state, 'offline');
});
test('PostgreSQL claim, rollback, retry and concurrent same amount', async () => {
  const pg = new PGlite();
  const adapter = (db: any) => ({
    queryRunner: { isTransactionActive: true },
    query: async (sql: string, args: any[]) => (await db.query(sql, args)).rows,
  });
  const db = { ...adapter(pg), transaction: (f: any) => pg.transaction((tx) => f(adapter(tx))) };
  const api = new HmpayController(db as any);
  const old = process.env.HMPAY_SOURCE;
  process.env.HMPAY_SOURCE = JSON.stringify(c);
  try {
    await new Hmpay1798400000000().up({ query: (sql: string) => pg.exec(sql) } as any);
    const check = { target: 'first', id: randomUUID(), amount: 1234 };
    assert.equal((await api.check({ ...u, id: 3 }, check)).state, 'disabled');
    assert.equal((await api.check(u, check)).state, 'offline');
    const post = () =>
      api.feed('Bearer test', {
        state: 'ok',
        checked: Date.now(),
        rows: [{ ...trade, paySuccessTime: Date.now() }],
      });
    await post();
    assert.equal((await api.check(u, check)).state, 'match');
    const bind = (m: any) => bindHmpay(m, u, check.id, 7, 1234, 'wechat', 'first');
    await assert.rejects(
      db.transaction((m: any) => bindHmpay(m, u, check.id, 7, 1234, 'wechat', 'second')),
      /金额/,
    );
    await assert.rejects(
      db.transaction(async (m: any) => {
        await bind(m);
        throw Error('rollback');
      }),
      /rollback/,
    );
    await db.transaction(bind);
    await assert.rejects(db.transaction(bind));
    assert.equal((await api.check(u, check)).state, 'used');
    const b = { target: 'next', id: randomUUID(), amount: 2000 },
      d = { ...b, id: randomUUID() };
    await api.check(u, b);
    await api.check({ ...u, id: 2 }, d);
    await api.feed('Bearer test', {
      state: 'ok',
      checked: Date.now(),
      rows: [{ ...trade, orderAmount: 20, trxNo: 'trx2', paySuccessTime: Date.now() }],
    });
    assert.equal((await api.check(u, b)).state, 'ambiguous');
  } finally {
    if (old === undefined) delete process.env.HMPAY_SOURCE;
    else process.env.HMPAY_SOURCE = old;
    await pg.close();
  }
});
