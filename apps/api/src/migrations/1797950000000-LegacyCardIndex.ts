import {MigrationInterface, QueryRunner} from 'typeorm';

export class LegacyCardIndex1797950000000 implements MigrationInterface {
  async up(q:QueryRunner) {
    await q.query(`CREATE TABLE IF NOT EXISTS access_card_legacy_index (
      tenant_id integer NOT NULL, source_id bigint NOT NULL, uid varchar(40) NOT NULL,
      person_no varchar(80) NOT NULL, person_name varchar(256) NOT NULL,
      ic_no varchar(40), card_status varchar(32), issued_at varchar(40),
      generation bigint NOT NULL, synced_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(tenant_id,source_id))`);
    await q.query('CREATE INDEX IF NOT EXISTS idx_legacy_card_uid ON access_card_legacy_index(tenant_id,uid)');
    await q.query(`CREATE TABLE IF NOT EXISTS access_card_index_sync (
      tenant_id integer PRIMARY KEY, generation bigint NOT NULL DEFAULT 1, cursor_id bigint NOT NULL DEFAULT 0,
      last_full_at timestamptz, last_completed_at timestamptz, cycle_started_at timestamptz NOT NULL DEFAULT now(),
      full_scan boolean NOT NULL DEFAULT true, lease_id uuid, lease_until timestamptz,
      next_at timestamptz NOT NULL DEFAULT now())`);
  }
  async down(q:QueryRunner) {
    await q.query('DROP TABLE IF EXISTS access_card_index_sync');
    await q.query('DROP TABLE IF EXISTS access_card_legacy_index');
  }
}
