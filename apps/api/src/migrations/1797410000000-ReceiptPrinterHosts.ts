import {MigrationInterface,QueryRunner} from 'typeorm';

export class ReceiptPrinterHosts1797410000000 implements MigrationInterface {
  async up(q:QueryRunner) {
    await q.query(`CREATE TABLE IF NOT EXISTS receipt_print_hosts (
      id serial PRIMARY KEY, tenant_id int NOT NULL, name varchar(60) NOT NULL, created_by int NOT NULL,
      pairing_hash text UNIQUE NOT NULL, expires_at timestamptz NOT NULL, token_hash text UNIQUE, UNIQUE(tenant_id,name)
    );
    ALTER TABLE receipt_printers ADD COLUMN IF NOT EXISTS host_id integer REFERENCES receipt_print_hosts(id);
    CREATE UNIQUE INDEX IF NOT EXISTS receipt_host_queue ON receipt_printers(host_id,queue_name);`);
  }
  async down(q:QueryRunner) {
    await q.query('ALTER TABLE receipt_printers DROP COLUMN host_id; DROP TABLE receipt_print_hosts');
  }
}
