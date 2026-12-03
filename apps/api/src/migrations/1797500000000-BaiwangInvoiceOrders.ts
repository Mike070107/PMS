import { MigrationInterface, QueryRunner } from 'typeorm';

export class BaiwangInvoiceOrders1797500000000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`CREATE TABLE baiwang_invoice_orders (
      tenant_id integer NOT NULL, receipt_no varchar(60) NOT NULL, vendor_id varchar(80) NOT NULL,
      draft_hash char(64) NOT NULL, buyer varchar(100) NOT NULL, buyer_tax_id varchar(20) NOT NULL,
      seller_tax_id varchar(20) NOT NULL, amount_cents bigint NOT NULL CHECK (amount_cents > 0),
      state varchar(16) NOT NULL CHECK (state IN ('pending','accepted','review','issued')),
      invoice_no varchar(20), issue_day varchar(10), created_by integer NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant_id,receipt_no), UNIQUE(tenant_id,vendor_id), UNIQUE(tenant_id,invoice_no)
    )`);
  }
  async down(db: QueryRunner) {
    // 仅空表可以撤销迁移，已经受理的订单是防重依据。
    await db.query('LOCK TABLE baiwang_invoice_orders IN ACCESS EXCLUSIVE MODE');
    const [row] = await db.query('SELECT EXISTS(SELECT 1 FROM baiwang_invoice_orders) AS used');
    if (row.used) throw new Error('已有百旺订单，请保留开票记录');
    await db.query('DROP TABLE baiwang_invoice_orders');
  }
}
