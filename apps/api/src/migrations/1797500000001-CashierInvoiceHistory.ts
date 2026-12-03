import { MigrationInterface, QueryRunner } from 'typeorm';

export class CashierInvoiceHistory1797500000001 implements MigrationInterface {
  async up(db:QueryRunner){
    await db.query(`CREATE TABLE IF NOT EXISTS baiwang_cashier_previews(
      tenant_id integer NOT NULL, txn_id bigint NOT NULL, prepared_at timestamptz, default_draft jsonb,
      failed_at timestamptz, PRIMARY KEY(tenant_id,txn_id))`);
    await db.query(`ALTER TABLE baiwang_invoice_orders
      ADD COLUMN IF NOT EXISTS submit_started_at timestamptz,
      ADD COLUMN IF NOT EXISTS submit_finished_at timestamptz,
      ADD COLUMN IF NOT EXISTS submit_outcome varchar(16),
      ADD COLUMN IF NOT EXISTS original_pdf bytea`);
  }
  async down(){
    throw Error('已归档的原票和调用记录须保留，应用回退不撤销该迁移');
  }
}
