import 'reflect-metadata';
import assert from 'node:assert/strict';
import { DataSource, QueryRunner } from 'typeorm';
import { AccessCardIssueEvents1797400000000 } from './migrations/1797400000000-AccessCardIssueEvents';

import { LegacyCardIndex1797950000000 } from './migrations/1797950000000-LegacyCardIndex';

import { CardServiceDesk1797970000000 } from './migrations/1797970000000-CardServiceDesk';

// 只创建发卡节点、捷顺卡号索引、同步进度、管理处工作站和查卡注销任务表，保留历史业务行。
// 与 production-local-integration-migration.ts 同一模式：显式白名单、事务、结构核对。
const table = 'access_card_issue_events';
const requiredColumns = ['id', 'tenant_id', 'batch_id', 'item_id', 'step', 'status', 'message', 'detail', 'created_at', 'updated_at', 'created_by', 'updated_by'];

export async function migrateAccessCardIssueEvents(q: Pick<QueryRunner, 'query'>, apply = false) {
  await q.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
  try {
    await q.query("SET LOCAL lock_timeout = '5s'");
    await q.query("SET LOCAL statement_timeout = '30s'");
    const before = await q.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name=$1", [table]);
    if (apply) {
      await q.query('SELECT pg_advisory_xact_lock(1797400, 1)');
      await new AccessCardIssueEvents1797400000000().up(q as QueryRunner);
      await new LegacyCardIndex1797950000000().up(q as QueryRunner);
      await new CardServiceDesk1797970000000().up(q as QueryRunner);
      await q.query('SELECT tenant_id,office_id,station,changed_by,changed_at FROM access_card_office_readers LIMIT 0');
      await q.query('SELECT id,tenant_id,office_id,community_id,operator_id,station,uid,stage,card,targets,cancelling,fault,lease,agent,until_at,created_at,changed_at,events FROM access_card_desk LIMIT 0');
      const fence = await q.query("SELECT 1 FROM pg_indexes WHERE schemaname='public' AND tablename='access_card_desk' AND indexname='uq_card_desk_retiring' AND indexdef LIKE 'CREATE UNIQUE INDEX%'");
      assert.equal(fence.length, 1, 'Missing access card retirement guard');
      await q.query('SELECT tenant_id,source_id,uid,person_no,person_name,ic_no,card_status,issued_at,generation,synced_at FROM access_card_legacy_index LIMIT 0');
      await q.query('SELECT tenant_id,generation,cursor_id,last_full_at,last_completed_at,cycle_started_at,full_scan,lease_id,lease_until,next_at FROM access_card_index_sync LIMIT 0');
      const columns = await q.query("SELECT column_name,data_type,is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name=$1", [table]);
      for (const name of requiredColumns) {
        const column = columns.find((c: any) => c.column_name === name);
        assert.ok(column, `Access card events schema drift: missing ${table}.${name}`);
        if (['id', 'tenant_id', 'batch_id', 'item_id', 'created_by', 'updated_by'].includes(name)) {
          assert.equal(column.data_type, 'integer', `Access card events schema drift: ${name} type`);
        }
        if (['item_id', 'created_by', 'updated_by'].includes(name)) {
          assert.equal(column.is_nullable, 'YES', `Access card events schema drift: ${name} nullability`);
        }
      }
      const indexes = await q.query("SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND tablename=$1", [table]);
      for (const fragment of ['(tenant_id, batch_id, created_at)', '(tenant_id, item_id, created_at)']) {
        assert.ok(indexes.some((i: any) => i.indexdef.includes(fragment)), `Access card events schema drift: missing index ${fragment}`);
      }
    }
    await q.query(apply ? 'COMMIT' : 'ROLLBACK');
    return { mode: apply ? 'apply' : 'read-only', migrations: ['1797400000000','1797950000000','1797970000000'], table, tablePresentBefore: before.length > 0, businessRowsWritten: 0 };
  } catch (error) {
    await q.query('ROLLBACK');
    throw error;
  }
}

async function main() {
  const args = process.argv.slice(2);
  assert.ok(args.length === 1 && ['--check', '--apply'].includes(args[0]), 'Expected --check or --apply');
  require('dotenv').config();
  assert.equal(process.env.NODE_ENV, 'production', 'Only the installed production API environment is allowed');
  const db = new DataSource({ type: 'postgres', host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 5432), username: process.env.DB_USER || 'pms', password: process.env.DB_PASS || '', database: process.env.DB_NAME || 'pms_repair', synchronize: false });
  await db.initialize();
  const q = db.createQueryRunner();
  try {
    await q.connect();
    const [identity] = await q.query('SELECT current_database() AS database,current_user AS "user",inet_server_addr()::text AS address,inet_server_port() AS port');
    assert.equal(identity.database, 'pms_repair', 'Unexpected production database');
    assert.equal(identity.user, 'pms', 'Unexpected production database user');
    console.log(JSON.stringify({ identity, ...await migrateAccessCardIssueEvents(q, args[0] === '--apply') }));
  } finally {
    await q.release();
    await db.destroy();
  }
}

if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
