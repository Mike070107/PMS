import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { PGlite } from '@electric-sql/pglite';
import { Hmpay1798400000000 } from '../../migrations/1798400000000-Hmpay';
import { bindHmpay, decide, normalize, sourceKey, targetHash, inspect } from './hmpay';
import { HmpayController } from './hmpay.controller';
const c = {
  tenant: 1,
  office: 0,
  users: [1, 2],
  merchant: 'm',
  store: 's',
  terminal: 't',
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
  const api = new HmpayController(
    db as any,
    { enabled: async () => true } as any,
    { requestLatest() {} } as any,
  );
  const old = process.env.HMPAY_SOURCE;
  process.env.HMPAY_SOURCE = JSON.stringify(c);
  try {
    await new Hmpay1798400000000().up({ query: (sql: string) => pg.exec(sql) } as any);
    await pg.exec(`
      CREATE TABLE houses(id int, tenant_id int, building_id int);
      CREATE TABLE buildings(id int, tenant_id int, community_id int);
      CREATE TABLE communities(id int, tenant_id int, office_id int, parent_id int);
      CREATE TABLE management_offices(id int, tenant_id int, enabled boolean);
      INSERT INTO management_offices VALUES (7,1,true),(8,1,true);
      INSERT INTO communities VALUES (11,1,7,null),(12,1,8,null),(13,1,null,11);
      INSERT INTO buildings VALUES (1,1,11),(2,1,12),(3,1,13);
      INSERT INTO houses VALUES (21,1,1),(22,1,2),(23,1,3),(24,2,1);
    `);
    process.env.HMPAY_SOURCE = JSON.stringify({ ...c, office: 7 });
    const scoped = (houseId: number, ids = [11, 12, 13], actor: any = u) =>
      api.check(actor, { houseId }, { scopeAll: false, communityIds: ids } as any);
    assert.equal((await scoped(21)).state, 'server_offline');
    assert.equal((await scoped(23)).state, 'server_offline');
    const paid = Date.now() - 600000;
    await db.query("INSERT INTO hmpay_feed(source,checked,state,rows) VALUES($1,$2,'ok',$3)", [
      sourceKey({ ...c, office: 7 }),
      Date.now(),
      JSON.stringify([{ paid, amount: 2500, method: 'alipay' }]),
    ]);
    // 河马付登录属于管理处，正常收费人员无需在历史个人名单中。
    assert.deepEqual(await scoped(21, [11], { ...u, id: 3 }), {
      state: 'latest',
      paid,
      amount: 2500,
      method: 'alipay',
    });
    process.env.HMPAY_SOURCE = JSON.stringify({ ...c, office: 7, users: undefined });
    assert.equal((await scoped(21, [11], { ...u, id: 3 })).state, 'latest');
    assert.deepEqual(await scoped(21), { state: 'latest', paid, amount: 2500, method: 'alipay' });
    for (const result of [
      await scoped(22),
      await scoped(24),
      await scoped(21, []),
      await scoped(21, [11], { ...u, actingOfficeId: 8 }),
      await scoped(21, [], { ...u, id: 3 }),
      await scoped(21, [11], { ...u, tenantId: 2 }),
      await scoped(22, [12], { ...u, actingOfficeId: 7 }),
      await api.check(u),
    ])
      assert.equal(result.state, 'disabled');
    process.env.HMPAY_SOURCE = JSON.stringify(c);
    const check = { target: 'first', id: randomUUID(), amount: 1234 };
    assert.equal((await api.check({ ...u, id: 3 })).state, 'server_offline');
    assert.equal((await api.check(u)).state, 'server_offline');
    const post = async (row = trade) => {
      const now = Date.now();
      const rows = normalize(c, [{ ...row, paySuccessTime: now }], now);
      await db.query(
        "INSERT INTO hmpay_feed(source,checked,state,rows) VALUES($1,$2,'ok',$3) ON CONFLICT(source) DO UPDATE SET checked=excluded.checked,rows=excluded.rows",
        [sourceKey(c), now, JSON.stringify(rows)],
      );
    };
    await post();
    assert.equal((await api.check(u)).state, 'latest');
    const seed = async (id: string, actor: number, amount: number, target: string, candidate: string) => {
      const now = Date.now();
      await db.query('INSERT INTO hmpay_sessions VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [
        id,
        sourceKey(c),
        actor,
        amount,
        now - 1000,
        now,
        candidate,
        targetHash(target),
      ]);
    };
    await seed(check.id, 1, 1234, 'first', 'trx1');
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
    assert.equal((await api.check(u)).state, 'latest');
    const b = { target: 'next', id: randomUUID(), amount: 2000 },
      d = { ...b, id: randomUUID() };
    await seed(b.id, 1, 2000, 'next', 'trx2');
    await seed(d.id, 2, 2000, 'next', 'trx2');
    await post({ ...trade, orderAmount: 20, trxNo: 'trx2' });
    assert.equal(
      (
        await inspect(
          db as any,
          c,
          (await db.query('select * from hmpay_sessions where id=$1', [b.id]))[0],
          Date.now(),
        )
      ).state,
      'ambiguous',
    );
  } finally {
    if (old === undefined) delete process.env.HMPAY_SOURCE;
    else process.env.HMPAY_SOURCE = old;
    await pg.close();
  }
});

test('今日到账按北京时间跨页、排除退款和其他终端，缺页不展示错误合计', async () => {
  const { MerchantClient } = await import('./hmpay-client');
  const client = new MerchantClient();
  const original = global.fetch;
  const offsets: number[] = [];
  const midnight = Math.floor((Date.now() + 28800000) / 86400000) * 86400000 - 28800000;
  const all = Array.from({ length: 16 }, (_, i) => ({
    ...trade,
    trxNo: 'test-order-' + String(i).padStart(6, '0'),
    paySuccessTime: midnight + i,
  }));
  all[2].successRefundAmount = 5;
  all[3].termNo = 'other';
  all[4].paySuccessTime = midnight - 1;
  all[5].status = 'FAILED';
  all[14].payWayCode = 'ALIPAY';
  let partial = false;
  global.fetch = async (_, init) => {
    const form = Object.fromEntries(
      JSON.parse(String(init?.body)).map(({ name, value }: any) => [name, value]),
    );
    assert.match(form.beginDate, / 00:00:00$/);
    assert.equal(form.timeDimension, 'PAY_SUCCESS');
    const start = Number(form.iDisplayStart);
    offsets.push(start);
    return Response.json({
      aaData: all.slice(start, start + 10),
      iTotalDisplayRecords: all.length + (partial ? 1 : 0),
    });
  };
  try {
    const result = await client.today(c);
    assert.deepEqual(offsets, [0, 10]);
    assert.equal(result.rows.length, 12);
    assert.deepEqual(result.rows[1], { paid: midnight + 14, amount: 1234, method: 'alipay', tail: '000014' });
    assert.equal(result.rows.at(-1)?.paid, midnight);
    assert.ok(!JSON.stringify(result).includes('test-order'));
    partial = true;
    await assert.rejects(client.today(c), /分页不完整/);
    partial = false;
    all[15].trxNo = all[0].trxNo;
    await assert.rejects(client.today(c), /分页重复/);
    all.length = 0;
    assert.deepEqual((await client.today(c)).rows, []);
  } finally {
    global.fetch = original;
  }
});
