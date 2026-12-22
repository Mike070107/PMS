import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { migrateAccessCardIssueEvents } from './production-access-card-events-migration';

test('发卡节点表生产迁移只建表建索引、可重复执行、不动业务行', async () => {
  const pg = new PGlite();
  await pg.exec(`CREATE TABLE access_card_issue_batches(id integer PRIMARY KEY);
    CREATE TABLE access_card_issue_items(id integer PRIMARY KEY);
    CREATE TABLE business_transactions(id integer PRIMARY KEY, note text);
    INSERT INTO business_transactions VALUES (1,'keep-me');`);
  const q = { query: async (sql: string, params: any[] = []) => (await pg.query(sql, params)).rows };

  const readOnly = await migrateAccessCardIssueEvents(q as any, false);
  assert.equal(readOnly.mode, 'read-only');
  const absent = (await pg.query("SELECT to_regclass('public.access_card_issue_events') AS name")).rows[0] as any;
  assert.equal(absent.name, null);

  const applied = await migrateAccessCardIssueEvents(q as any, true);
  assert.equal(applied.mode, 'apply');
  assert.equal(applied.businessRowsWritten, 0);
  const again = await migrateAccessCardIssueEvents(q as any, true);
  assert.equal(again.mode, 'apply', '重复执行必须安全');

  const columns = (await pg.query("SELECT column_name FROM information_schema.columns WHERE table_name='access_card_issue_events'")).rows.map((row: any) => row.column_name);
  for (const name of ['batch_id', 'item_id', 'step', 'status', 'message', 'detail', 'created_at']) assert.ok(columns.includes(name), name);
  const indexes = (await pg.query("SELECT indexdef FROM pg_indexes WHERE tablename='access_card_issue_events'")).rows.map((row: any) => row.indexdef).join('\n');
  assert.match(indexes, /\(tenant_id, batch_id, created_at\)/);
  assert.match(indexes, /\(tenant_id, item_id, created_at\)/);
  assert.ok(applied.migrations.includes('1797970000000'));
  const desk = await pg.query("SELECT station, office_id, changed_by FROM access_card_office_readers");
  assert.equal(desk.rows.length,0);
  const pending = await pg.query("SELECT uid, stage, lease, events FROM access_card_desk");
  assert.equal(pending.rows.length,0);
  const fence = await pg.query("SELECT 1 FROM pg_indexes WHERE tablename='access_card_desk' AND indexname='uq_card_desk_retiring' AND indexdef LIKE 'CREATE UNIQUE INDEX%'");
  assert.equal(fence.rows.length,1);
  const kept = (await pg.query('SELECT note FROM business_transactions WHERE id=1')).rows[0] as any;
  assert.equal(kept.note, 'keep-me');
  await pg.close();
});
