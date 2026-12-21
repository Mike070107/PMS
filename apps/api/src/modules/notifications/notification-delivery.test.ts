import assert from 'node:assert/strict';
import test from 'node:test';
import { NotificationsService } from './notifications.service';
import { NotifyChannel, NotifyStatus } from '../../common/enums';

test('待办公室派单的通知仅发给本管理处配置且仍具备权限的人员', async () => {
  const { RepairsService } = await import('../repairs/repairs.service');
  const service: any = Object.create(RepairsService.prototype);
  service.accessService = {
    officeIdOfCommunity: async () => 4,
    userIdsWithPermission: async (_tenant: number, page: string) => page === 'app:dispatch' ? [1, 2, 4] : [2, 3, 4],
    assignmentsOf: async () => new Map([
      [1, [{ officeId: 4, skills: [] }]], [2, [{ officeId: 4, skills: [] }]],
      [3, [{ officeId: 4, skills: [] }]], [4, [{ officeId: null, skills: [] }]],
    ]),
  };
  service.settings = { getDispatchNoticeRecipients: async () => [2, 9] };
  service.userRepo = { find: async (opts: any) => opts.where.id.value.map((id: number) => ({ id })) };
  const selected = await service.dispatchersToNotify(1, 8, null, true);
  assert.deepEqual(selected.map((user: any) => user.id), [2]);
  service.settings.getDispatchNoticeRecipients = async () => [];
  assert.deepEqual(await service.dispatchersToNotify(1, 8, null, true), []);
  service.settings.getDispatchNoticeRecipients = async () => null;
  assert.deepEqual((await service.dispatchersToNotify(1, 8, null, true)).map((user: any) => user.id), [1, 2, 3]);
});

function fixture(remaining: number, sendOk = true) {
  let row: any;
  const service: any = Object.create(NotificationsService.prototype);
  service.logger = { error() {}, warn() {} };
  service.notificationRepo = {
    create: (x: any) => x,
    save: async (x: any) => { row = { id: 1, ...x }; return row; },
    findOne: async () => row,
    update: async (_: any, x: any) => { Object.assign(row, x); },
  };
  service.userRepo = { findOne: async () => ({ id: 2, wxOpenid: 'test' }) };
  service.settings = { getSettingsByTenant: async () => ({ wxSubscribeTemplates: { orderAssigned: 'template' } }) };
  service.trySendServiceAccount = async () => false;
  let sends = 0;
  service.grantRepo = { findOne: async () => ({ remaining }), save: async () => {} };
  service.wechat = {
    getTemplateFields: async () => [],
    sendSubscribeMessageDetailed: async () => { sends++; return { ok: sendOk, errcode: sendOk ? undefined : 43101 }; },
  };
  const send = () => service.notifyUser({ tenantId: 1, receiverId: 2, eventKey: 'order_pool_new', title: '新工单', payload: { workOrderId: 150 }, template: 'orderAssigned', templateFields: {} });
  return { service, send, row: () => row, sends: () => sends };
}

test('额度耗尽保留工单引用、明确失败原因且不调用微信，阅读不篡改发送结果', async () => {
  const f = fixture(0);
  const result = await f.send();
  assert.equal(result.externalSent, false);
  assert.match(result.reason, /额度用完/);
  assert.equal(f.row().payload.workOrderId, 150);
  assert.equal(f.sends(), 0);
  await f.service.markRead(1, { id: 2, tenantId: 1 });
  assert.equal(f.row().status, NotifyStatus.FALLBACK);
  assert.ok(f.row().readAt);
});

test('微信接受与拒绝结果分别记录，不能把站内成功当微信成功', async () => {
  for (const ok of [true, false]) {
    const f = fixture(1, ok);
    const result = await f.send();
    assert.equal(result.externalSent, ok);
    assert.equal(f.sends(), 1);
    assert.equal(f.row().channel, ok ? NotifyChannel.WX_SUBSCRIBE : NotifyChannel.IN_APP);
    if (!ok) assert.match(result.reason, /发送失败/);
  }
});


test('建单自动分流逐人记录真实结果，微信未发送通知本处办公室', async () => {
  const { RepairsService } = await import('../repairs/repairs.service');
  const service: any = Object.create(RepairsService.prototype);
  service.repairRequestRepo = { findOne: async () => ({ repairType: 'menjing', addressText: '228弄51号1302室', content: '新开卡' }) };
  service.findTypeRule = async () => ({ label: '智能化相关' });
  const messages: any[] = [], logs: any[] = [];
  service.notifications = { notifyUser: async (x: any) => {
    messages.push(x);
    return { externalSent: x.receiverId === 2, reason: x.receiverId === 2 ? '微信已发送' : '额度用完，仅站内通知' };
  } };
  service.dispatchersToNotify = async (tenant: number, community: number, except: any) => {
    assert.equal(tenant, 1); assert.equal(community, 2); assert.equal(except, null);
    return [{ id: 8 }];
  };
  service.dataSource = { getRepository: () => ({ create: (x: any) => x, save: async (x: any) => logs.push(x) }) };
  await service.notifyCandidatesOnCreate({ id: 150, requestId: 150, tenantId: 1, communityId: 2, orderNo: 'RX-TEST', status: 'created', createdAt: new Date() }, [{ id: 2, name: '叶双' }, { id: 1668, name: '孔赟' }], 8);
  assert.deepEqual(messages.map(x => x.receiverId), [2, 1668, 8]);
  assert.match(logs[0].note, /叶双：微信已发送.*孔赟：额度用完/);
  assert.equal(messages[2].eventKey, 'order_notification_failed');
  assert.equal(messages[2].payload.workOrderId, 150);
});

test('完整识别入口中卡片权限规则优先于AI的公区误判', async () => {
  const { RepairsService } = await import('../repairs/repairs.service');
  const service: any = Object.create(RepairsService.prototype);
  service.resolveTenantId = () => 1;
  service.listPublicRepairTypes = async () => [];
  service.repairTextAi = { parse: async () => ({ publicArea: true }) };
  service.parseAddressByRule = async () => ({ matched: true, level: 'house', houseId: 1302, roomNo: '1302', buildingId: 120, addressText: '枫桦景苑二期51号1302室' });
  const result = await service.parseRepairAddress({ text: '228弄51号1302新开卡，开通楼道权限' }, { tenantId: 1 });
  assert.equal(result.houseId, 1302);
  assert.equal(result.level, 'house');
  assert.equal(result.publicArea, false);
});

test('经理审核只用专属订阅模板，不发工单催办或通用服务号', async () => {
  const f = fixture(2);
  let approval = '';
  let mp = 0;
  f.service.trySendServiceAccount = async () => { mp++; return true; };
  f.service.settings.getSettingsByTenant = async () => ({
    wxSubscribeTemplates: { orderUrge: 'urge', orderAssigned: 'new', familyCarPending: approval },
  });
  const send = () => f.service.notifyUser({ tenantId: 1, receiverId: 2, eventKey: 'family_car_pending_manager',
    title: '待经理审核', template: 'familyCarPending', templateFields: {}, page: '/pages/approvals/approvals?section=family' });
  await send();
  assert.equal(f.sends(), 0);
  approval = 'urge';
  await send();
  assert.equal(f.sends(), 0);
  approval = 'review';
  await send();
  assert.equal(f.sends(), 1);
  assert.equal(mp, 0);
});

test('微信模板标题校验覆盖远端和缓存，防止催办卡片误用于审批', async () => {
  const { WechatService } = await import('../auth/wechat.service');
  const wx: any = Object.create(WechatService.prototype);
  wx.templateCache = new Map();
  wx.accessToken = async () => 'fixture';
  wx.get = async () => ({ data: [
    { priTmplId: 'wrong', title: '工单催办通知', content: '单号：{{character_string1.DATA}}' },
    { priTmplId: 'right', title: '流程审批通知', content: '审核状态：{{phrase1.DATA}}' },
  ] });
  await assert.rejects(wx.getTemplateFields('wrong','staff','流程审批通知'), /标题不匹配/);
  await assert.rejects(wx.getTemplateFields('wrong','staff','流程审批通知'), /标题不匹配/);
  assert.ok((await wx.getTemplateFields('wrong','staff')).length);
  assert.ok((await wx.getTemplateFields('right','staff','流程审批通知')).length);
});

test('亲情车审核配置拒绝复用催办模板，单独更新后保留原工单配置', async () => {
  const { SettingsService } = await import('../settings/settings.service');
  const service: any = Object.create(SettingsService.prototype);
  service.requireTenant = () => 1;
  const saved: any = { orderUrge: 'urge', orderAssigned: 'new' };
  service.getSettingsByTenant = async () => ({ wxSubscribeTemplates: saved });
  service.getSettings = async () => ({ wxSubscribeTemplates: saved });
  service.upsert = async (_id: number, _key: string, value: object) => Object.assign(saved, value);
  const save = (id: string) => service.updateSettings({ wxSubscribeTemplates: { familyCarPending: id } }, { id: 3 });
  await assert.rejects(save('urge'), /独立/);
  await save('approval');
  assert.equal(saved.orderUrge, 'urge');
  assert.equal(saved.familyCarPending, 'approval');
});

test('流程审批通知按微信五个关键词填值，备注保留车牌、地址和房号', async () => {
  const {parseTemplateContent} = await import('../auth/wechat.service');
  const {buildTemplateData} = await import('./notifications.service');
  const {FamilyCarService} = await import('../access-card-issuance/family-car.service');
  const family: any = Object.create(FamilyCarService.prototype);
  const car = {plate:'沪A12345',lane:'228',buildingNo:'6',roomNo:'201',ownerName:'王业主',officeReviewedAt:new Date('2026-12-21T07:00:00Z')};
  const keys = parseTemplateContent(['申请人:{{name1.DATA}}','申请时间:{{time2.DATA}}','审批类型:{{thing3.DATA}}','处理状态:{{phrase4.DATA}}','备注:{{thing5.DATA}}'].join('\n'));
  const result = buildTemplateData(family.templateFields(car),keys);
  assert.deepEqual(result.mapping.map(row=>row.value),['王业主','2026年12月21日 15:00','亲情车登记','待经理审核','沪A12345 · 228弄6号201室']);
  const renewed = family.templateFields({...car,previousId:8,plate:'沪AD12345',buildingNo:'128',roomNo:'2001'});
  assert.equal(renewed.type,'亲情车续登');
  assert.match(renewed.content,/沪AD12345.*2001/);
  assert.ok(Array.from(renewed.content).length <= 20);
});

test('流程审批模板仅用于对应员工端，租户可显式清空', async () => {
  const {SettingsService} = await import('../settings/settings.service');
  const service: any = Object.create(SettingsService.prototype);
  const initial = process.env.WX_STAFF_APPID;
  const rows: any[] = [];
  service.configRepo = {find:async()=>rows};
  const read = async () => (await service.getSettingsByTenant(1)).wxSubscribeTemplates.familyCarPending;
  try {
    process.env.WX_STAFF_APPID = 'fixture';
    assert.equal(await read(), '');
    process.env.WX_STAFF_APPID = 'wx002fde4bfaa4c7d9';
    assert.equal(await read(), '3STZpuETuKKFrvk2tjOyiIINS7FZtUviIjOsP8cmLOs');
    rows.push({key:'wx_subscribe_templates', value:{familyCarPending:''}});
    assert.equal(await read(), '');
  } finally {
    if (initial === undefined) delete process.env.WX_STAFF_APPID;
    else process.env.WX_STAFF_APPID = initial;
  }
});

test('业主验收缺少模板和授权分别提示，不引导业主进入员工端', async () => {
  for (const orderReview of ['', 'owner-review']) {
    const f = fixture(0);
    f.service.settings.getSettingsByTenant = async () => ({ wxSubscribeTemplates: { orderReview } });
    const result = await f.service.notifyUser({ tenantId: 1, receiverId: 2, eventKey: 'order_review',
      title: '完工待验收', template: 'orderReview', templateFields: {} });
    assert.equal(result.externalSent, false);
    assert.match(result.reason, orderReview ? /业主小程序.*报修/ : /业主.*验收.*模板/);
    assert.doesNotMatch(result.reason, /员工|新工单/);
    assert.equal(f.sends(), 0);
  }
});
