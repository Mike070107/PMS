import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { Hmpay1798400000000 } from '../../migrations/1798400000000-Hmpay';
import { HmpayPortal } from './hmpay-portal';
import { HmpayController } from './hmpay.controller';
import { HmpaySessionStore } from './hmpay-session.store';
import { sourceKey } from './hmpay';

test('独立认证、短信、终端核验、重启续查及失效保护', async () => {
  const pg = new PGlite();
  const adapter = (p: any) => ({
    query: async (sql: string, args: any[]) => (await p.query(sql, args)).rows,
  });
  const db: any = { ...adapter(pg), transaction: (f: any) => pg.transaction((tx) => f(adapter(tx))) };
  const c = {
    tenant: 1,
    office: 1,
    merchant: 'm',
    store: 's',
    terminal: 't',
    users: [1],
  };
  const old = global.fetch,
    env = { ...process.env };
  process.env.HMPAY_SOURCE = JSON.stringify(c);
  process.env.SETTINGS_ENCRYPTION_KEY = 'fixture';
  let terminal = 'wrong',
    transient = false,
    expired = false,
    queries = 0;
  global.fetch = async (url, init) => {
    const path = String(url).split('/merchant/').slice(1).join('/');
    if (path === 'login')
      return new Response('login', {
        headers: { 'Set-Cookie': 'JSESSIONID=fixture-session; Path=/; HttpOnly' },
      });
    assert.equal((init!.headers as any).Cookie, 'JSESSIONID=fixture-session');
    if (path.includes('Sm2Pwd')) return new Response("var PUBLIC_KEY = '04" + '1'.repeat(128) + "';");
    if (path.startsWith('randomCode.jpg'))
      return new Response('image', { headers: { 'content-type': 'image/jpeg' } });
    // 官方接口在默认 */* 下协商为 XML，只有显式请求 JSON 才返回页面使用的响应。
    if (init?.method === 'POST' && !new Headers(init.headers).get('accept')?.startsWith('application/json'))
      return new Response('<result><msg>验证码校验失败</msg></result>', {
        headers: { 'Content-Type': 'application/xml;charset=UTF-8' },
      });
    if (path === 'sendSMS') return Response.json({ code: '200' });
    if (path === 'doLogin') {
      const data = new URLSearchParams(String(init!.body));
      if (data.get('mobile') === 'fixture-9876')
        return Response.json({ loginMessageFlg: 1, userMobile: '****1234' });
      return Response.json({ code: '200', msg: 'fixture' });
    }
    if (path.startsWith('index?')) return new Response('index');
    assert.equal(path, 'merchant/trade/ajaxPaymentList');
    queries++;
    if (transient) return new Response('<html>网关维护</html>');
    if (expired) return new Response('login', { status: 302 });
    return Response.json({
      iTotalDisplayRecords: 1,
      aaData: [
        {
          merchantNo: 'm',
          branchStoreNo: 's',
          termNo: terminal,
          status: 'SUCCESS',
          trxType: 'EXPENSE',
          orderAmount: 12.34,
          trxNo: 'ref1',
          payWayCode: 'WEIXIN',
          successRefundAmount: 0,
          paySuccessTime: Date.now() - 600000,
        },
      ],
    });
  };
  try {
    await new Hmpay1798400000000().up({ query: (sql: string) => pg.exec(sql) } as any);
    await pg.exec(
      'CREATE TABLE tenant_configs(tenant_id int,key text,value jsonb,updated_at timestamptz,PRIMARY KEY(tenant_id,key))',
    );
    const store = new HmpaySessionStore(db),
      portal = new HmpayPortal(db, store),
      api = new HmpayController(db, store, portal);
    const challenge: any = await portal.login(c, 1, { action: 'start' });
    const login = {
      action: 'login',
      id: challenge.id,
      mobile: '',
      password: 'a'.repeat(210),
      code: 'a',
      role: 'admin',
    };
    await assert.rejects(portal.login(c, 2, login), /失效/);
    await assert.rejects(portal.login(c, 1, login), /未查到/);
    assert.equal(await store.enabled(1), false);
    assert.equal('demand' in api, false);
    assert.equal('feed' in api, false);
    assert.equal((await portal.status(c)).state, 'pending');
    assert.equal(
      (
        await api.check({ tenantId: 1, actingOfficeId: 1, id: 3, role: 'user' }, {}, {
          actingOfficeId: 1,
          communityIds: [11],
        } as any)
      ).state,
      'server_pending',
    );
    terminal = 't';
    const next: any = await portal.login(c, 2, { action: 'start' });
    const sms = await portal.login(c, 2, { ...login, id: next.id, role: 'operator', mobile: 'fixture-9876' });
    assert.deepEqual(sms, { sms: true, tail: '1234' });
    await portal.login(c, 2, { action: 'send', id: next.id });
    await assert.rejects(portal.login(c, 2, { action: 'send', id: next.id }), /频繁/);
    await new Promise((r) => setTimeout(r, 2010));
    await portal.login(c, 2, { action: 'login', id: next.id, smsCode: '123456' });
    assert.equal(queries, 3);
    assert.deepEqual(((await portal.status(c)) as any).account, { role: 'operator', tail: '9876' });
    assert.ok(!JSON.stringify(await db.query('select * from tenant_configs')).includes('fixture-9876'));
    const reuse: any = await portal.login(c, 3, { action: 'start' });
    assert.deepEqual(await portal.login(c, 3, { ...login, id: reuse.id, reuse: true }), {
      sms: true,
      tail: '1234',
    });
    assert.equal((await portal.status(c)).state, 'ok');
    const ref = await api.check({ tenantId: 1, actingOfficeId: 1, id: 3, role: 'user' }, {}, {
      actingOfficeId: 1,
      communityIds: [11],
    } as any);
    assert.deepEqual(ref, { state: 'latest', paid: ref.paid, amount: 1234, method: 'wechat' });
    assert.ok(ref.paid! < Date.now() - 300000);
    assert.equal((await db.query('select * from hmpay_sessions')).length, 0);
    assert.ok(!JSON.stringify(await db.query('select * from tenant_configs')).includes('fixture-session'));
    assert.equal(await store.load(1, 'other'), undefined);
    assert.ok(await store.load(1, sourceKey(c)));
    const restart = new HmpayPortal(db, store);
    await db.query('update hmpay_feed set checked=0');
    await restart.tick();
    assert.equal(queries, 3, '无人使用时不查询流水');
    assert.equal((await restart.status(c)).state, 'idle');
    restart.requestLatest();
    restart.requestLatest();
    await restart.tick();
    assert.equal(queries, 4);
    await restart.tick();
    assert.equal(queries, 4);
    transient = true;
    await db.query('update hmpay_feed set checked=0');
    restart.requestLatest();
    await restart.tick();
    assert.equal((await restart.status(c)).state, 'error');
    transient = false;
    const recovered = new HmpayPortal(db, store);
    await db.query('update hmpay_feed set checked=$1', [Date.now() - 31000]);
    await recovered.tick();
    assert.equal(queries, 5, '无人使用时不自动重试');
    recovered.requestLatest();
    await recovered.tick();
    assert.equal((await recovered.status(c)).state, 'ok');
    assert.deepEqual((await recovered.status(c)).account, { role: 'operator', tail: '9876' });
    expired = true;
    await db.query('update hmpay_feed set checked=0');
    recovered.requestLatest();
    await recovered.tick();
    assert.equal((await recovered.status(c)).state, 'login');
    recovered.requestLatest();
    await recovered.tick();
    assert.equal(queries, 7);
    await assert.rejects(recovered.today(c), /请先登录/);
    expired = false;
    const shared = new HmpayPortal(db, store);
    const [one, two] = await Promise.all([shared.today(c), shared.today(c)]);
    assert.deepEqual(one.rows, two.rows);
    assert.equal((await db.query('select * from hmpay_sessions')).length, 0);
    expired = true;
    await assert.rejects(shared.today(c), /登录已过期/);
  } finally {
    global.fetch = old;
    process.env = env;
    await pg.close();
  }
});
