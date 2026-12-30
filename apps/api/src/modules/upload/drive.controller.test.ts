import test from 'node:test';
import assert from 'node:assert/strict';
import { DriveController, DRIVE_LIMIT } from './drive.controller';

const user = { id: 7, tenantId: 1, role: 'staff' };
const file = { originalname: Buffer.from('资料.txt').toString('latin1'), size: 1, buffer: Buffer.from('A') } as Express.Multer.File;

function fixture() {
  const keys = new Set<string>();
  let used = DRIVE_LIMIT - 1;
  const storage = {
    listDriveFiles: async (prefix: string) => [
      { id: 'reserved', size: used, time: 0 },
      ...[...keys].filter(k => k.startsWith(prefix)).map(k => ({ id: k.slice(prefix.length), size: 1, time: 1 })),
    ],
    putBufferAtKey: async (key: string) => keys.add(key),
    removeDriveFile: async (key: string) => keys.delete(key),
  };
  const db = { transaction: (fn: Function) => fn({ query: async (sql: string) => assert.match(sql, /pg_advisory_xact_lock/) }) };
  const access = { getAccess: async () => ({ isTenantAdmin: true }) };
  return new DriveController(storage as any, db as any, access as any);
}

test('exact quota, overflow and release after removal', async () => {
  const drive = fixture();
  const saved = await drive.upload(user, file);
  const result = await drive.list(user);
  assert.equal(result.used, 1073741824);
  assert.equal(result.files[0].name, '资料.txt');
  await assert.rejects(drive.upload(user, file), /空间不足/);
  await drive.remove(user, saved.id);
  assert.equal((await drive.list(user)).used, DRIVE_LIMIT - 1);
  assert.notEqual((await drive.upload(user, file)).id, saved.id);
});

test('isolate accounts, tenants and reject paths', async () => {
  const drive = fixture();
  const saved = await drive.upload(user, file);
  for (const other of [{ ...user, id: 8 }, { ...user, tenantId: 2 }]) {
    assert.deepEqual((await drive.list(other)).files, []);
    await drive.remove(other, saved.id);
  }
  await assert.rejects(drive.remove(user, '../' + saved.id), /文件不存在/);
  assert.equal((await drive.list(user)).files.length, 1);
});

test('deny owner accounts before touching storage', async () => {
  await assert.rejects(fixture().list({ ...user, role: 'owner' }), /后台账号/);
});
