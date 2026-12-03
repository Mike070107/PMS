import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { DataSource, QueryResult } from 'typeorm';
import { Broadcaster } from 'typeorm/subscriber/Broadcaster';
import { entities, AccessCardIssueBatch, AccessCardIssueEvent, AccessCardIssueItem } from '../../entities';
import { AccessCardIssuance1789261200000 } from '../../migrations/1789261200000-AccessCardIssuance';
import { AccessCardIssueEvents1797400000000 } from '../../migrations/1797400000000-AccessCardIssueEvents';
import { AccessCardIssuanceService } from './access-card-issuance.service';

const user = { id: 9, tenantId: 1, role: 'tenant_admin' } as any;

async function fixture() {
  const pg = new PGlite();
  const ds = new DataSource({ type: 'postgres', entities, synchronize: false });
  await (ds as any).buildMetadatas();
  const runner = (connection: any, active = false): any => {
    const qr: any = {
      connection: ds, isReleased: false, isTransactionActive: active, data: {},
      connect: async () => {}, release: async () => {}, startTransaction: async () => {}, commitTransaction: async () => {}, rollbackTransaction: async () => {},
      query: async (sql: string, params: any[] = [], structured = false) => {
        const out = await connection.query(sql, params);
        if (!structured) return out.rows;
        const result = new QueryResult();
        result.records = out.rows; result.raw = out.rows; result.affected = out.affectedRows;
        return result;
      },
    };
    qr.broadcaster = new Broadcaster(qr);
    qr.manager = ds.createEntityManager(qr);
    return qr;
  };
  (ds as any).isInitialized = true;
  ds.createQueryRunner = () => runner(pg);
  ds.manager.transaction = ((cb: any) => pg.transaction((tx: any) => cb(runner(tx, true).manager))) as any;
  await pg.exec('CREATE TABLE houses(id integer PRIMARY KEY); INSERT INTO houses VALUES(1)');
  const qr: any = { query: (sql: string) => pg.query(sql) };
  for (const migration of [new AccessCardIssuance1789261200000(), new AccessCardIssueEvents1797400000000()]) {
    await migration.up(qr);
    await migration.up(qr); // 迁移必须可重入
  }
  const service: any = Object.create(AccessCardIssuanceService.prototype);
  service.batchRepo = ds.getRepository(AccessCardIssueBatch);
  service.itemRepo = ds.getRepository(AccessCardIssueItem);
  service.logger = { log: () => {}, error: () => {}, warn: () => {} };
  return { pg, ds, service };
}

async function seed(ds: DataSource, overrides: Partial<AccessCardIssueItem> = {}) {
  const batch = await ds.getRepository(AccessCardIssueBatch).save({
    tenantId: 1, houseId: 1, communityId: 1, buildingId: 1, legacyRoomKey: '228/26/602',
    addressSnapshot: '228/26/602', projectPhase: 'phase2', accessSystem: 'mjsystem',
    quantity: 1, targetBuildingIds: [26], workstationId: null, status: 'processing',
    currentSequence: 1, idempotencyKey: `fixture-${Math.random()}`,
  } as any);
  const token = Math.floor(Math.random() * 0xffff).toString(16).toUpperCase().padStart(4, '0');
  const item = await ds.getRepository(AccessCardIssueItem).save({
    tenantId: 1, batchId: batch.id, sequence: 1, cardStatus: 'card_completed',
    accessStatus: 'needs_operator', legacySyncStatus: 'synced', icCardNo: `A1B2${token}`,
    wgCardNo: `12${token}0`, cardCompletedAt: new Date('2026-12-03T01:00:00Z'),
    controllerResults: [{ buildingId: 26, buildingNo: '26', status: 'controller_failed', accessDatabaseWritten: true, deviceOffline: true }],
    lastErrorMessage: '设备离线，已添加到二期门禁系统，请人工下发权限',
    ...overrides,
  } as any);
  return { batch, item };
}

test('门禁主板离线：每小时自动重试只重新排队真离线项，并留下节点记录', async () => {
  const { ds, service } = await fixture();
  const { batch, item } = await seed(ds);
  const permanent = await seed(ds, { controllerResults: [{ buildingId: 26, buildingNo: '26', status: 'controller_failed', accessDatabaseWritten: false, deviceOffline: false }] });

  assert.equal(await service.requeueOfflineAccessCards(), 1);
  const requeued = await ds.getRepository(AccessCardIssueItem).findOneByOrFail({ id: item.id });
  assert.equal(requeued.accessStatus, 'pending');
  const untouched = await ds.getRepository(AccessCardIssueItem).findOneByOrFail({ id: permanent.item.id });
  assert.equal(untouched.accessStatus, 'needs_operator', '非离线失败不得自动重试');

  const events = await ds.getRepository(AccessCardIssueEvent).find({ where: { itemId: item.id, step: 'access_retry_auto' } });
  assert.equal(events.length, 1);
  assert.equal(events[0].status, 'waiting');
  assert.match(String(events[0].message), /每小时自动重试/);
  assert.deepEqual(events[0].detail.offlineBuildings, ['26']);

  // 已重新排队（pending）后同一轮不会再重复记录，避免整点风暴。
  assert.equal(await service.requeueOfflineAccessCards(), 0);
  assert.equal((await ds.getRepository(AccessCardIssueEvent).find({ where: { itemId: item.id } })).length, 1);
  assert.ok(batch.id > 0);
});

test('待处理：返回门禁/捷顺库未完成项，并给出离线项的下一次自动重试时间', async () => {
  const { ds, service } = await fixture();
  const { batch, item } = await seed(ds);
  const legacy = await seed(ds, { accessStatus: 'controller_uploaded', legacySyncStatus: 'waiting_retry', controllerResults: [] });
  const inProgress = await seed(ds, { accessStatus: 'pending', legacySyncStatus: 'pending', controllerResults: [], lastErrorMessage: null });

  const pending = await service.pendingIssues(user);
  assert.equal(pending.count, 2);
  assert.ok(!pending.rows.some((row: any) => row.itemId === inProgress.item.id), '正常执行中的卡片不应出现在待处理');
  const offlineRow = pending.rows.find((row: any) => row.itemId === item.id);
  assert.ok(offlineRow, '离线项必须出现在待处理');
  assert.deepEqual(offlineRow.offlineBuildings, ['26']);
  assert.ok(offlineRow.nextRetryAt instanceof Date, '离线项要有下一次自动重试时间');
  const legacyRow = pending.rows.find((row: any) => row.itemId === legacy.item.id);
  assert.equal(legacyRow.nextRetryAt, null, '捷顺库失败不承诺每小时自动重试');
  assert.equal(legacyRow.legacySyncStatus, 'waiting_retry');
  assert.equal(pending.rows[0].roomLabel, '228/26/602');
  assert.ok(batch.id > 0);
});

test('发卡节点时间线：按时间返回、只追加不覆盖，写卡/捷顺/门禁各节点成功失败都可查', async () => {
  const { ds, service } = await fixture();
  const { batch, item } = await seed(ds, { accessStatus: 'pending', legacySyncStatus: 'pending', controllerResults: [] });
  await service.recordIssueEvent(ds.manager, { tenantId: 1, batchId: batch.id, itemId: item.id, step: 'card_write', status: 'succeeded', message: '实卡写入并回读通过' });
  await service.recordIssueEvent(ds.manager, { tenantId: 1, batchId: batch.id, itemId: item.id, step: 'legacy_sync', status: 'failed', message: '捷顺库连接超时' });
  await service.recordIssueEvent(ds.manager, { tenantId: 1, batchId: batch.id, itemId: item.id, step: 'access_grant', status: 'failed', message: '26 号楼控制器离线' });

  const events = await service.issueEvents(batch.id, 1);
  assert.deepEqual(events.map((event: AccessCardIssueEvent) => event.step), ['card_write', 'legacy_sync', 'access_grant']);
  assert.deepEqual(events.map((event: AccessCardIssueEvent) => event.status), ['succeeded', 'failed', 'failed']);
  assert.equal(events[1].message, '捷顺库连接超时');
});
