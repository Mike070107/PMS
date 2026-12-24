import { MigrationInterface, QueryRunner } from 'typeorm';

export class InvoicePrintReceipts1798100000000 implements MigrationInterface {
  async up(q:QueryRunner) {
    await q.query(`CREATE TABLE IF NOT EXISTS invoice_print_receipts (
      tenant_id integer NOT NULL, txn_id integer NOT NULL, attempt varchar(32) NOT NULL,
      invoice_no varchar(32) NOT NULL, operator_id integer NOT NULL,
      kind varchar(10) NOT NULL, state varchar(10) NOT NULL,
      job integer, requested_at timestamptz NOT NULL DEFAULT clock_timestamp(), received_at timestamptz,
      PRIMARY KEY (tenant_id,txn_id,attempt))`);
  }
  async down(q:QueryRunner) { await q.query('DROP TABLE invoice_print_receipts'); }
}
