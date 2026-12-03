import { MigrationInterface, QueryRunner } from 'typeorm';

/** 发卡节点时间线：每步结果与时间独立留痕，失败重试不会覆盖历史。 */
export class AccessCardIssueEvents1797400000000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`CREATE TABLE IF NOT EXISTS access_card_issue_events (
      id serial PRIMARY KEY,
      tenant_id integer NOT NULL,
      batch_id integer NOT NULL REFERENCES access_card_issue_batches(id) ON DELETE CASCADE,
      item_id integer REFERENCES access_card_issue_items(id) ON DELETE CASCADE,
      step varchar(40) NOT NULL,
      status varchar(20) NOT NULL,
      message varchar(500),
      detail jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      created_by integer,
      updated_by integer
    )`);
    await db.query('CREATE INDEX IF NOT EXISTS idx_access_card_issue_events_batch ON access_card_issue_events(tenant_id, batch_id, created_at)');
    await db.query('CREATE INDEX IF NOT EXISTS idx_access_card_issue_events_item ON access_card_issue_events(tenant_id, item_id, created_at)');
  }

  async down(): Promise<void> {
    throw new Error('发卡节点记录是审计证据，回滚应用代码时不得删除');
  }
}
