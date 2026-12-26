import { MigrationInterface, QueryRunner } from 'typeorm';

export class InvoiceSubmitReason1798300000000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query('ALTER TABLE baiwang_invoice_orders ADD COLUMN IF NOT EXISTS submit_reason varchar(180)');
  }
  async down() {
    // 应用回退后仍保留原订单的百旺回执。
  }
}
