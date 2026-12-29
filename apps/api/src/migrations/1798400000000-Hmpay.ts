import { MigrationInterface, QueryRunner } from 'typeorm';
export class Hmpay1798400000000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
   CREATE TABLE hmpay_feed (source text PRIMARY KEY, checked bigint NOT NULL, state text NOT NULL, rows jsonb NOT NULL);
   CREATE TABLE hmpay_sessions (id uuid PRIMARY KEY, source text NOT NULL, actor bigint NOT NULL, amount integer NOT NULL,
    started bigint NOT NULL, touched bigint NOT NULL, candidate text, target text NOT NULL);
   CREATE INDEX hmpay_live ON hmpay_sessions(source,amount,touched);
   CREATE TABLE hmpay_receipts (merchant text NOT NULL, trx text NOT NULL, source text NOT NULL, tenant bigint NOT NULL,
    actor bigint NOT NULL, session_id uuid NOT NULL UNIQUE, amount integer NOT NULL, method text NOT NULL,
    paid_at bigint NOT NULL, txn_id bigint NOT NULL, created_at timestamptz DEFAULT now(), PRIMARY KEY(merchant,trx), UNIQUE(tenant,txn_id));
  `);
  }
  async down() {
    /* Preserve financial audit data on application rollback. */
  }
}
