import 'reflect-metadata';
import assert from 'node:assert/strict';
import {DataSource} from 'typeorm';
import {ReceiptPrinterHosts1797410000000} from './migrations/1797410000000-ReceiptPrinterHosts';
async function main() {
  const args = process.argv.slice(2);
  assert.ok(args.length === 1 && ['--check', '--apply'].includes(args[0]), 'Expected --check or --apply');
  require('dotenv').config();
  assert.equal(process.env.NODE_ENV, 'production', 'Only the installed production API environment is allowed');
  const db = new DataSource({ type: 'postgres', host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 5432), username: process.env.DB_USER || 'pms', password: process.env.DB_PASS || '', database: process.env.DB_NAME || 'pms_repair', synchronize: false });
  await db.initialize();
  const q = db.createQueryRunner();
  try {
    await q.connect();
    const [identity] = await q.query('SELECT current_database() AS database,current_user AS "user",inet_server_addr()::text AS address,inet_server_port() AS port');
    assert.equal(identity.database, 'pms_repair', 'Unexpected production database');
    assert.equal(identity.user, 'pms', 'Unexpected production database user');
    if(args[0]==='--apply') {
      await q.startTransaction();
      try {
        await q.query("SET LOCAL lock_timeout='5s'");
        await new ReceiptPrinterHosts1797410000000().up(q);
        await q.commitTransaction();
      } catch(e) {await q.rollbackTransaction();throw e;}
    }
    console.log(JSON.stringify(await q.query("SELECT to_regclass('public.receipt_print_hosts') IS NOT NULL AS present")));
  } finally {
    await q.release();
    await db.destroy();
  }
}

if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
