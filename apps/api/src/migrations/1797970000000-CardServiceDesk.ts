import { MigrationInterface, QueryRunner } from 'typeorm';

export class CardServiceDesk1797970000000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`CREATE TABLE IF NOT EXISTS access_card_office_readers (
      tenant_id int NOT NULL, office_id int NOT NULL, station varchar(80) NOT NULL,
      changed_by int NOT NULL, changed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,office_id))`);
    await q.query(`CREATE TABLE IF NOT EXISTS access_card_desk (
      id uuid PRIMARY KEY, tenant_id int NOT NULL, office_id int NOT NULL, community_id int NOT NULL,
      operator_id int NOT NULL, station varchar(80) NOT NULL, uid varchar(8), stage varchar(24) NOT NULL,
      card jsonb, targets jsonb NOT NULL DEFAULT '[]', cancelling boolean NOT NULL DEFAULT false,
      fault text, lease uuid, agent varchar(80), until_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(), changed_at timestamptz NOT NULL DEFAULT now(),
      events jsonb NOT NULL DEFAULT '[]')`);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_card_desk_retiring ON access_card_desk(tenant_id,uid)
      WHERE cancelling AND stage<>'done'`);
    await q.query(`CREATE INDEX IF NOT EXISTS idx_card_desk_pending ON access_card_desk(tenant_id,stage,station)
      WHERE stage NOT IN ('ready','done','unknown') AND fault IS NULL`);
  }
  async down(q: QueryRunner) {
    await q.query('DROP TABLE IF EXISTS access_card_desk');
    await q.query('DROP TABLE IF EXISTS access_card_office_readers');
  }
}
