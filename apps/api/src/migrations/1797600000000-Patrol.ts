import { MigrationInterface, QueryRunner } from 'typeorm';
export class Patrol1797600000000 implements MigrationInterface {
  async up(q: QueryRunner) {
    const base =
      'id SERIAL PRIMARY KEY, tenant_id integer NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), created_by integer, updated_by integer';
    await q.query(
      `CREATE TABLE IF NOT EXISTS patrol_groups (${base}, "communityId" integer NOT NULL, name varchar(80) NOT NULL, members jsonb NOT NULL)`,
    );
    await q.query(
      'CREATE UNIQUE INDEX IF NOT EXISTS patrol_groups_unit_name ON patrol_groups (tenant_id,"communityId",name)',
    );
    await q.query(
      `CREATE TABLE IF NOT EXISTS patrol_plans (${base}, "communityId" integer NOT NULL, name varchar(100) NOT NULL, rule jsonb NOT NULL, members jsonb NOT NULL, "groupNames" jsonb NOT NULL, date date NOT NULL, start varchar(5) NOT NULL, "end" varchar(5) NOT NULL, repeat varchar(12) NOT NULL)`,
    );
    await q.query(
      'CREATE INDEX IF NOT EXISTS patrol_plans_scope ON patrol_plans (tenant_id,"communityId")',
    );
    await q.query(
      `CREATE TABLE IF NOT EXISTS patrol_tasks (${base}, "planId" integer NOT NULL, date date NOT NULL, winner integer)`,
    );
    await q.query(
      'CREATE UNIQUE INDEX IF NOT EXISTS patrol_tasks_plan_date ON patrol_tasks ("planId",date)',
    );
    await q.query(
      `CREATE TABLE IF NOT EXISTS patrol_runs (${base}, "taskId" integer NOT NULL, employee integer NOT NULL, "employeeName" varchar(100) NOT NULL, finished timestamptz, samples jsonb NOT NULL DEFAULT '[]', events jsonb NOT NULL DEFAULT '[]')`,
    );
    await q.query(
      'CREATE INDEX IF NOT EXISTS patrol_runs_task ON patrol_runs (tenant_id,"taskId")',
    );
  }
  async down(q: QueryRunner) {
    for (const table of [
      'patrol_runs',
      'patrol_tasks',
      'patrol_plans',
      'patrol_groups',
    ])
      await q.query('DROP TABLE IF EXISTS ' + table);
  }
}
