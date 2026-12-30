import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { AccessCardIssuanceService } from './access-card-issuance.service';
import { hashAgentToken } from './agent-auth';

test('仅全企业管理员可移除已核对的离线助手，旧密钥失效且保留原办理记录', async () => {
  const pg = new PGlite();
  try {
    await pg.exec(`create table access_card_agents(id serial primary key,tenant_id int,agent_key text,kind text,name text,enabled boolean,status text,last_seen_at timestamptz,token_hash text,updated_at timestamptz,updated_by int);
    create table history(workstation_id text);
    insert into history values ('issuer-test');`);
    const query = async (sql: string, args: any[] = []) => (await pg.query(sql, args)).rows as any[];
    const read = async () => (await query('select * from access_card_agents'))[0];
    const user = { tenantId: 2, id: 3 },
      admin = { isTenantAdmin: true, scopeAll: true };
    const service: any = Object.create(AccessCardIssuanceService.prototype);
    service.agentRepo = {
      query,
      findOne: async ({ where }: any) => {
        const [agent] = await query(
          'select id,tenant_id as "tenantId",token_hash as "tokenHash" from access_card_agents where agent_key=$1 and enabled=$2',
          [where.agentKey, where.enabled],
        );
        return agent;
      },
    };
    const key = 'issuer-test',
      secret = 'fixture-device';
    await query(
      "insert into access_card_agents values(default,2,$1,'issuer','测试电脑',true,'online',now()-interval '1 day',$2,now(),null)",
      [key, hashAgentToken(secret)],
    );
    const revision = (await read()).updated_at.toISOString();
    const remove = (a: any = admin, u: any = user, rev = revision) =>
      service.removeOfflineAgent(key, { revision: rev }, u, a);
    await assert.rejects(remove({ ...admin, isTenantAdmin: false }), /管理员/);
    await assert.rejects(remove({ ...admin, scopeAll: false }), /管理员/);
    await assert.rejects(remove(admin, { ...user, tenantId: 5 }), /刷新/);
    await assert.rejects(remove(admin, user, new Date(0).toISOString()), /刷新/);
    await query('update access_card_agents set last_seen_at=now()');
    await assert.rejects(remove(), /刷新/);
    assert.equal((await read()).enabled, true);
    await query("update access_card_agents set last_seen_at=now()-interval '1 day'");
    await service.authenticateAgent(key, secret);
    assert.deepEqual(await remove(), { removed: true });
    const after = await read();
    assert.equal(after.enabled, false);
    assert.equal(after.token_hash, '');
    assert.equal(after.updated_by, 3);
    assert.equal(
      (await query('select name from history h join access_card_agents a on a.agent_key=h.workstation_id'))[0]
        .name,
      '测试电脑',
    );
    await assert.rejects(service.authenticateAgent(key, secret), /代理/);
    await assert.rejects(remove(), /刷新/);
  } finally {
    await pg.close();
  }
});

test('迟到的心跳不能恢复已撤销的助手', async () => {
  const service: any = Object.create(AccessCardIssuanceService.prototype);
  const snapshot = { id: 1, tenantId: 2, enabled: true, tokenHash: 'old' };
  service.authenticateAgent = async () => ({ ...snapshot });
  let affected = 0;
  service.agentRepo = {
    update: async (where: any, changes: any) => {
      assert.deepEqual(where, snapshot);
      assert.equal(changes.status, 'online');
      assert.ok(!('enabled' in changes || 'tokenHash' in changes));
      return { affected };
    },
  };
  await assert.rejects(service.heartbeat('agent', 'old', {}), /凭据已失效/);
  affected = 1;
  assert.equal((await service.heartbeat('agent', 'old', {})).ok, true);
});
