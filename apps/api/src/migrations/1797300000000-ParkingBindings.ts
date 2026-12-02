import { MigrationInterface, QueryRunner } from 'typeorm';

export class ParkingBindings1797300000000 implements MigrationInterface {
  async up(runner:QueryRunner) {
    await runner.query(`CREATE TABLE IF NOT EXISTS mis_parking_bindings (
      tenant_id integer NOT NULL, registration_id varchar(18) NOT NULL,
      house_id integer NOT NULL, plate varchar(20) NOT NULL, operator_id integer NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id,registration_id)
    )`);
  }
  async down(runner:QueryRunner) {
    await runner.query('DROP TABLE mis_parking_bindings');
  }
}
