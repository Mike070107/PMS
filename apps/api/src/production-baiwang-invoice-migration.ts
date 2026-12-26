import assert from 'node:assert/strict';
import { DataSource, QueryRunner } from 'typeorm';
import { InvoicePrintReceipts1798100000000 } from './migrations/1798100000000-InvoicePrintReceipts';
import { CashierInvoiceHistory1797500000001 } from './migrations/1797500000001-CashierInvoiceHistory';
import { InvoiceSubmitReason1798300000000 } from './migrations/1798300000000-InvoiceSubmitReason';
import { BaiwangInvoiceOrders1797500000000 } from './migrations/1797500000000-BaiwangInvoiceOrders';

export async function ensureInvoiceOrders(q: QueryRunner) {
  await q.startTransaction();
  try {
    await q.query("SET LOCAL lock_timeout='5s'");
    await q.query("SET LOCAL statement_timeout='30s'");
    await q.query('SELECT pg_advisory_xact_lock(1797500,1)');
    const [before]=await q.query("SELECT to_regclass('public.baiwang_invoice_orders') AS table_name");
    if(!before.table_name)await new BaiwangInvoiceOrders1797500000000().up(q);
    await q.query('SELECT tenant_id,receipt_no,vendor_id,draft_hash,buyer,buyer_tax_id,seller_tax_id,amount_cents,state,invoice_no,issue_day,created_by,created_at,updated_at FROM public.baiwang_invoice_orders LIMIT 0');
    await new InvoicePrintReceipts1798100000000().up(q);
    await new CashierInvoiceHistory1797500000001().up(q);
    await new InvoiceSubmitReason1798300000000().up(q);
    const keys=await q.query("SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='public.baiwang_invoice_orders'::regclass");
    for(const key of ['PRIMARY KEY (tenant_id, receipt_no)','UNIQUE (tenant_id, vendor_id)','UNIQUE (tenant_id, invoice_no)']){
      assert.ok(keys.some((item:{definition:string})=>item.definition===key),'百旺订单表唯一约束不匹配');
    }
    await q.commitTransaction();
  } catch(e) {
    await q.rollbackTransaction();
    throw e;
  }
}

async function main(){
  require('dotenv').config();
  assert.equal(process.env.NODE_ENV,'production');
  const db=new DataSource({type:'postgres',host:process.env.DB_HOST||'localhost',port:Number(process.env.DB_PORT||5432),username:process.env.DB_USER||'pms',password:process.env.DB_PASS,database:process.env.DB_NAME||'pms_repair',synchronize:false});
  await db.initialize();
  const q=db.createQueryRunner();
  try {
    const [id]=await q.query('SELECT current_database() AS db,current_user AS usr');
    assert.equal(id.db,'pms_repair');assert.equal(id.usr,'pms');
    await ensureInvoiceOrders(q);
    console.log('百旺开票订单表与唯一约束已核对');
  } finally {
    await q.release();
    await db.destroy();
  }
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1});
