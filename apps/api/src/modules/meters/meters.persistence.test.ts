import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { DataSource, QueryResult } from 'typeorm';
import { Broadcaster } from 'typeorm/subscriber/Broadcaster';
import { entities, Meter, MeterCharge, MeterOcrSample, MeterReading } from '../../entities';
import { UserRole } from '../../common/enums';
import { ResolvedAccess } from '../access/access.service';
import { MetersService } from './meters.service';
import { Meters1792900000000 } from '../../migrations/1792900000000-Meters';
import { MeterLearning1792900000001 } from '../../migrations/1792900000001-MeterLearning';
import { MeterChargePayments1792900000002 } from '../../migrations/1792900000002-MeterChargePayments';

/**
 * 在内存 PostgreSQL 里跑真实迁移和真实 SQL/事务，验证「读数→用量→账单→收款」这条链。
 * 不连接任何业务数据库。
 */
async function fixture() {
  const pg = new PGlite();
  await pg.exec(`
    CREATE TABLE communities(id serial PRIMARY KEY, tenant_id int, name text);
    CREATE TABLE houses(id serial PRIMARY KEY, tenant_id int, building_id int, room_no text);
    CREATE TABLE buildings(id serial PRIMARY KEY, tenant_id int, community_id int, building_no text);
    CREATE TABLE users(id serial PRIMARY KEY, tenant_id int, name text, phone text);
    INSERT INTO users(id, tenant_id, name) VALUES (7, 1, '张师傅');
  `);
  const ds = new DataSource({ type: 'postgres', entities, synchronize: false });
  await (ds as any).buildMetadatas();
  const runner = (connection: any, active = false): any => {
    const qr: any = {
      connection: ds,
      isReleased: false,
      isTransactionActive: active,
      data: {},
      connect: async () => undefined,
      release: async () => undefined,
      startTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      query: async (sql: string, params: any[] = [], structured = false) => {
        const out = await connection.query(sql, params);
        if (!structured) return out.rows;
        const result = new QueryResult();
        result.records = out.rows;
        result.raw = out.rows;
        result.affected = out.affectedRows;
        return result;
      },
    };
    qr.broadcaster = new Broadcaster(qr);
    qr.manager = ds.createEntityManager(qr);
    return qr;
  };
  (ds as any).isInitialized = true;
  ds.createQueryRunner = () => runner(pg);
  ds.transaction = ((callback: any) =>
    pg.transaction((tx: any) => callback(runner(tx, true).manager))) as any;

  await new Meters1792900000000().up({ query: (sql: string) => pg.query(sql) } as any);
  await new MeterLearning1792900000001().up({ query: (sql: string) => pg.query(sql) } as any);
  await new MeterChargePayments1792900000002().up({ query: (sql: string) => pg.query(sql) } as any);
  await pg.query(
    `INSERT INTO meters(tenant_id, meter_no, meter_type, name, unit, integer_digits, decimal_digits,
       multiplier, unit_price_cents, initial_reading, initial_reading_at, last_reading_value,
       last_reading_at, status, qr_token, billing_enabled)
     VALUES(1,'W-001','water','1号楼总表','m³',5,0,1,420,2400,'2026-09-01T00:00:00+08:00',2400,'2026-09-01T00:00:00+08:00','active','tok-1',true)`,
  );
  const storage: any = { toDisplayUrl: (url: string) => url || '' };
  const ocr: any = {};
  const service = new MetersService(
    ds.getRepository(Meter),
    ds.getRepository(MeterReading),
    ds.getRepository(MeterCharge),
    ds.getRepository(MeterOcrSample),
    {} as any,
    {} as any,
    {} as any,
    { findOne: async () => ({ name: '张师傅' }) } as any,
    ds,
    storage,
    ocr,
    {} as any,
  );
  return { pg, ds, service };
}

const user = { id: 7, tenantId: 1, role: UserRole.STAFF } as any;
const access = { scopeAll: true, communityIds: null } as ResolvedAccess;

function reading(value: number, at: string, requestId: string) {
  return {
    readingValue: value,
    readAt: at,
    photoKey: 'uploads/meter/test.jpg',
    clientRequestId: requestId,
    source: 'photo' as const,
  };
}

test('本次计费单价独立保存：复核改单价、账单重算，不改档案或其他账单', async () => {
  const { pg, service } = await fixture();
  try {
    const first = await service.createReading(1, reading(2410, '2026-10-30T09:00:00+08:00', 'price-first'), user, access);
    const reviewed = await service.reviewReading(first.reading.id, { unitPriceCents: 500 } as any, user, access);
    assert.equal(reviewed.charge!.unitPriceCents, 500);
    assert.equal(reviewed.charge!.receivableCents, 5000);
    assert.equal(reviewed.meter.unitPriceCents, 420);
    const adjusted = await service.adjustCharge(reviewed.charge!.id, { adjustmentCents: -100, unitPriceCents: 600, note: '本次单价更正' } as any, user, access);
    assert.equal(adjusted.unitPriceCents, 600);
    assert.equal(adjusted.receivableCents, 5900);
    const second = await service.createReading(1, reading(2415, '2026-10-31T09:00:00+08:00', 'price-second'), user, access);
    const next = await service.reviewReading(second.reading.id, {}, user, access);
    assert.equal(next.charge!.unitPriceCents, 420);
    assert.equal((await service.readingDetail(first.reading.id, user, access)).charge!.unitPriceCents, 600);
    await service.payCharge(reviewed.charge!.id, { amountCents: 1000, method: 'cash', clientRequestId: 'price-payment' } as any, user, access);
    await assert.rejects(service.adjustCharge(reviewed.charge!.id, { adjustmentCents: 0, unitPriceCents: 700 } as any, user, access), /已有收款/);
  } finally { await pg.close(); }
});

test('照片EXIF来源和拍摄时间跨保存、复核及列表刷新保留；相册不允许冒用设备位置', async () => {
  const { pg, service } = await fixture();
  const evidence = {photoSource:'album',locationSource:'photo_exif',locationStatus:'ready',photoTimeSource:'exif',photoTakenAt:'2026-10-30 09:10:11',photoTakenAtIso:null,locationCapturedAt:null,originalLatitude:31.2,originalLongitude:121.4};
  try {
    const created = await service.createReading(1,{...reading(2410,'2026-10-30T09:00:00+08:00','exif-save'),latitude:31.2,longitude:121.4,ocr:{status:'skipped',raw:{captureEvidence:evidence}}} as any,user,access);
    assert.deepEqual(created.reading.captureEvidence,evidence);
    await service.reviewReading(created.reading.id,{},user,access);
    assert.deepEqual((await service.readingDetail(created.reading.id,user,access)).reading.captureEvidence,evidence);
    assert.deepEqual((await service.listReadings({},user,access)).rows[0].captureEvidence,evidence);
    await assert.rejects(service.createReading(1,{...reading(2411,'2026-10-31T09:00:00+08:00','invalid-exif'),latitude:31.2,longitude:121.4,ocr:{status:'skipped',raw:{captureEvidence:{...evidence,locationSource:'device'}}}} as any,user,access),/定位来源/);
    const none={...evidence,locationSource:'none',locationStatus:'missing',originalLatitude:null,originalLongitude:null};
    await assert.rejects(service.createReading(1,{...reading(2411,'2026-10-31T09:00:00+08:00','invalid-none'),latitude:31.2,longitude:121.4,ocr:{status:'skipped',raw:{captureEvidence:none}}} as any,user,access),/定位来源/);
    const saved=await service.createReading(1,{...reading(2411,'2026-10-31T09:00:00+08:00','valid-none'),ocr:{status:'skipped',raw:{captureEvidence:none}}} as any,user,access);
    assert.equal(saved.reading.latitude,null);
    assert.equal(saved.reading.captureEvidence.locationStatus,'missing');
  } finally { await pg.close(); }
});

test('真实迁移/SQL：首次抄表→账单→第二次用量→幂等重试不重复出账', async () => {
  const { pg, service } = await fixture();
  try {
    const first = await service.createReading(
      1,
      reading(2410, '2026-10-01T09:00:00+08:00', 'req-1'),
      user,
      access,
    );
    assert.equal(first.reading.status, 'pending');
    assert.equal(first.charge, null);
    assert.equal(first.meter.lastReadingValue, 2400);
    const firstReviewed = await service.reviewReading(first.reading.id, {}, user, access);
    assert.equal(firstReviewed.reading.readingValue, 2410);
    assert.equal(firstReviewed.reading.previousValue, 2400);
    assert.equal(firstReviewed.reading.usageValue, 10);
    assert.equal(firstReviewed.charge?.amountCents, 4200);
    assert.equal(firstReviewed.charge?.period, '2026-10');
    assert.equal(firstReviewed.meter.lastReadingValue, 2410);

    const second = await service.createReading(
      1,
      reading(2415, '2026-10-05T09:00:00+08:00', 'req-2'),
      user,
      access,
    );
    const secondReviewed = await service.reviewReading(second.reading.id, {}, user, access);
    assert.equal(secondReviewed.reading.usageValue, 5);
    assert.equal(secondReviewed.charge?.amountCents, 2100);
    assert.equal(secondReviewed.charge?.receivableCents, 2100);

    const retry = await service.createReading(
      1,
      reading(2415, '2026-10-05T09:00:00+08:00', 'req-2'),
      user,
      access,
    );
    assert.equal(retry.reading.id, second.reading.id);
    assert.equal((await pg.query<any>('SELECT count(*)::int AS n FROM meter_readings')).rows[0].n, 2);
    assert.equal((await pg.query<any>('SELECT count(*)::int AS n FROM meter_charges')).rows[0].n, 2);

    const charges = await service.listCharges({ period: '2026-10' }, user, access);
    assert.equal(charges.total, 2);
    assert.equal(charges.totals.receivable, 6300);
    assert.equal(charges.totals.outstanding, 6300);

    const meters = await service.listMeters({}, user, access);
    assert.equal(meters.total, 1);
    assert.equal(meters.rows[0].lastReadingValue, 2415);
    assert.equal(meters.rows[0].unpaidCents, 6300);
    const summary = await service.summary({ period: '2026-10' }, user, access);
    assert.equal(summary.readings.meters_read, 1);
    assert.equal(summary.charges.outstanding, 6300);
  } finally {
    await pg.close();
  }
});

test('真实迁移/SQL：抄错不能当归零、补录时间不能早于最近一次、收款后不能改数', async () => {
  const { pg, service } = await fixture();
  try {
    const first = await service.createReading(1, reading(2410, '2026-10-01T09:00:00+08:00', 'r1'), user, access);
    await service.reviewReading(first.reading.id, {}, user, access);
    await assert.rejects(
      service.createReading(1, reading(2400, '2026-10-06T09:00:00+08:00', 'r2'), user, access),
      /小于上次/,
    );
    await assert.rejects(
      service.createReading(1, reading(2420, '2026-09-20T09:00:00+08:00', 'r3'), user, access),
      /早于最近一次抄表/,
    );

    const latest = await service.createReading(1, reading(2420, '2026-10-08T09:00:00+08:00', 'r4'), user, access);
    const latestReviewed = await service.reviewReading(latest.reading.id, {}, user, access);
    assert.equal(latestReviewed.reading.usageValue, 10);

    await service.payCharge(latestReviewed.charge!.id, { amountCents: 4200, method: 'cash' }, user, access);
    await assert.rejects(
      service.updateReading(latestReviewed.reading.id, { readingValue: 2421 }, user, access),
      /已收款/,
    );
    await assert.rejects(
      service.payCharge(latestReviewed.charge!.id, { amountCents: 1 }, user, access),
      /已结清/,
    );

    const before = await service.meterDetail(1, user, access);
    assert.equal(before.stats.unpaidCents, 4200);
    assert.equal(before.charges[0].paidCents, 4200);
  } finally {
    await pg.close();
  }
});

test('真实迁移/SQL：后台纠正读数会自动落学习样本，可标记进训练集', async () => {
  const { pg, service } = await fixture();
  try {
    const created = await service.createReading(1, reading(2410, '2026-10-01T09:00:00+08:00', 's1'), user, access);
    await service.reviewReading(created.reading.id, { readingValue: 2420, reviewNote: '识别少了一位' }, user, access);

    const list = await service.listOcrSamples({}, user, access);
    assert.equal(list.total, 1);
    assert.equal(list.rows[0].predictedValue, '2410.000');
    assert.equal(list.rows[0].correctedValue, '2420.000');
    assert.equal(list.rows[0].status, 'candidate');

    const marked = await service.updateOcrSample(list.rows[0].id, { status: 'training' }, user, access);
    assert.equal(marked.status, 'training');

    const rows = await pg.query(`SELECT predicted_value, corrected_value FROM meter_ocr_samples`);
    assert.equal(rows.rows.length, 1);
  } finally {
    await pg.close();
  }
});

test('真实迁移/SQL：作废最近一次抄表会回退表头读数并作废未收账单', async () => {
  const { pg, service } = await fixture();
  try {
    const first = await service.createReading(1, reading(2410, '2026-10-01T09:00:00+08:00', 'v1'), user, access);
    await service.reviewReading(first.reading.id, {}, user, access);
    const second = await service.createReading(1, reading(2420, '2026-10-06T09:00:00+08:00', 'v2'), user, access);
    await service.reviewReading(second.reading.id, {}, user, access);
    await service.updateReading(second.reading.id, { status: 'void', reviewNote: '抄错表' }, user, access);
    const detail = await service.meterDetail(1, user, access);
    assert.equal(detail.meter.lastReadingValue, 2410);
    assert.equal(detail.readings.filter((row) => row.status === 'void').length, 1);
    assert.equal(detail.charges[0].status, 'void');
  } finally {
    await pg.close();
  }
});


test('现场改数自动进入候选池：原图与裁切图保留，重试不重复，不自动训练', async () => {
  const { pg, service } = await fixture();
  try {
    const dto = { ...reading(2411, '2026-10-01T09:00:00+08:00', 'field-correction'),
      note: '末位在0和1之间，现场核对为1',
      ocr: { status: 'success' as const, provider: 'llm' as const, confidence: 90,
        raw: { predictedValue: 2414, digits: '02414', recognitionImageKey: 'uploads/meter/crop.png',
          imageTransform: { rotate: 180, scale: 2, x: 0, y: 0 } } },
    };
    const saved = await service.createReading(1, dto, user, access);
    await service.createReading(1, dto, user, access);
    const samples = await service.listOcrSamples({}, user, access);
    assert.equal(samples.total, 1);
    assert.equal(samples.rows[0].status, 'candidate');
    assert.equal(samples.rows[0].source, 'field');
    assert.equal(samples.rows[0].predictedValue, '2414.000');
    assert.equal(samples.rows[0].correctedValue, '2411.000');
    const rows = await pg.query<any>('SELECT photo_key, ocr_raw FROM meter_readings WHERE id=$1', [saved.reading.id]);
    assert.equal(rows.rows[0].photo_key, 'uploads/meter/test.jpg');
    assert.equal(rows.rows[0].ocr_raw.recognitionImageKey, 'uploads/meter/crop.png');
    const sampleRows = await pg.query<any>('SELECT corrected_digits FROM meter_ocr_samples');
    assert.equal(sampleRows.rows[0].corrected_digits, '02411');
  } finally { await pg.close(); }
});


test('抄表收款：部分收款重试不重复入账，变更同一请求被拒绝，刷新金额一致', async () => {
  const { pg, service } = await fixture();
  try {
    const created = await service.createReading(1, reading(2410, '2026-10-01T09:00:00+08:00', 'pay-reading'), user, access);
    const reviewed = await service.reviewReading(created.reading.id, {}, user, access);
    const id = reviewed.charge!.id;
    const payload = { amountCents: 1000, method: 'wechat', clientRequestId: 'meter-pay-1' };
    assert.equal((await service.payCharge(id, payload, user, access)).paidCents, 1000);
    assert.equal((await service.payCharge(id, payload, user, access)).paidCents, 1000);
    await assert.rejects(service.payCharge(id, { ...payload, amountCents: 1100 }, user, access), /同一收款请求/);
    await assert.rejects(service.payCharge(id, { ...payload, clientRequestId: 'other-tenant' }, { ...user, tenantId: 2 }, access), /不存在/);
    await assert.rejects(service.payCharge(id, { amountCents: 3300, method: 'cash', clientRequestId: 'too-much' }, user, access), /超过待收/);
    const final = await service.payCharge(id, { amountCents: 3200, method: 'cash', clientRequestId: 'meter-pay-2' }, user, access);
    assert.equal(final.status, 'paid');
    assert.equal((await service.payCharge(id, payload, user, access)).paidCents, 4200);
    const detail = await service.meterDetail(1, user, access);
    assert.equal(detail.stats.unpaidCents, 0);
    assert.equal(detail.charges[0].paidCents, 4200);
    const log = await pg.query('SELECT amount_cents, method FROM meter_charge_payments ORDER BY id');
    assert.deepEqual(log.rows, [{ amount_cents: 1000, method: 'wechat' }, { amount_cents: 3200, method: 'cash' }]);
  } finally { await pg.close(); }
});


test('账单读数来自对应抄表快照：首次减期初、第二次减上次，档案底数修改不覆盖账单', async () => {
  const { pg, service } = await fixture();
  try {
    const first = await service.createReading(1, reading(2410, '2026-10-01T09:00:00+08:00', 'bill-reading-1'), user, access);
    await service.reviewReading(first.reading.id, {}, user, access);
    const second = await service.createReading(1, reading(2415, '2026-10-05T09:00:00+08:00', 'bill-reading-2'), user, access);
    await service.reviewReading(second.reading.id, {}, user, access);
    await pg.query('UPDATE meters SET initial_reading = 9999 WHERE id = 1');
    const list = await service.listCharges({}, user, access);
    assert.equal(list.rows[0].previousValue, 2410);
    assert.equal(list.rows[0].readingValue, 2415);
    assert.equal(list.rows[0].usageValue, list.rows[0].readingValue! - list.rows[0].previousValue!);
    assert.equal(list.rows[1].previousValue, 2400);
    assert.equal(list.rows[1].readingValueText, '02410');
    assert.equal(list.rows[1].previousValueText, '02400');
    const detail = await service.meterDetail(1, user, access);
    assert.equal(detail.charges[0].readingValueText, list.rows[0].readingValueText);
    assert.equal(detail.charges[1].previousValue, 2400);
  } finally { await pg.close(); }
});


test('抄表GPS随原记录保存并复核后仍可读取，不使用档案安装坐标覆盖', async () => {
  const { pg, service } = await fixture();
  try {
    const created = await service.createReading(1, { ...reading(2410, '2026-10-30T09:00:00+08:00', 'gps-reading'), latitude: 31.2, longitude: 121.4, accuracy: 8 }, user, access);
    assert.equal(created.reading.latitude, 31.2);
    const reviewed = await service.reviewReading(created.reading.id, {}, user, access);
    assert.equal(reviewed.reading.status, 'confirmed');
    const saved = await service.readingDetail(created.reading.id, user, access);
    assert.equal(saved.reading.latitude, 31.2); assert.equal(saved.reading.longitude, 121.4);
    assert.equal(Number(saved.reading.gpsAccuracy), 8);
    await assert.rejects(service.reviewReading(created.reading.id, {}, user, access), /已经复核/);
  } finally { await pg.close(); }
});

test('员工正式版小程序码直达抄表，设备码与仪表必须同时匹配且受数据权限限制', async () => {
  const { pg, service } = await fixture();
  try {
    const calls: any[] = [];
    Object.assign(service, { wechat: { getUnlimitedWxaCode: async (...args: any[]) => {
      calls.push(args);
      return Buffer.from([255, 216, 255, 224]);
    } } });
    const code = await service.qrCode(1, user, access);
    const scene = 'm=M.1.' + code.shortCode;
    assert.deepEqual(calls, [[{ scene, page: 'pages/meter-read/meter-read', width: 600, envVersion: 'release', checkPath: true }, 'staff']]);
    assert.match(code.dataUrl, /^data:image\/jpeg;base64,/);
    assert.equal((await service.lookup(scene.slice(2), user, access)).rows[0].id, 1);
    assert.deepEqual((await service.lookup('M.2.' + code.shortCode, user, access)).rows, []);
    assert.deepEqual((await service.lookup(scene.slice(2), user, { ...access, scopeAll: false, communityIds: [] })).rows, []);
    assert.deepEqual((await service.lookup(scene.slice(2), { ...user, tenantId: 2 }, access)).rows, []);
    Object.assign(service, { wechat: { getUnlimitedWxaCode: async () => { throw new Error('微信拒绝'); } } });
    await assert.rejects(service.qrCode(1, user, access), /微信拒绝/);
  } finally { await pg.close(); }
});
