import assert from 'node:assert/strict';
import test from 'node:test';
import { AccessCardIssuanceService } from './access-card-issuance.service';
import { mapLegacyCardRow } from './legacy-card-history.util';
import { icToWg } from './access-card-routing';
import { ForbiddenException, RequestMethod, ServiceUnavailableException } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { PERMISSION_KEY } from '../../common/require-permission.decorator';
import { AccessCardIssuanceController } from './access-card-issuance.controller';
import { AccessCard, AccessCardLegacySnapshot, Building, BusinessLog } from '../../entities';

const user = { id: 7, tenantId: 3 } as never;
const scopeAll = { scopeAll: true } as never;

test('商铺门禁卡关联校验原卡、管理范围与地址冲突，重复保存只记一条日志', async () => {
  const service = Object.create(AccessCardIssuanceService.prototype) as AccessCardIssuanceService;
  const shops = [
    { id: 41, tenantId: 3, communityId: 8, buildingType: 'shop', buildingNo: 'S-08', shopName: '建行' },
    { id: 42, tenantId: 3, communityId: 9, buildingType: 'shop', buildingNo: 'S-09', shopName: '药房' },
  ];
  const history = [
    { cardInfoId: 10, personName: '建行/1', icCardNo: 'B9F7D803' },
    { cardInfoId: 11, personName: '已隐藏建行', icCardNo: '9B8FD803' },
    { cardInfoId: 12, personName: '228/50/202/8', icCardNo: 'BA81D603' },
    { cardInfoId: 13, personName: '药房', icCardNo: '0181D603' },
    { cardInfoId: 14, personName: 'S-08', icCardNo: '0281D603' },
  ];
  const rows: Array<Record<string, any>> = [{ id: 90, tenantId: 3, houseId: 8, shopBuildingId: null, cardNo: '0281D603' }];
  const audit: unknown[] = [];
  const cardRepo = {
    findBy: async (where: any) => rows.filter(row => row.tenantId === where.tenantId && row.shopBuildingId === where.shopBuildingId),
    findOneByOrFail: async (where: any) => rows.find(row => row.tenantId === where.tenantId && row.cardNo === where.cardNo),
    createQueryBuilder: () => {
      let key: any;
      let insert: any;
      return {
        where(_sql: string, args: any) { key = args; return this; },
        andWhere(_sql: string, args: any) { key = { ...key, ...args }; return this; },
        async getMany() { return rows.filter(row => row.tenantId === key.tenantId && (key.numbers.includes(row.cardNo) || row.externalRef === key.externalRef)); },
        insert() { return this; },
        values(values: any) { insert = values; return this; },
        orIgnore() { return this; },
        returning() { return this; },
        async execute() { const row = { id: rows.length + 1, ...insert }; rows.push(row); return { raw: [row] }; },
      };
    },
  };
  const manager = {
    getRepository(entity: unknown) {
      if (entity === Building) return {
        findOne: async ({ where }: any) => shops.find(shop => shop.id === where.id && shop.tenantId === where.tenantId && shop.buildingType === where.buildingType),
        findBy: async ({ tenantId }: any) => shops.filter(shop => shop.tenantId === tenantId),
      };
      if (entity === AccessCardLegacySnapshot) return { findOneBy: async ({ tenantId }: any) => tenantId === 3 ? { history } : null };
      if (entity === AccessCard) return cardRepo;
      if (entity === BusinessLog) return { save: async (log: unknown) => audit.push(log) };
      throw new Error('Unexpected repository');
    },
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn(manager),
  };
  Object.assign(service, { buildingRepo: { manager } });
  const enabled = { scopeAll: false, communityIds: [8] } as never;
  assert.deepEqual((await service.shopCards(41, user, enabled)).candidates.map(card => card.id), [10, 14]);
  await assert.rejects(service.bindShopCard(42, 13, user, enabled), /管理范围/);
  for (const id of [11, 12, 13]) await assert.rejects(service.bindShopCard(41, id, user, enabled), /不可关联/);
  await assert.rejects(service.bindShopCard(41, 14, user, enabled), /已关联其他地址/);
  assert.deepEqual(await service.bindShopCard(41, 10, user, enabled), { cardNo: 'B9F7D803', status: 'active' });
  await service.bindShopCard(41, 10, user, enabled);
  assert.equal(audit.length, 1);
  assert.deepEqual((await service.shopCards(41, user, enabled)).cards, [{ cardNo: 'B9F7D803', status: 'active' }]);
  assert.equal(rows[1].houseId, null);
});

const toIso = (milliseconds: number) => new Date(milliseconds).toISOString();
const rawRows = [
  {
    personId: 26412, personNo: '11296', sequence: 8, icCardNo: 'B9F7D803',
    issuedAt: toIso(1794207499000), personName: '228/50/202/8', cardInfoId: 12026,
    personCreatedAt: toIso(1794207426000), lastSwipeAt: null, lastDevice: null,
  },
  {
    personId: 26411, personNo: '11295', sequence: 7, icCardNo: '9B8FD803',
    issuedAt: toIso(1794207475000), personName: '228/50/202/7', cardInfoId: 12025,
    personCreatedAt: toIso(1794207426000), lastSwipeAt: null, lastDevice: null,
  },
  {
    personId: 26410, personNo: '11294', sequence: 6, icCardNo: 'BA81D603',
    issuedAt: toIso(1794207452000), personName: '228/50/202/6', cardInfoId: 12024,
    personCreatedAt: toIso(1794207426000), lastSwipeAt: null, lastDevice: null,
  },
  {
    personId: 23100, personNo: '00007993', sequence: 5, icCardNo: '5FB481B9',
    issuedAt: toIso(1521008919000), personName: '228/50/202/5', cardInfoId: 8763,
    personCreatedAt: toIso(1521008542263), lastSwipeAt: toIso(1563956624000), lastDevice: '3号岗入口',
  },
  {
    personId: 20407, personNo: '00005600', sequence: 4, icCardNo: '3355F180',
    issuedAt: toIso(1388302377000), personName: '已隐藏228/50/202/4', cardInfoId: 5633,
    personCreatedAt: toIso(1512538738403), lastSwipeAt: null, lastDevice: null,
  },
  {
    personId: 20406, personNo: '00005599', sequence: 3, icCardNo: 'B4A3C4B9',
    issuedAt: toIso(1388302375000), personName: '已隐藏228/50/202/3', cardInfoId: 5632,
    personCreatedAt: toIso(1512538738403), lastSwipeAt: toIso(1605490393000), lastDevice: '2号岗入口',
  },
  {
    personId: 20405, personNo: '00005598', sequence: 2, icCardNo: '7325EA80',
    issuedAt: toIso(1388302373000), personName: '已隐藏228/50/202/2', cardInfoId: 5631,
    personCreatedAt: toIso(1512538738403), lastSwipeAt: toIso(1604302556000), lastDevice: '3号岗出口',
  },
  {
    personId: 20404, personNo: '00005597', sequence: 1, icCardNo: 'A39CEC80',
    issuedAt: toIso(1388302370000), personName: '已隐藏228/50/202/1', cardInfoId: 5630,
    personCreatedAt: toIso(1512538738403), lastSwipeAt: toIso(1605175287000), lastDevice: '3号岗入口',
  },
];

const snapshot: any = {
  id: 1,
  tenantId: 3,
  roomKey: '228/50/202',
  status: 'ready',
  history: rawRows,
  permissions: [],
  permissionStatus: 'ready',
  refreshedAt: new Date(),
};

function makeService() {
  const service = Object.create(AccessCardIssuanceService.prototype) as AccessCardIssuanceService;
  const state = service as unknown as Record<string, any>;
  const enqueued: Array<Record<string, unknown>> = [];
  const audits: Array<Record<string, unknown>> = [];
  let nextTaskId = 900;
  const context = {
    community: { id: 2, name: '枫桦景苑二期' },
    building: { id: 119, buildingNo: '50', lane: '228' },
    house: { id: 1435, roomNo: '202' },
    roomKey: '228/50/202',
    legacyStorageRoomKey: '228/50/202',
  };
  state.itemRepo={manager:{query:async()=>[]}};
  state.requireTenant = () => 3;
  state.legacySnapshotRepo = {
    findOne: async () => snapshot,
    find: async () => [snapshot],
    save: async (value: unknown) => value,
    create: (value: unknown) => value,
  };
  state.requestLegacyHistory = async () => snapshot;
  state.waitLegacyHistory = async () => snapshot;
  state.resolveLegacyRoomByInput = async () => context;
  state.findLegacyCardById = async () => ({ row: rawRows[0], snapshot });
  state.resolveLegacyCardRoom = async () => context;
  state.writeLegacyCardAudit = async (...args: unknown[]) => { audits.push({ args }); return undefined; };
  state.enqueueHistoryAuthorization = async (input: Record<string, unknown>) => {
    enqueued.push(input);
    const target = (input.targetBuildings as Array<{ buildingNo: string }>)[0];
    if (target?.buildingNo === '41') throw new Error('41 号楼控制器离线');
    nextTaskId += 1;
    return { id: nextTaskId };
  };
  state.authorizationRepo = {
    find: async () => [],
    manager: { getRepository: () => ({ create: (value: unknown) => value, save: async (value: unknown) => value }) },
  };
  state.buildingRepo = {
    find: async () => [
      { id: 119, buildingNo: '50' },
      { id: 41, buildingNo: '41' },
      { id: 26, buildingNo: '26' },
    ],
  };
  state.agentRepo = {
    find: async ({ where }: { where: { kind: string } }) => where.kind === 'legacy_sync'
      ? [{
        agentKey: 'legacy', kind: 'legacy_sync', enabled: true, status: 'online',
        lastSeenAt: new Date(), version: '2.5.48', capabilities: {},
      }]
      : [{
        agentKey: 'gateway', kind: 'access_gateway', enabled: true, status: 'online',
        lastSeenAt: new Date(), version: '2.5.48', capabilities: { remoteDoorControl: true },
      }],
  };
  return { service, state, enqueued, audits, snapshot, context };
}

test('mapLegacyCardRow 解析已隐藏前缀，不把整串当房号', () => {
  const visible = mapLegacyCardRow(rawRows[0] as never);
  assert.equal(visible.roomLabel, '228/50/202');
  assert.equal(visible.hidden, false);
  assert.equal(visible.status, '在用');
  assert.equal(visible.id, 12026);
  assert.equal(visible.wgCardNo, icToWg('B9F7D803'));
  assert.equal(visible.fieldsIncomplete, false);

  const hidden = mapLegacyCardRow(rawRows[4] as never);
  assert.equal(hidden.roomLabel, '228/50/202');
  assert.equal(hidden.hidden, true);
  assert.equal(hidden.status, '已隐藏');
  assert.equal(hidden.sequence, 4);
  assert.equal(hidden.id, 5633);
});

test('旧助手缺 personName/时间字段：房号兜底、hidden=null、fieldsIncomplete=true', () => {
  const oldRow = mapLegacyCardRow({
    personId: 26412,
    personNo: '11296',
    sequence: 8,
    icCardNo: 'B9F7D803',
    issuedAt: '2026-11-09T14:58:19',
    personName: null,
    cardInfoId: null,
    personCreatedAt: null,
    lastSwipeAt: null,
    lastDevice: null,
  } as never, 1, '228/50/202');
  assert.equal(oldRow.roomLabel, '228/50/202');
  assert.equal(oldRow.hidden, null);
  assert.equal(oldRow.status, '在用');
  assert.equal(oldRow.fieldsIncomplete, true);
  assert.equal(oldRow.wgCardNo, '21663417');
});

test('cards/history 旧助手返回时用请求地址兜底 roomLabel', async () => {
  const { service, state } = makeService();
  const oldSnapshot = {
    ...snapshot,
    history: [{
      personId: 26412,
      personNo: '11296',
      sequence: 8,
      icCardNo: 'B9F7D803',
      issuedAt: '2026-11-09T14:58:19',
      personName: null,
      cardInfoId: null,
      personCreatedAt: null,
      lastSwipeAt: null,
      lastDevice: null,
    }],
  };
  state.legacySnapshotRepo.findOne = async () => oldSnapshot;
  state.requestLegacyHistory = async () => oldSnapshot;
  state.waitLegacyHistory = async () => oldSnapshot;
  const result = await service.getLegacyCardHistory(2, '228/50/202', undefined, user, scopeAll);
  assert.equal((result as any).fieldsIncomplete, true);
  assert.equal((result as any).rows[0].roomLabel, '228/50/202');
  assert.equal((result as any).rows[0].hidden, null);
  assert.equal((result as any).rows[0].status, '在用');
});

test('cards/history 返回 228/50/202 的 8 条捷顺发卡记录', async () => {
  const { service } = makeService();
  const result = await service.getLegacyCardHistory(2, '228/50/202', undefined, user, scopeAll);
  assert.equal((result as any).status, 'ready');
  assert.equal((result as any).rows.length, 8);
  assert.equal((result as any).rows.filter((row: any) => row.hidden).length, 4);
  assert.equal((result as any).rows[0].personNo, '11296');
  assert.equal((result as any).rows[0].roomLabel, '228/50/202');
  // 该户所属楼栋（50 号楼）在 .88 的门禁系统，供发卡页默认选择。
  assert.equal((result as any).rows[0].accessSystem, 'iccard');
});

test('cards/history phase1 房号的行 accessSystem=null', async () => {
  const { service, state } = makeService();
  state.resolveLegacyRoomByInput = async () => ({
    community: { id: 1, name: '枫桦景苑一期' },
    building: { id: 5, lane: '198', buildingNo: '1' },
    house: { id: 9, roomNo: '101' },
    roomKey: '198/1/101',
    legacyStorageRoomKey: '198/01/101',
  });
  const result = await service.getLegacyCardHistory(1, '198/1/101', undefined, user, scopeAll);
  assert.equal((result as any).rows.length > 0, true);
  assert.ok((result as any).rows.every((row: any) => row.accessSystem === null));
});

test('apply-mdb 按系统入队；房号不属于该系统时明确失败', async () => {
  const { service, enqueued, audits } = makeService();
  const result = await service.applyLegacyCardMdb(12026, { systems: ['iccard', 'mjsystem'] }, user, scopeAll);
  assert.equal((result as any).results.length, 2);
  const iccard = (result as any).results.find((row: any) => row.system === 'iccard');
  const mjsystem = (result as any).results.find((row: any) => row.system === 'mjsystem');
  assert.equal(iccard.status, 'queued');
  assert.equal(mjsystem.status, 'failed');
  assert.match(mjsystem.error, /门禁系统/);
  assert.equal(enqueued.length, 1);
  assert.equal((enqueued[0] as any).operation, 'access_database_only');
  assert.equal(audits.length, 1);
});

test('apply-mdb 不传 systems 时默认写本楼栋系统（iccard / mjsystem 各一例）', async () => {
  // 50 号楼 = iCCard；不传 systems 时默认按本楼栋系统入队。
  const iccard = makeService();
  const iccardResult: any = await iccard.service.applyLegacyCardMdb(12026, {} as never, user, scopeAll);
  assert.deepEqual(iccardResult.results.map((row: any) => row.system), ['iccard']);
  assert.equal(iccardResult.results[0].status, 'queued');
  assert.equal(iccardResult.taskIds.length, 1);
  assert.equal((iccard.enqueued[0] as any).targetBuildings[0].accessSystem, 'iccard');
  assert.equal((iccard.enqueued[0] as any).targetBuildings[0].buildingNo, '50');
  assert.deepEqual((iccard.audits[0] as any).args[3].systems, ['iccard']);

  // 26 号楼 = MjSystem；传空数组也走默认。
  const mjsystem = makeService();
  mjsystem.state.resolveLegacyCardRoom = async () => ({
    ...mjsystem.context,
    building: { ...mjsystem.context.building, buildingNo: '26' },
  });
  const mjResult: any = await mjsystem.service.applyLegacyCardMdb(12026, { systems: [] } as never, user, scopeAll);
  assert.deepEqual(mjResult.results.map((row: any) => row.system), ['mjsystem']);
  assert.equal(mjResult.results[0].status, 'queued');
  assert.equal((mjsystem.enqueued[0] as any).targetBuildings[0].accessSystem, 'mjsystem');
});

test('apply-mdb 未传 systems 且本楼栋未配置门禁路由时明确 400', async () => {
  const { service, state, context } = makeService();
  state.resolveLegacyCardRoom = async () => ({
    ...context,
    building: { ...context.building, buildingNo: '99' },
  });
  await assert.rejects(
    service.applyLegacyCardMdb(12026, {} as never, user, scopeAll),
    /门禁路由尚未配置/,
  );
});

test('grant-boards 多主板部分失败不影响其他主板', async () => {
  const { service, enqueued } = makeService();
  const result = await service.grantLegacyCardBoards(12026, {
    buildingNos: ['50', '41', '26'],
    mode: 'add',
  }, user, scopeAll);
  const rows = (result as any).results;
  assert.equal(rows.find((row: any) => row.buildingNo === '50').status, 'ok');
  assert.equal(rows.find((row: any) => row.buildingNo === '41').status, 'failed');
  assert.equal(rows.find((row: any) => row.buildingNo === '26').status, 'ok');
  assert.equal(enqueued.length, 3);
  assert.deepEqual(enqueued.map((row: any) => row.operation), ['controller_upload', 'controller_upload', 'controller_upload']);
});

test('grant-boards remove 使用 controller_revoke', async () => {
  const { service, enqueued } = makeService();
  const result = await service.grantLegacyCardBoards(12026, {
    buildingNos: ['50'],
    mode: 'remove',
  }, user, scopeAll);
  assert.equal((result as any).results[0].status, 'ok');
  assert.equal((enqueued[0] as any).operation, 'controller_revoke');
});

test('grant-boards 网关离线时返回 offline 而不是 failed', async () => {
  const { service, state } = makeService();
  state.agentRepo = { find: async () => [] };
  const result = await service.grantLegacyCardBoards(12026, {
    buildingNos: ['50', '41'],
    mode: 'add',
  }, user, scopeAll);
  assert.deepEqual((result as any).results.map((row: any) => row.status), ['offline', 'offline']);
});

test('单卡详情聚合已写入系统和已授权楼栋', async () => {
  const { service, state, snapshot: source } = makeService();
  const wg = icToWg('B9F7D803');
  source.permissions = [
    { wgCardNo: wg, accessSystem: 'iccard', buildingNo: '50', controller: '50号大门', door: '50号大门', sourceTable: 't_d_Privilege' },
  ];
  state.authorizationRepo.find = async () => [{
    id: 1,
    operation: 'controller_upload',
    status: 'completed',
    targetBuildings: [{ id: 41, buildingNo: '41', accessSystem: 'iccard' }],
    createdAt: new Date(),
  }];
  const result = await service.getLegacyCard(12026, user, scopeAll);
  assert.deepEqual((result as any).appliedSystems, ['iccard']);
  assert.deepEqual((result as any).grantedBuildings, ['41', '50']);
});

/** grant-options 依赖设备管理（listDoorControllers）的 phase2 路由，单独搭一套 fake repo。 */
function makeGrantOptionsService() {
  const service = Object.create(AccessCardIssuanceService.prototype) as AccessCardIssuanceService;
  const state = service as unknown as Record<string, any>;
  const communities = [
    { id: 2, name: '枫桦景苑二期', enabled: true },
    { id: 229, name: '枫桦景苑二期B', enabled: true },
    { id: 1, name: '枫桦景苑一期', enabled: true },
  ];
  const buildings = [
    { id: 11, communityId: 2, lane: '228', buildingNo: '11' },
    // 同一楼栋号重复记录：授权选项要按 buildingNo 去重。
    { id: 111, communityId: 2, lane: '228', buildingNo: '11' },
    { id: 9, communityId: 2, lane: '228', buildingNo: '9' },
    { id: 26, communityId: 2, lane: '228', buildingNo: '26' },
    // 不在二期联网门禁路由里：不能出现在授权选项。
    { id: 99, communityId: 2, lane: '228', buildingNo: '99' },
    // 另一个二期小区：不能串到这张卡的候选里。
    { id: 31, communityId: 229, lane: '228', buildingNo: '31' },
  ];
  state.requireTenant = () => 3;
  state.findLegacyCardById = async () => ({ row: { personName: '228/11/101/1', icCardNo: 'B9F7D803' }, snapshot: {} });
  state.resolveLegacyCardRoom = async () => ({
    community: communities[0],
    building: buildings[0],
    house: { id: 7, buildingId: 11, roomNo: '101' },
    roomKey: '228/11/101',
    legacyStorageRoomKey: '228/11/101',
  });
  state.communityRepo = {
    find: async () => communities,
    findOne: async ({ where }: { where: { id: number } }) => communities.find((item) => item.id === where.id) ?? null,
  };
  state.buildingRepo = {
    find: async ({ where }: { where: { communityId?: { _value?: number[]; value?: number[] } } }) => {
      const ids = where?.communityId?._value ?? where?.communityId?.value ?? [];
      return buildings.filter((building) => !ids.length || ids.includes(building.communityId));
    },
  };
  state.agentRepo = {
    find: async ({ where }: { where: { kind: string } }) => where.kind === 'access_gateway'
      ? [{ agentKey: 'gateway', kind: 'access_gateway', enabled: true, status: 'online', lastSeenAt: new Date(), version: '2.5.48', capabilities: { remoteDoorControl: true } }]
      : [{ agentKey: 'legacy', kind: 'legacy_sync', enabled: true, status: 'online', lastSeenAt: new Date(), version: '2.5.48', capabilities: {} }],
  };
  state.authorizationRepo = {
    find: async () => [],
    findOne: async () => null,
    manager: { getRepository: () => ({ create: (value: unknown) => value, save: async (value: unknown) => value }) },
  };
  return { service, state };
}

test('cards/:id/grant-options：只返回该卡所在小区二期路由门栋（去重+自然排序）并带本楼栋', async () => {
  const { service } = makeGrantOptionsService();
  const result: any = await service.getLegacyCardGrantOptions(12026, user, scopeAll);
  assert.equal(result.communityId, 2);
  assert.equal(result.houseId, 7);
  assert.equal(result.homeBuildingNo, '11');
  assert.equal(result.accessSystem, 'iccard');
  // 9/11/26 在二期路由内；重复的 11 去重；99 无路由、229 小区楼栋不串入。
  assert.deepEqual(result.options.map((option: any) => option.buildingNo), ['9', '11', '26']);
  assert.deepEqual(result.options.map((option: any) => option.accessSystem), ['mjsystem', 'iccard', 'mjsystem']);
  assert.ok(result.options.every((option: any) => typeof option.doorName === 'string' && option.doorName.length > 0));
});

test('cards/:id/grant-options：一期卡 options 为空、accessSystem=null、本楼栋仍返回', async () => {
  const { service, state } = makeGrantOptionsService();
  state.resolveLegacyCardRoom = async () => ({
    community: { id: 1, name: '枫桦景苑一期' },
    building: { id: 5, communityId: 1, lane: '198', buildingNo: '1' },
    house: { id: 9, buildingId: 5, roomNo: '101' },
    roomKey: '198/1/101',
    legacyStorageRoomKey: '198/01/101',
  });
  const result: any = await service.getLegacyCardGrantOptions(12026, user, scopeAll);
  assert.equal(result.communityId, 1);
  assert.equal(result.homeBuildingNo, '1');
  assert.equal(result.accessSystem, null);
  assert.deepEqual(result.options, []);
});

test('cards/:id/grant-options：卡不在数据范围 403', async () => {
  const { service, state } = makeGrantOptionsService();
  // 用真实 resolveLegacyCardRoom 校验数据范围（二期账号 scope 不含这张卡所在小区）。
  delete state.resolveLegacyCardRoom;
  state.buildingRepo = {
    find: async () => [{ id: 11, communityId: 2, lane: '228', buildingNo: '11' }],
  };
  state.communityRepo = {
    findOne: async () => ({ id: 2, name: '枫桦景苑二期' }),
    find: async () => [],
  };
  state.houseRepo = { find: async () => [{ id: 7, buildingId: 11, roomNo: '101' }] };
  await assert.rejects(
    service.getLegacyCardGrantOptions(12026, user, { scopeAll: false, communityIds: [16] } as never),
    /管理范围/,
  );
});
test('cards/history 行级聚合：一次 find、revoke 扣减、空 wg 返回空数组/null', async () => {
  const { service, state } = makeService();
  const local = {
    ...snapshot,
    history: [
      { ...rawRows[0] },
      { ...rawRows[1], icCardNo: null },
    ],
    permissions: [],
  };
  state.legacySnapshotRepo.findOne = async () => local;
  state.requestLegacyHistory = async () => local;
  state.waitLegacyHistory = async () => local;
  const wg = icToWg(rawRows[0].icCardNo);
  let findCalls = 0;
  state.authorizationRepo.find = async () => {
    findCalls += 1;
    return [
      {
        id: 1, wgCardNo: wg, operation: 'controller_upload', status: 'completed',
        createdAt: new Date('2026-10-01T00:00:00Z'), requestedAt: new Date('2026-10-01T00:00:00Z'),
        completedAt: new Date('2026-10-01T01:00:00Z'),
        targetBuildings: [
          { buildingId: 50, buildingNo: '50', accessSystem: 'iccard' },
          { buildingId: 41, buildingNo: '41', accessSystem: 'iccard' },
        ],
        controllerResults: [],
      },
      {
        id: 2, wgCardNo: wg, operation: 'controller_revoke', status: 'completed',
        createdAt: new Date('2026-10-02T00:00:00Z'), requestedAt: new Date('2026-10-02T00:00:00Z'),
        completedAt: new Date('2026-10-02T01:00:00Z'),
        targetBuildings: [{ buildingId: 41, buildingNo: '41', accessSystem: 'iccard' }],
        controllerResults: [],
      },
    ];
  };
  const result: any = await service.getLegacyCardHistory(2, '228/50/202', undefined, user, scopeAll);
  assert.equal(findCalls, 1, '必须一次批量查询本户所有卡任务');
  const cardRow = result.rows.find((row: any) => row.icCardNo === rawRows[0].icCardNo);
  assert.deepEqual(cardRow.appliedSystems, ['iccard']);
  assert.deepEqual(cardRow.grantedBuildings, ['50']);
  assert.equal(cardRow.latestTaskAt, '2026-10-02T01:00:00.000Z');
  const emptyRow = result.rows.find((row: any) => row.icCardNo === null);
  assert.deepEqual(emptyRow.appliedSystems, []);
  assert.deepEqual(emptyRow.grantedBuildings, []);
  assert.equal(emptyRow.latestTaskAt, null);
});

test('cards/:id 详情 additive：permissionCheckedAt/permissionSource/grantedBuildingDetails 读回优先', async () => {
  const { service, state, snapshot: source } = makeService();
  const wg = icToWg('B9F7D803');
  const checkedAt = new Date('2026-11-10T00:00:00Z');
  source.permissionRefreshedAt = checkedAt;
  source.permissions = [
    { wgCardNo: wg, accessSystem: 'iccard', buildingNo: '50', controller: '50号大门', door: '50号大门', sourceTable: 't_d_Privilege' },
    { wgCardNo: wg, accessSystem: 'iccard', buildingNo: '41', controller: '41号大门', door: '41号大门', sourceTable: 'MJ_MacPower' },
  ];
  state.authorizationRepo.find = async () => [{
    id: 1, wgCardNo: wg, operation: 'controller_upload', status: 'completed',
    createdAt: new Date('2026-10-01T00:00:00Z'), requestedAt: new Date('2026-10-01T00:00:00Z'),
    completedAt: new Date('2026-10-01T02:00:00Z'), targetBuildings: [], controllerResults: [],
  }];
  const result: any = await service.getLegacyCard(12026, user, scopeAll);
  assert.equal(result.permissionCheckedAt, checkedAt.toISOString());
  assert.equal(result.permissionSource, '.88 Access 门禁权限表（MjSystem / iCCard）');
  assert.deepEqual(result.appliedSystems, ['iccard']);
  assert.deepEqual(result.grantedBuildings, ['41', '50']);
  const detail41 = result.grantedBuildingDetails.find((row: any) => row.buildingNo === '41');
  const detail50 = result.grantedBuildingDetails.find((row: any) => row.buildingNo === '50');
  assert.equal(detail41.source, 'permission_readback');
  assert.equal(detail41.checkedAt, checkedAt.toISOString());
  assert.equal(detail41.sourceTable, 'MJ_MacPower');
  assert.equal(detail50.source, 'permission_readback');
});

test('任务回执 additive：acknowledgements 提取 acknowledgement/error，finishedAt=completedAt', async () => {
  const { service } = makeService();
  const completedAt = new Date('2026-10-01T01:02:00Z');
  const response: any = (service as any).historyAuthorizationResponse({
    id: 9, houseId: 1, historyRowId: 0, roomKey: '228/50/202', cardSequence: 1,
    operation: 'controller_upload', icCardNo: 'B9F7D803', wgCardNo: '21663417',
    targetBuildings: [], status: 'completed', attempt: 1, lastError: null,
    requestedAt: new Date('2026-10-01T01:00:00Z'), completedAt, durationSeconds: 120,
    controllerResults: [
      { buildingNo: '41', acknowledgement: '控制器已确认' },
      { buildingId: 50, error: '控制器无响应' },
    ],
  });
  assert.equal(response.finishedAt, completedAt);
  assert.equal(response.completedAt, completedAt);
  assert.deepEqual(response.acknowledgements, ['41: 控制器已确认', '50: 控制器无响应']);
});

test('verify-grant：只读 .88 权限表成功返回授权楼栋/系统，不伪造', async () => {
  const { service, state } = makeService();
  const wg = icToWg('B9F7D803');
  const checkedAt = new Date('2026-11-10T00:00:00Z');
  state.waitAccessPermissions = async (snap: any) => ({
    ...snap,
    permissionStatus: 'ready',
    permissionRefreshedAt: checkedAt,
    permissions: [
      { wgCardNo: wg, accessSystem: 'iccard', buildingNo: '50', controller: '50号大门', door: '50号大门', sourceTable: 't_d_Privilege' },
      { wgCardNo: wg, accessSystem: 'iccard', buildingNo: '41', controller: '41号大门', door: '41号大门', sourceTable: 'MJ_MacPower' },
    ],
  });
  const result: any = await service.verifyLegacyCardGrant(12026, user, scopeAll);
  assert.equal(result.wgCardNo, wg);
  assert.equal(result.accessSystem, 'iccard');
  assert.equal(result.checkedAt, checkedAt.toISOString());
  assert.deepEqual(result.appliedSystems, ['iccard']);
  assert.deepEqual(result.grantedBuildings.map((row: any) => row.buildingNo), ['41', '50']);
  assert.ok(result.grantedBuildings.every((row: any) => row.granted === true));
  assert.match(result.message, /2 条门栋授权/);
});

test('verify-grant：网关离线 503、权限读回失败 503、无门栋授权返回空但不伪造', async () => {
  const offline = makeService();
  offline.state.agentRepo = { find: async () => [] };
  await assert.rejects(
    offline.service.verifyLegacyCardGrant(12026, user, scopeAll),
    (error: unknown) => error instanceof ServiceUnavailableException && /网关离线/.test((error as Error).message),
  );
  const failed = makeService();
  failed.state.waitAccessPermissions = async (snap: any) => ({
    ...snap, permissionStatus: 'error', permissionLastError: '权限表连接失败',
  });
  await assert.rejects(
    failed.service.verifyLegacyCardGrant(12026, user, scopeAll),
    (error: unknown) => error instanceof ServiceUnavailableException && /权限表连接失败/.test((error as Error).message),
  );
  const empty = makeService();
  empty.state.waitAccessPermissions = async (snap: any) => ({
    ...snap, permissionStatus: 'ready', permissionRefreshedAt: new Date(), permissions: [],
  });
  const result: any = await empty.service.verifyLegacyCardGrant(12026, user, scopeAll);
  assert.deepEqual(result.appliedSystems, []);
  assert.deepEqual(result.grantedBuildings, []);
  assert.match(result.message, /未查到/);
});

test('verify-grant：房号不匹配 400、越权 403', async () => {
  const noRoom = makeService();
  noRoom.state.resolveLegacyCardRoom = async () => null;
  await assert.rejects(
    noRoom.service.verifyLegacyCardGrant(12026, user, scopeAll),
    /未能匹配这张卡的房号/,
  );
  const forbidden = makeService();
  forbidden.state.resolveLegacyCardRoom = async () => {
    throw new ForbiddenException('这张卡不在你的管理范围内');
  };
  await assert.rejects(
    forbidden.service.verifyLegacyCardGrant(12026, user, scopeAll),
    (error: unknown) => error instanceof ForbiddenException,
  );
});

test('verify-grant 路由沿用 business view 权限，POST cards/:id/verify-grant', () => {
  const handlers = AccessCardIssuanceController.prototype as unknown as Record<string, object>;
  const handler = handlers.verifyLegacyCardGrant!;
  assert.equal(Reflect.getMetadata(PATH_METADATA, handler), 'cards/:id/verify-grant');
  assert.equal(Reflect.getMetadata(METHOD_METADATA, handler), RequestMethod.POST);
  assert.deepEqual(Reflect.getMetadata(PERMISSION_KEY, handler), { items: [{ pageKey: 'business', action: 'view' }] });
});

test('本人刚查过且不在最近列表的实卡可以查看详情和添加，其他人或注销中不可复用', async () => {
  const {service,state,enqueued}=makeService();
  delete state.findLegacyCardById;
  state.legacySnapshotRepo.find=async()=>[];
  const scan={operator_id:7,stage:'ready',cancelling:false,uid:'7070EE94',changed_at:new Date(),
    card:{personId:'222',personName:'228/50/202/10',phase2:true},
    targets:[{buildingNo:'50',accessSystem:'iccard'}]};
  state.itemRepo={manager:{query:async(sql:string,args:unknown[])=>{
    assert.match(sql,/tenant_id=\$1/);
    if(sql.includes('access_card_issue_events')){
      assert.match(sql,/i\.legacy_person_id IS NULL AND i\.legacy_person_no::text=NULLIF\(\$6,''\)/);
      assert.deepEqual(args,[3,'7070EE94',222,'111','222','']);
      return [{at:'2026-12-28T06:07:33Z',step:'access_grant',status:'succeeded',
        results:[{accessDatabaseWritten:true,status:'controller_uploaded',buildingNo:'50'}]},
        {at:'2026-12-27T06:07:33Z',step:'move',status:'succeeded',old_name:'228/11/801/5',new_name:'228/50/202/10'}];
    }
    assert.deepEqual(args,[3,'111']);
    return [scan];
  }}};
  const detail=await service.getLegacyCard(111,user,scopeAll);
  assert.deepEqual(detail.operationHistory.map(row=>row.operation),['controller_upload','access_database_only','room_change']);
  assert.equal(detail.operationHistory[2].oldName,'228/11/801/5');
  assert.equal(detail.icCardNo,scan.uid);
  assert.deepEqual(detail.grantedBuildings,['50']);
  await service.applyLegacyCardMdb(111,{},user,scopeAll);
  assert.equal(enqueued.length,1);
  scan.operator_id=8;
  await assert.rejects(service.getLegacyCard(111,user,scopeAll),/不存在或已过期/);
  scan.operator_id=7;
  scan.cancelling=true;
  await assert.rejects(service.applyLegacyCardMdb(111,{},user,scopeAll),/不存在或已过期/);
  assert.equal(enqueued.length,1);
});
