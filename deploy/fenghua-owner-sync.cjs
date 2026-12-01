'use strict';
const { createRequire } = require('node:module');
const path = require('node:path');
const norm = value => String(value ?? '').normalize('NFKC').trim();

function changesFor(owner, previous, current) {
  const changes = {};
  if (!previous || previous.identity !== current.identity) return changes;
  if (current.name && current.name !== previous.name && current.name !== norm(owner.name))
    changes.name = current.name;
  if (current.phones.length && JSON.stringify(current.phones) !== JSON.stringify(previous.phones) &&
      !current.phones.includes(norm(owner.phone))) changes.phone = current.phones[0];
  return changes;
}
module.exports = { changesFor };

function address(phase, road, lane, building, room) {
  return JSON.stringify([phase, road, lane, building, room].map(norm));
}

async function run() {
  const load = createRequire(path.resolve('package.json'));
  const { MisFeesService } = load('./dist/modules/fees/mis-fees.service.js');
  const { Client } = load('pg');
  const tenant = Number(process.env.MIS_FEES_TENANT_ID || 1);
  const result = await new MisFeesService().mirrorRead(`
    SELECT l.管理处 office,l.地址1 road,l.地址2 lane,l.地址3 building,s.室 room,
           CONVERT(varchar(20),z.ZH_ID) zh,z.姓名 name,z.移动电话 mobile,z.固定电话 tel
    FROM dbo.业主表 z JOIN dbo.室表 s ON s.S_ID=z.S_ID JOIN dbo.楼表 l ON l.L_ID=s.L_ID
    WHERE l.管理处 IN ('01','02','03')`, {}, 15000);
  const source = result.recordset || result.recordsets?.[0];
  if (!source?.length) throw Error('MIS_SOURCE_EMPTY');
  const index = new Map();
  for (const row of source) {
    const phase = norm(row.office) === '01' ? 1 : 2;
    const keys = new Set([address(phase, row.road, row.lane, row.building, row.room)]);
    if (norm(row.building) === '非居住' || norm(row.building) === norm(row.room))
      keys.add(address(phase, row.road, row.lane, row.room, '商铺'));
    for (const key of keys) {
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(row);
    }
  }
  const db = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
    user: process.env.DB_USER, password: process.env.DB_PASS, database: process.env.DB_NAME,
    connectionTimeoutMillis: 8000, statement_timeout: 20000 });
  await db.connect();
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await db.query("SET LOCAL lock_timeout='5s'");
    await db.query("SELECT pg_advisory_xact_lock(hashtext('fenghua-owner-field-sync'))");
    await db.query(`CREATE TABLE IF NOT EXISTS fenghua_owner_sync_state (
      tenant_id integer PRIMARY KEY, snapshot jsonb NOT NULL, checked_at timestamptz NOT NULL)`);
    await db.query(`CREATE TABLE IF NOT EXISTS fenghua_owner_sync_audit (
      tenant_id integer NOT NULL, owner_id bigint NOT NULL, changed_at timestamptz NOT NULL DEFAULT now(),
      previous_values jsonb NOT NULL, applied_values jsonb NOT NULL)`);
    const saved = await db.query('SELECT snapshot FROM fenghua_owner_sync_state WHERE tenant_id=$1', [tenant]);
    const previous = saved.rows[0]?.snapshot || {};
    const { rows } = await db.query(`SELECT u.id,u.name,u.phone,u.house_id,u.legacy_ref,c.name community,
      coalesce(nullif(h.road_name,''),b.road_name) road,b.lane,b.building_no building,h.room_no room,
      count(*) over(partition by h.id) owners FROM users u JOIN houses h ON h.id=u.house_id
      JOIN buildings b ON b.id=h.building_id JOIN communities c ON c.id=b.community_id
      WHERE u.tenant_id=$1 AND u.role='owner' AND u.status='active' AND h.archived_at IS NULL
      AND c.name IN ('枫桦景苑一期','枫桦景苑二期')`, [tenant]);
    const snapshot = {};
    let names = 0, phones = 0;
    for (const owner of rows) {
      const key = address(owner.community.endsWith('一期') ? 1 : 2, owner.road, owner.lane, owner.building, owner.room);
      let candidates = index.get(key) || [];
      if (candidates.length > 1 || Number(owner.owners) > 1)
        candidates = candidates.filter(r => ['mis:zh:' + r.zh, 'wjwy:zh:' + r.zh].includes(owner.legacy_ref));
      if (candidates.length !== 1) continue;
      const row = candidates[0];
      const numbers = value => [...new Set(norm(value).match(/(?<!\d)1[3-9]\d{9}(?!\d)/g) || [])];
      const mobile = numbers(row.mobile);
      const current = { identity: JSON.stringify([key, owner.house_id, String(row.zh)]),
        name: norm(row.name), phones: mobile.length ? mobile : numbers(row.tel) };
      snapshot[owner.id] = current;
      const changes = changesFor(owner, previous[owner.id], current);
      const fields = Object.keys(changes);
      if (!fields.length) continue;
      const before = Object.fromEntries(fields.map(field => [field, owner[field]]));
      const assignments = fields.map((field, i) => field + '=$' + (i + 3)).join(',');
      const updated = await db.query('UPDATE users SET ' + assignments + ',updated_at=now() WHERE tenant_id=$1 AND id=$2',
        [tenant, owner.id, ...Object.values(changes)]);
      if (updated.rowCount !== 1) throw Error('OWNER_CHANGED');
      await db.query('INSERT INTO fenghua_owner_sync_audit(tenant_id,owner_id,previous_values,applied_values) VALUES($1,$2,$3,$4)',
        [tenant, owner.id, before, changes]);
      if (changes.name) names++;
      if (changes.phone) phones++;
    }
    const matched = Object.keys(snapshot).length;
    if (!matched) throw Error('NO_MATCHED_OWNERS');
    await db.query(`INSERT INTO fenghua_owner_sync_state VALUES($1,$2,now())
      ON CONFLICT (tenant_id) DO UPDATE SET snapshot=excluded.snapshot,checked_at=excluded.checked_at`, [tenant,snapshot]);
    await db.query('COMMIT');
    console.log(new Date().toISOString(), JSON.stringify({ matched, skipped: rows.length-matched, names, phones }));
  } finally { await db.end(); }
}
if (require.main === module) run().then(() => process.exit(0)).catch(error => {
  console.error(new Date().toISOString(), 'owner sync failed', error.code || error.name);
  process.exit(1);
});
