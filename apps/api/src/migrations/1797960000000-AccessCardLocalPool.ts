import { MigrationInterface, QueryRunner } from 'typeorm';

// A range is installed only after the legacy issuer has excluded it. No tenant defaults.
export class AccessCardLocalPool1797960000000 implements MigrationInterface {
  async up(q: QueryRunner) {
    // Older installations can have the column but lack the reservation index.
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_access_card_allocated_ic_no
      ON access_card_legacy_card_checks(tenant_id,allocated_ic_no) WHERE allocated_ic_no IS NOT NULL`);
    await q.query(`ALTER TABLE access_card_index_sync
      ADD COLUMN IF NOT EXISTS pool_first integer,
      ADD COLUMN IF NOT EXISTS pool_last integer`);
  }
  async down(q: QueryRunner) {
    await q.query(`ALTER TABLE access_card_index_sync
      DROP COLUMN IF EXISTS pool_last, DROP COLUMN IF EXISTS pool_first`);
  }
}
