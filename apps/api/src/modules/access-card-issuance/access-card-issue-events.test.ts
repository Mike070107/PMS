import {AccessCardLocalPool1797960000000} from '../../migrations/1797960000000-AccessCardLocalPool';
import 'reflect-metadata';
import {LegacyCardIndex1797950000000} from '../../migrations/1797950000000-LegacyCardIndex';
import {AccessCardLegacyCardCheck} from '../../entities';
import {claimIndexPage,acceptIndexPage,indexedCard} from './legacy-card-index';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { DataSource, QueryResult } from 'typeorm';
import { Broadcaster } from 'typeorm/subscriber/Broadcaster';
import { BusinessService } from '../business/business.service';
import { entities, BusinessTransaction, AccessCardIssueBatch, AccessCardIssueEvent, AccessCardIssueItem } from '../../entities';
import { AccessCardIssuance1789261200000 } from '../../migrations/1789261200000-AccessCardIssuance';
import { AccessCardIssueEvents1797400000000 } from '../../migrations/1797400000000-AccessCardIssueEvents';
import { AccessCardIssuanceService } from './access-card-issuance.service';

import { AccessCardLegacyDuplicateCheck1789347600000 } from '../../migrations/1789347600000-AccessCardLegacyDuplicateCheck';
import { AccessCardIcNoReservation1792018800000 } from '../../migrations/1792018800000-AccessCardIcNoReservation';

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

  const scheduled = (await service.pendingIssues(user)).rows.find((row:any) => row.itemId === item.id).nextRetryAt;
  assert.ok(scheduled.getTime() >= item.updatedAt.getTime() + 3_600_000);
  assert.equal(await service.requeueOfflineAccessCards(new Date(scheduled.getTime() - 1)), 0);
  assert.equal(await service.requeueOfflineAccessCards(scheduled), 1);
  const queued = (await service.pendingIssues(user)).rows.find((row:any) => row.itemId === item.id);
  assert.equal(queued.nextRetryAt, null, '已重新排队，等待网关回执');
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
  await service.retryAccessUpload(batch.id,item.id,user);
  assert.equal((await ds.getRepository(AccessCardIssueEvent).find({where:{itemId:item.id}})).length,1,'已自动排队的项不会重复手动提交');
  service.authenticateAgent=async()=>({kind:'access_gateway',agentKey:'gateway',tenantId:1,name:'隔离测试网关'});
  const items = ds.getRepository(AccessCardIssueItem);
  await items.update(item.id,{leaseAgentKey:'gateway',legacyHouseSequence:10});
  await service.reportAgentTask('gateway','fixture',{itemId:item.id,result:'retry',controllerResults:item.controllerResults});
  const second=(await service.pendingIssues(user)).rows.find((r:any)=>r.itemId===item.id);
  assert.ok(second.nextRetryAt.getTime()>=second.updatedAt.getTime()+3_600_000);
  assert.equal(await service.requeueOfflineAccessCards(new Date(second.nextRetryAt.getTime()-1)),0);
  assert.equal(await service.requeueOfflineAccessCards(second.nextRetryAt),1);
  await items.update(item.id,{leaseAgentKey:'gateway'});
  await service.reportAgentTask('gateway','fixture',{itemId:item.id,result:'success',
    controllerResults:[{buildingId:26,buildingNo:'26',status:'controller_uploaded',accessDatabaseWritten:true}]});
  assert.ok(!(await service.pendingIssues(user)).rows.some((r:any)=>r.itemId===item.id));
  assert.equal((await service.getBatch(batch.id,user)).deliverable,true);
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

test('only the selected tenant workstation with a current reader can receive a new card', async () => {
  const service = Object.create(AccessCardIssuanceService.prototype);
  const agent = {tenantId:1, agentKey:'issuer-a', kind:'issuer', enabled:true, status:'online', lastSeenAt:new Date(), capabilities:{cardWrite:true}};
  service.agentRepo = {findOneBy: async (where:object) => Object.entries(where).every(([k,v])=>agent[k as keyof typeof agent]===v) ? agent : null};
  await service.requireCardWorkstation(1, 'issuer-a');
  for (const key of [undefined, 'issuer-b']) await assert.rejects(async()=>service.requireCardWorkstation(1,key));
  await assert.rejects(async()=>service.requireCardWorkstation(2,'issuer-a'));
  agent.capabilities.cardWrite=false;
  Object.assign(agent.capabilities, {pcscReader:true});
  await assert.rejects(async()=>service.requireCardWorkstation(1,'issuer-a'), /已连接.*发卡模板/);
});

test('two readers receive only their own cards; older unbound work is untouched', async () => {
  const {ds,pg,service} = await fixture();
  try {
    const qr:any = {query:(sql:string)=>pg.query(sql)};
    await new AccessCardLegacyDuplicateCheck1789347600000().up(qr);
    await new AccessCardIcNoReservation1792018800000().up(qr);
    const create = async (station:string|null) => {
      const {batch,item} = await seed(ds,{cardStatus:'waiting_for_card',cardCompletedAt:null});
      await ds.getRepository(AccessCardIssueBatch).update(batch.id,{workstationId:station,status:'waiting_for_card',targetBuildingIds:[]});
      return item.id;
    };
    const old = await create(null);
    const a = await create('issuer-a');
    const b = await create('issuer-b');
    service.config = {get:()=> 'test-profile'};
    service.authenticateAgent = async (key:string)=>({tenantId:1,agentKey:key,kind:'issuer',capabilities:{cardWrite:true}});
    assert.equal((await service.claimAgentTask('issuer-b','isolated')).task.itemId,b);
    assert.equal((await service.claimAgentTask('issuer-b','isolated')).task,null);
    assert.equal((await service.claimAgentTask('issuer-a','isolated')).task.itemId,a);
    assert.equal((await ds.getRepository(AccessCardIssueItem).findOneByOrFail({id:old})).attempts,0);
  } finally {await pg.close();}
});

test('issuer pairing code is consumed once and never claims work; the same PC can recover a lost response',async()=>{
  const {hashAgentToken,issueAgentSecret} = await import('./agent-auth');
  const bootstrap='pair1_'+issueAgentSecret().token;
  const device=issueAgentSecret().token;
  const other=issueAgentSecret().token;
  const station={version:'awaiting_pair',tokenHash:hashAgentToken(bootstrap)};
  const repo={findOne:async()=>station,save:async()=>station};
  const service:any=Object.create(AccessCardIssuanceService.prototype);
  service.agentRepo={...repo,manager:{transaction:(fn:Function)=>fn({getRepository:()=>repo})}};
  await assert.rejects(service.authenticateAgent('issuer-a',bootstrap));
  await assert.rejects(service.pairIssuer('issuer-a',bootstrap+'x',device));
  await service.pairIssuer('issuer-a',bootstrap,device);
  await service.pairIssuer('issuer-a',bootstrap,device);
  await assert.rejects(service.pairIssuer('issuer-a',bootstrap,other));
  await assert.rejects(service.authenticateAgent('issuer-a',bootstrap));
  assert.equal(await service.authenticateAgent('issuer-a',device),station);
});

test('cashier commit links one receipt to exactly the selected reader; rejected audit rolls both back',async()=>{
  const {pg,ds,service:issuance}=await fixture();
  try {
    const base='id serial primary key, tenant_id int, created_by int, updated_by int, created_at timestamptz default now(),updated_at timestamptz default now()';
    await pg.exec(`create table business_transactions(${base}, txn_no text unique, service_type text, status text, rule_id int, community_id int,
      house_id int, owner_id int, target_type text, target_id int, quantity int,start_date date,end_date date,amount_cents int,payment_method text,
      external_sync_status text,invoice_status text,remark text,snapshot jsonb);
      create table business_logs(${base},transaction_id int,action text,detail jsonb);`);
    issuance.resolveHouse=async()=>({house:{id:1},building:{id:1},community:{id:1},roomKey:'6/301',legacyStorageRoomKey:'6/301',phase:'phase2',accessSystem:'mjsystem'});
    issuance.agentRepo={findOneBy:async(q:any)=>q.agentKey==='issuer-a'?{enabled:true,status:'online',lastSeenAt:new Date(),capabilities:{cardWrite:true}}:null};
    const rules={id:4,unitPriceCents:2000,name:'门禁卡',billingUnit:'card'};
    const business:any=Object.assign(Object.create(BusinessService.prototype),{
      txnRepo:ds.getRepository(BusinessTransaction),issuance,findRule:async()=>rules,
      estimate:async()=>({amountCents:2000,quantity:1}),houseRepo:{findOne:async()=>({id:1,buildingId:1})},
      buildingRepo:{findOne:async()=>({id:1,communityId:1})},execution:{initialFor:()=>({status:'manual'})},
    });
    const dto={serviceType:'access_card',houseId:1,ruleId:4,quantity:1,workstationId:'issuer-a',cardPaymentKey:'00000000-0000-4000-8000-000000000001',expectedAmountCents:2000};
    const unbound={...dto,workstationId:undefined};
    await assert.rejects(business.complete(unbound,user),/发卡电脑/);
    await assert.rejects(business.complete({...dto,workstationId:'issuer-b'},user),/未就绪/);
    await pg.exec("alter table business_logs add constraint reject_audit check(action <> 'card_payment_pending')");
    await assert.rejects(business.complete(dto,user),/reject_audit/);
    assert.equal(await ds.getRepository(AccessCardIssueBatch).count(),0);
    assert.equal(await ds.getRepository(BusinessTransaction).count(),0);
    await pg.exec('alter table business_logs drop constraint reject_audit');
    const [first,replay]=await Promise.all([business.complete(dto,user),business.complete(dto,user)]);
    assert.equal(first.status,'pending_card');assert.equal(first.id,replay.id);
    const batch=await ds.getRepository(AccessCardIssueBatch).findOneByOrFail({id:first.snapshot.cardIssue.batchId});
    assert.equal(batch.workstationId,'issuer-a');assert.equal(first.amountCents,2000);
    const payment=()=>ds.getRepository(BusinessTransaction).findOneByOrFail({id:first.id});
    await ds.getRepository(AccessCardIssueItem).update({batchId:batch.id},{cardStatus:'card_completed',legacySyncStatus:'synced',accessStatus:'needs_operator'});
    await issuance.refreshBatchStatus(batch,1);
    assert.equal((await payment()).status,'pending_card');
    await ds.getRepository(AccessCardIssueItem).update({batchId:batch.id},{accessStatus:'controller_uploaded'});
    await issuance.refreshBatchStatus(batch,1);await issuance.refreshBatchStatus(batch,1);
    assert.equal((await payment()).status,'paid');
    assert.equal((await pg.query("SELECT id FROM business_logs WHERE action='payment_confirmed'")).rows.length,1);
    assert.equal(await ds.getRepository(AccessCardIssueBatch).count(),1);
    await assert.rejects(business.complete({...dto,workstationId:'issuer-b'},user),/资料已变化/);
  } finally {await pg.close()}
});

test('原批次捷顺冲突仅恢复归档，重复继续保留写卡和门禁回执',async()=>{
  const item:any={id:3,batchId:1,cardStatus:'card_completed',icCardNo:'EXAMPLE',accessStatus:'uploaded',legacySyncStatus:'conflict'};
  let saves=0,events=0;
  const repo={findOne:async()=>item,save:async()=>{saves++;}};
  const manager={getRepository:()=>repo};
  const service:any=Object.assign(Object.create(AccessCardIssuanceService.prototype),{
    itemRepo:{manager:{transaction:(fn:any)=>fn(manager)}},getBatch:async()=>({id:1}),
    recordIssueEvent:async()=>{events++;}});
  for(let i=0;i<2;i++)await service.retryLegacyArchive(1,3,user,{});
  assert.equal(item.legacySyncStatus,'waiting_retry');assert.equal(item.cardStatus,'card_completed');
  assert.equal(item.accessStatus,'uploaded');assert.equal(saves,1);assert.equal(events,1);
});

test('验卡拒绝只反馈一次，原单按失败轮次换卡，写卡成功后禁止重写',async()=>{
  const {ds,pg,service}=await fixture();
  try {
    const qr:any={query:(sql:string)=>pg.query(sql)};
    await new AccessCardLegacyDuplicateCheck1789347600000().up(qr);
    await new AccessCardIcNoReservation1792018800000().up(qr);
    const {batch,item}=await seed(ds,{cardStatus:'waiting_for_card',icCardNo:null,wgCardNo:null,cardCompletedAt:null,
      accessStatus:'not_required',legacySyncStatus:'pending',controllerResults:[],lastErrorMessage:null});
    await ds.getRepository(AccessCardIssueBatch).update(batch.id,{workstationId:'issuer-a',projectPhase:'phase1',targetBuildingIds:[]});
    service.config={get:()=> 'test-profile'};
    service.authenticateAgent=async(key:string)=>({tenantId:1,agentKey:key,kind:'issuer',capabilities:{cardWrite:true}});
    const claim=async()=> (await service.claimAgentTask('issuer-a','isolated')).task;
    const reason='非枫桦景苑卡或卡片损坏，已停止写入';
    const rejectCard=()=>service.reportAgentTask('issuer-a','isolated',{itemId:item.id,result:'retry',errorMessage:reason});
    assert.equal((await claim()).itemId,item.id);
    await rejectCard();
    assert.equal(await claim(),null,'助手不可重复领取被拒绝的卡');
    const paused=await service.getBatch(batch.id,user);
    assert.equal(paused.items[0].observedIcCardNo,null);
    assert.equal(paused.items[0].replacementAttempt,1);
    assert.equal(paused.events.at(-1).status,'failed');
    await assert.rejects(service.retryCardWrite(batch.id,item.id,1,user,{scopeAll:false,communityIds:[99]}),/无权/);
    const retry=()=>service.retryCardWrite(batch.id,item.id,1,user,{scopeAll:true});
    await Promise.all([retry(),retry()]);
    assert.equal((await service.issueEvents(batch.id,1)).filter((e:any)=>e.step==='card_retry').length,1);
    assert.equal((await claim()).itemId,item.id);
    await rejectCard();
    await retry();
    assert.equal(await claim(),null,'上一轮按钮不能重试新一轮失败');
    await service.retryCardWrite(batch.id,item.id,2,user,{scopeAll:true});
    assert.equal((await claim()).itemId,item.id);
    await service.reportAgentTask('issuer-a','isolated',{itemId:item.id,result:'success',icCardNo:'ABCD1234',
      cardTimingMs:{'查重及分号':340,'验卡':4120,'写入及逐块校验':1110,'整卡回读':3620,'合计':9300,'上报':-5,unknown:123}});
    const receipt=(await service.issueEvents(batch.id,1)).at(-1);
    assert.deepEqual(receipt.detail.cardTimingMs,{'查重及分号':340,'验卡':4120,'写入及逐块校验':1110,'整卡回读':3620,'合计':9300});
    assert.match(receipt.message,/查重及分号 0.34 秒.*验卡 4.12 秒.*写入及逐块校验 1.11 秒.*整卡回读 3.62 秒.*合计 9.30 秒/);
    const written=await service.retryCardWrite(batch.id,item.id,3,user,{scopeAll:true});
    assert.equal(written.items[0].icCardNo,'ABCD1234');
    assert.equal(written.items[0].replacementAttempt,null);
    assert.equal(written.deliverable,false);
    assert.equal(await claim(),null);
    const repo=ds.getRepository(AccessCardIssueItem);
    await repo.update(item.id,{cardStatus:'waiting_for_card',cardCompletedAt:null,icCardNo:null,lastErrorMessage:reason,lastErrorRef:'OLD'});
    assert.equal(await claim(),null,'旧版本遗留同类失败也等待换卡');
    assert.equal((await service.getBatch(batch.id,user)).items[0].replacementAttempt,3);
    await repo.update(item.id,{lastErrorRef:'OLD',lastErrorMessage:'写卡后状态或 ICNO 回读不一致'});
    assert.equal(await claim(),null,'写后回读不一致不能自动再次写卡');
    assert.equal((await service.getBatch(batch.id,user)).items[0].replacementAttempt,null);
    await repo.update(item.id,{lastErrorRef:'STD_CARD',lastErrorMessage:'写卡后状态或 ICNO 回读不一致'});
    assert.equal((await service.getBatch(batch.id,user)).items[0].replacementAttempt,null);
  } finally {await pg.close();}
});

test('查重通过即更新进度，大铁门授权回读失败必须暂停且不能被旧版二次验卡覆盖',async()=>{
  const {ds,pg,service}=await fixture();
  try {
    const qr:any={query:(sql:string)=>pg.query(sql)};
    await new AccessCardLegacyDuplicateCheck1789347600000().up(qr);
    await new AccessCardIcNoReservation1792018800000().up(qr);
    const {batch,item}=await seed(ds,{cardStatus:'waiting_for_card',icCardNo:null,wgCardNo:null,cardCompletedAt:null,
      accessStatus:'pending',legacySyncStatus:'pending',controllerResults:[],lastErrorMessage:null});
    await ds.getRepository(AccessCardIssueBatch).update(batch.id,{workstationId:'issuer-a',targetBuildingIds:[]});
    service.authenticateAgent=async(key:string)=>({tenantId:1,agentKey:key,kind:'issuer',capabilities:{cardWrite:true}});
    service.config={get:()=> 'test-profile'};
    const claim=async()=> (await service.claimAgentTask('issuer-a','isolated')).task;
    const view=async()=> (await service.getBatch(batch.id,user)).items[0];
    const report=(errorMessage:string)=>service.reportAgentTask('issuer-a','isolated',{itemId:item.id,result:'retry',errorMessage});
    const failure='大铁门授权回读校验失败';
    await claim();
    await report('正在查询捷顺系统是否已登记这张卡');
    await pg.query("INSERT INTO access_card_legacy_card_checks(tenant_id,item_id,ic_card_no,status,allocated_ic_no,requested_at,checked_at) VALUES(1,$1,'ABCD0123','clear',123,now(),now())",[item.id]);
    const afterCheck=await view();
    assert.equal((await claim()).itemId,item.id);
    await report(failure);
    assert.equal(await claim(),null,'写后失败禁止自动领回原单');
    assert.equal(afterCheck.preflightStatus,'clear');
    assert.equal(afterCheck.observedIcCardNo,'ABCD0123');
    assert.equal((await view()).observedIcCardNo,'ABCD0123');
    assert.equal((await service.issueEvents(batch.id,1)).at(-1).detail.observedIcCardNo,'ABCD0123');
    assert.equal((await view()).requiresCardCheck,true);
    assert.equal((await view()).replacementAttempt,null);
    assert.equal((await service.issueEvents(batch.id,1)).at(-1).status,'failed');
    // 还原旧版先报回读失败、被自动再次验卡、后来又点过重试的原单。
    await pg.query("UPDATE access_card_issue_events SET status='waiting' WHERE item_id=$1 AND message=$2",[item.id,failure]);
    await ds.getRepository(AccessCardIssueItem).update(item.id,{lastErrorRef:'CARD_REPLACE',lastErrorMessage:'非枫桦景苑卡或卡片损坏，已停止写入'});
    await ds.getRepository(AccessCardIssueBatch).update(batch.id,{status:'waiting_for_card'});
    assert.equal((await view()).lastErrorMessage,failure);
    assert.equal((await view()).replacementAttempt,null);
    assert.equal((await view()).requiresCardCheck,true);
    const count=(await service.issueEvents(batch.id,1)).length;
    await service.retryCardWrite(batch.id,item.id,2,user,{scopeAll:true});
    assert.equal((await service.issueEvents(batch.id,1)).length,count);
    assert.equal(await claim(),null);
    service.legacyCardCheckRepo=ds.getRepository(AccessCardLegacyCardCheck);
    const resume=(attempt:number)=>service.reviewOriginal(batch.id,item.id,attempt,user,{scopeAll:true});
    const inspect=async()=> (await service.claimAgentTask('issuer-a','isolated',true)).task;
    await assert.rejects(service.reviewOriginal(batch.id,item.id,2,user,{scopeAll:false,communityIds:[99]}),/无权/);
    await resume(2);await resume(2);
    assert.equal(await claim(),null,'旧助手没有复核能力');
    assert.equal((await view()).reviewPending,true);
    const wrong=await inspect();assert.equal(wrong.action,'review_card');
    assert.equal(wrong.icCardNo,'ABCD0123');assert.equal(wrong.legacyIcNo,123);
    assert.equal(await inspect(),null);
    const answer=(attempt:number,uid:string)=>service.reportAgentTask('issuer-a','isolated',{itemId:item.id,
      result:'success',icCardNo:uid,reviewedIcNo:123,reviewAttempt:attempt});
    await answer(wrong.attempt,'11111111');
    assert.equal((await view()).icCardNo,null);
    await assert.rejects(resume(2),/本轮/);
    await resume(wrong.attempt);
    const right=await inspect();
    await assert.rejects(answer(wrong.attempt,'ABCD0123'),/失效/);
    await answer(right.attempt,'ABCD0123');
    const done=await view();
    assert.equal(done.cardStatus,'card_completed');assert.equal(done.icCardNo,'ABCD0123');
    assert.equal(done.legacySyncStatus,'pending');assert.equal(done.accessStatus,'pending');
    assert.equal(await claim(),null);assert.equal(await inspect(),null);
    assert.equal((await service.issueEvents(batch.id,1)).filter((e:any)=>e.step==='card_write'&&e.status==='succeeded').length,1);
  } finally {await pg.close();}
});

test('捷顺卡号索引首轮完整后启用，保留姓名序号，增量更新，租户隔离，过期回源',async()=>{
 const {pg,ds,service}=await fixture();
 try{
   const db=ds.manager;
   const qr:any={query:(sql:string)=>pg.query(sql)};
   await new LegacyCardIndex1797950000000().up(qr);
   await new LegacyCardIndex1797950000000().up(qr);
   const page=(await claimIndexPage(db,1)).task;
   assert.equal(page.fullScan,true);assert.equal((await claimIndexPage(db,1)).task,null);
   const rows=Array.from({length:200},(_,i)=>({sourceId:String(i+1),uid:i?'ABCD'+String(i).padStart(4,'0'):'7070ee94',personNo:'10302',personName:'228/26/1103/10',icNo:'123',status:'1',issuedAt:'2024-04-10T13:21:00'}));
   await assert.rejects(acceptIndexPage(db,2,{leaseId:page.leaseId,rows}),/租约/);
   await acceptIndexPage(db,1,{leaseId:page.leaseId,rows});
   assert.deepEqual(await indexedCard(db,1,'7070EE94'),[]);
   const end=(await claimIndexPage(db,1)).task;assert.equal(end.afterId,'200');
   await acceptIndexPage(db,1,{leaseId:end.leaseId,rows:[]});
   assert.equal((await indexedCard(db,1,'7070EE94'))[0].personName,'228/26/1103/10');
   assert.deepEqual(await indexedCard(db,2,'7070EE94'),[]);
   const {item}=await seed(ds,{cardStatus:'waiting_for_card',icCardNo:null,wgCardNo:null,cardCompletedAt:null,leaseAgentKey:'a'});
   service.authenticateAgent=async()=>({tenantId:1,agentKey:'a',kind:'issuer'});
   const duplicate=await service.cardPreflight('a','isolated',{itemId:item.id,icCardNo:'7070EE94'});
   assert.equal(duplicate.status,'duplicate');assert.ok(duplicate.message.includes('228/26/1103/10'));
   await pg.exec('UPDATE access_card_index_sync SET next_at=now()');
   const delta=(await claimIndexPage(db,1)).task;assert.equal(delta.fullScan,false);
   await acceptIndexPage(db,1,{leaseId:delta.leaseId,rows:[{...rows[0],personName:'已注销228/26/1103/10'}]});
   assert.match((await indexedCard(db,1,'7070EE94'))[0].personName,/已注销/);
   await pg.exec("UPDATE access_card_index_sync SET last_completed_at=now()-interval '10 minutes'");
   assert.deepEqual(await indexedCard(db,1,'7070EE94'),[]);
 }finally{await pg.close()}
});

test('空白卡、捷顺查无登记的授权卡和写后中断原卡分别提示，不误报重复写卡',async()=>{
 const {pg,ds,service}=await fixture();
 try{
   const qr:any={query:(sql:string)=>pg.query(sql)};
   await new LegacyCardIndex1797950000000().up(qr);
   await new AccessCardLegacyDuplicateCheck1789347600000().up(qr);
   await new AccessCardIcNoReservation1792018800000().up(qr);
   service.legacyCardCheckRepo=ds.getRepository(AccessCardLegacyCardCheck);
   service.authenticateAgent=async()=>({tenantId:1,agentKey:'a',kind:'issuer'});
   const create=()=>seed(ds,{cardStatus:'waiting_for_card',legacySyncStatus:'pending',icCardNo:null,wgCardNo:null,cardCompletedAt:null,leaseAgentKey:'a'});
   const report=(itemId:number,errorMessage:string)=>service.reportAgentTask('a','isolated',{itemId,result:'retry',errorMessage});
   const one=await create();
   await report(one.item.id,'这是未加密空白卡，请先使用独立的“门禁卡加密初始化助手”批量初始化');
   assert.equal((await service.getBatch(one.batch.id,user)).items[0].lastErrorMessage,'非本小区卡');
   const two=await create();
   await pg.query("INSERT INTO access_card_legacy_card_checks(tenant_id,item_id,ic_card_no,status,allocated_ic_no,requested_at,checked_at) VALUES(1,$1,'ABCD1234','clear',321,now(),now())",[two.item.id]);
   await report(two.item.id,'此卡已授权，请核对原发卡记录');
   const risk=(await service.getBatch(two.batch.id,user)).items[0];
   assert.equal(risk.observedIcCardNo,'ABCD1234');
   // 旧助手只有本轮完成的查重和验卡计时，读取时补展示，不能拿下一张卡的查重去填。
   await pg.query(`UPDATE access_card_issue_events SET detail=(detail-'observedIcCardNo')||'{"cardTimingMs":{"验卡":4000}}'::jsonb
     WHERE item_id=$1 AND step='card_write'`,[two.item.id]);
   assert.equal((await service.getBatch(two.batch.id,user)).items[0].observedIcCardNo,'ABCD1234');
   await pg.query("UPDATE access_card_legacy_card_checks SET checked_at=now()+interval '1 minute',ic_card_no='12340000' WHERE item_id=$1",[two.item.id]);
   assert.equal((await service.getBatch(two.batch.id,user)).items[0].observedIcCardNo,null);
   await pg.query("UPDATE access_card_legacy_card_checks SET checked_at=requested_at,ic_card_no='ABCD1234' WHERE item_id=$1",[two.item.id]);
   assert.equal(risk.lastErrorRef,'CARD_RISK');assert.match(risk.lastErrorMessage,/疑似非法复制卡/);
   await pg.query("INSERT INTO access_card_issue_events(tenant_id,batch_id,item_id,step,status,message) VALUES(1,$1,$2,'card_write','failed','大铁门授权回读校验失败')",[two.batch.id,two.item.id]);
   const three=await create();
   service.config={get:()=> 'test-profile'};
   service.authenticateAgent=async()=>({tenantId:1,agentKey:'a',kind:'issuer',version:'2.6.26',capabilities:{cardWrite:true}});
   await ds.getRepository(AccessCardIssueBatch).update(three.batch.id,{workstationId:'a',addressSnapshot:'228/27/801',legacyRoomKey:'228/27/801',targetBuildingIds:[27],buildingId:27});
   await ds.getRepository(AccessCardIssueItem).update(three.item.id,{accessStatus:'pending',controllerResults:[],attempts:1,leaseExpiresAt:new Date(Date.now()+60000)});
   await ds.getRepository(AccessCardIssueItem).update(two.item.id,{accessStatus:'pending',controllerResults:[]});
   service.buildingRepo={find:async()=>[{id:27,buildingNo:'27'}]};
   const response=await service.cardPreflight('a','isolated',{itemId:three.item.id,icCardNo:'ABCD1234'});
   assert.equal(response.status,'duplicate');assert.doesNotMatch(response.message,/原任务|请回|#/);
   const view=async()=>(await service.getBatch(three.batch.id,user)).items[0];
   assert.equal((await view()).reviewPending,true);
   assert.equal((await view()).reviewUid,'ABCD1234');
   assert.equal((await service.getBatch(two.batch.id,user)).status,'cancelled');
   assert.equal((await service.claimAgentTask('a','isolated')).task,null);
   const review=(await service.claimAgentTask('a','isolated',true)).task;
   assert.equal(review.action,'review_card');assert.equal(review.address,'228/27/801');assert.deepEqual(review.targetBuildingIds,[27]);assert.equal(review.legacyIcNo,321);
   await service.reportAgentTask('a','isolated',{itemId:three.item.id,result:'failed',reviewAttempt:review.attempt});
   assert.equal((await view()).replacementAttempt,null);
   await service.reviewOriginal(three.batch.id,three.item.id,review.attempt,user,{scopeAll:true});
   const retry=(await service.claimAgentTask('a','isolated',true)).task;
   await service.reportAgentTask('a','isolated',{itemId:three.item.id,result:'success',icCardNo:'ABCD1234',reviewedIcNo:321,reviewAttempt:retry.attempt});
   assert.equal((await view()).cardStatus,'card_completed');
   assert.equal((await view()).legacySyncStatus,'pending');
   service.authenticateAgent=async()=>({tenantId:1,agentKey:'legacy',kind:'legacy_sync'});
   const registration=(await service.claimAgentTask('legacy','isolated')).task;
   assert.equal(registration.action,'sync_legacy');assert.equal(registration.roomKey,'228/27/801');
   assert.equal(registration.icCardNo,'ABCD1234');assert.equal(registration.legacyIcNo,321);
   assert.deepEqual(registration.targetBuildingIds,[27]);
   assert.equal((await ds.getRepository(AccessCardLegacyCardCheck).findBy({icCardNo:'ABCD1234'})).length,1);
   assert.doesNotMatch(response.message,/复制卡/);
 }finally{await pg.close()}
});

test('已发卡提示支持在同一单换卡，重复扫码仍拦截，写后冲突禁止重写',async()=>{
 const {pg,ds,service}=await fixture();
 try{
  const qr:any={query:(sql:string)=>pg.query(sql)};
  for(const migration of [new LegacyCardIndex1797950000000(),new AccessCardLegacyDuplicateCheck1789347600000(),new AccessCardIcNoReservation1792018800000()])await migration.up(qr);
  service.legacyCardCheckRepo=ds.getRepository(AccessCardLegacyCardCheck);
  service.authenticateAgent=async()=>({tenantId:1,agentKey:'a',kind:'issuer',capabilities:{cardWrite:true}});
  service.config={get:()=> 'test-profile'};
  const {batch,item}=await seed(ds,{cardStatus:'duplicate_card',legacySyncStatus:'pending',accessStatus:'pending',controllerResults:[],
    icCardNo:null,wgCardNo:null,cardCompletedAt:null,attempts:1,lastErrorRef:'DEADBEEF',
    lastErrorMessage:'这张卡已在捷顺系统发过：228/26/202/8，捷顺系统编号 123，原发卡时间 2026-12-22 11:09:14。本次已停止，不会重复写卡。'});
  const batches=ds.getRepository(AccessCardIssueBatch);
  await batches.update(batch.id,{status:'needs_operator',workstationId:'a',targetBuildingIds:[]});
  const view=async()=>(await service.getBatch(batch.id,user)).items[0];
  const retry=(attempt:number)=>service.retryCardWrite(batch.id,item.id,attempt,user,{scopeAll:true});
  const claim=async()=> (await service.claimAgentTask('a','isolated')).task;
  const scan=(icCardNo:string)=>service.cardPreflight('a','isolated',{itemId:item.id,icCardNo});
  assert.equal((await view()).replacementAttempt,1);
  assert.equal(await claim(),null);
  await assert.rejects(service.retryCardWrite(batch.id,item.id,1,user,{scopeAll:false,communityIds:[2]}),/无权/);
  await Promise.all([retry(1),retry(1)]);
  assert.equal((await service.issueEvents(batch.id,1)).filter((e:any)=>e.step==='card_retry').length,1);
  assert.equal((await claim()).itemId,item.id);
  const page=(await claimIndexPage(ds.manager,1)).task;
  await acceptIndexPage(ds.manager,1,{leaseId:page.leaseId,rows:[{sourceId:'1',uid:'ABCD1234',personName:'228/26/202/8',personNo:'123',icNo:'321',status:'1',issuedAt:''}]});
  assert.equal((await scan('ABCD1234')).status,'duplicate');
  assert.equal((await view()).observedIcCardNo,'ABCD1234');
  assert.equal((await view()).icCardNo,null);
  assert.equal((await view()).replacementAttempt,2);
  await retry(1);assert.equal(await claim(),null);
  await retry(2);assert.equal((await view()).observedIcCardNo,null);
  assert.equal((await claim()).itemId,item.id);
  assert.equal((await scan('ABCD5678')).status,'pending');
  assert.equal((await view()).preflightStatus,'pending','原租约内查重应立即显示进度，不需要释放任务');
  assert.equal((await scan('ABCD5678')).status,'pending');
  assert.equal((await view()).writeInProgress,true);
  assert.equal((await service.legacyCardCheckRepo.findOneBy({itemId:item.id})).icCardNo,'ABCD5678');
  await service.itemRepo.update(item.id,{cardStatus:'duplicate_card',leaseAgentKey:null,leaseExpiresAt:null,
    lastErrorRef:'BEEFDEAD',lastErrorMessage:'这张卡已在 PMS 登记：IC 卡号 ABCD5678，本次已停止，不会重复写卡。'});
  await batches.update(batch.id,{status:'needs_operator'});
  assert.equal((await view()).replacementAttempt,null);
  await retry(3);assert.equal(await claim(),null);
  assert.equal(await batches.count(),1);
 }finally{await pg.close()}
});

test('本地分号：同步有效时立即返回，跳过已占用编号，同号重试幂等，余量不足或同步过期回源',async()=>{
  const {pg,ds,service}=await fixture();
  try {
    const qr:any={query:(sql:string)=>pg.query(sql)};
    for(const migration of [new LegacyCardIndex1797950000000(),new AccessCardLegacyDuplicateCheck1789347600000(),new AccessCardIcNoReservation1792018800000()])await migration.up(qr);
    service.legacyCardCheckRepo=ds.getRepository(AccessCardLegacyCardCheck);
    service.authenticateAgent=async(key:string)=>({tenantId:1,agentKey:key,kind:key==='db'?'legacy_sync':'issuer'});
    const create=async(key:string)=>{
      const {item}=await seed(ds,{cardStatus:'waiting_for_card',legacySyncStatus:'pending',icCardNo:null,wgCardNo:null,
        cardCompletedAt:null,leaseAgentKey:key,leaseExpiresAt:new Date(Date.now()+60000)});
      return (icCardNo:string)=>service.cardPreflight(key,'isolated',{itemId:item.id,icCardNo});
    };
    const page=(await claimIndexPage(ds.manager,1)).task;
    await acceptIndexPage(ds.manager,1,{leaseId:page.leaseId,rows:[
      {sourceId:'1',uid:'00000001',personName:'228/26/202/8',personNo:'123',icNo:'060000',status:'1',issuedAt:''}
    ]});
    await pg.exec('DROP INDEX uq_access_card_allocated_ic_no');
    await new AccessCardLocalPool1797960000000().up(qr);
    await new AccessCardLocalPool1797960000000().up(qr);
    assert.equal((await pg.query("SELECT 1 FROM pg_indexes WHERE indexname='uq_access_card_allocated_ic_no'")).rows.length,1);
    await pg.exec('UPDATE access_card_index_sync SET pool_first=60000,pool_last=60002');
    const a=await create('a'),b=await create('b');
    const [first,second]=await Promise.all([a('00000002'),b('00000003')]);
    assert.deepEqual([first.status,second.status],['clear','clear']);
    assert.deepEqual([first.allocatedIcNo,second.allocatedIcNo].sort(),[60001,60002]);
    assert.equal((await a('00000002')).allocatedIcNo,first.allocatedIcNo);
    assert.equal((await service.claimLegacyCardCheck('db','isolated')).task,null);
    assert.equal((await (await create('c'))('00000002')).status,'duplicate');
    const replace=await create('d');
    assert.equal((await replace('00000004')).status,'pending');
    const live=(await service.claimLegacyCardCheck('db','isolated')).task;
    assert.equal(live.icCardNo,'00000004');
    assert.ok(live.reservedLegacyIcNos.includes(60001));
    assert.ok(live.reservedLegacyIcNos.includes(60000));
    assert.equal((await replace('00000009')).status,'pending');
    await assert.rejects(service.reportLegacyCardCheck('db','isolated',{checkId:live.checkId,result:'success',allocatedIcNo:30511}),/不存在/);
    const replacement=(await service.claimLegacyCardCheck('db','isolated')).task;
    assert.equal(replacement.icCardNo,'00000009');
    await service.reportLegacyCardCheck('db','isolated',{checkId:replacement.checkId,result:'success',allocatedIcNo:30511});
    assert.equal((await replace('00000009')).allocatedIcNo,30511);
    await pg.exec("UPDATE access_card_index_sync SET pool_last=60010,last_completed_at=now()-interval '6 minutes'");
    const stale=await create('e');
    assert.equal((await stale('00000005')).status,'pending');
    for (const candidate of [30511,60009,30512]) {
      const task=(await service.claimLegacyCardCheck('db','isolated')).task;
      const report=await service.reportLegacyCardCheck('db','isolated',{checkId:task.checkId,result:'success',allocatedIcNo:candidate});
      assert.equal(report.status,candidate===30512?'clear':'pending');
    }
    assert.equal((await stale('00000005')).allocatedIcNo,30512);
    await pg.exec("UPDATE access_card_index_sync SET last_completed_at=now(),last_full_at=NULL");
    assert.equal((await (await create('f'))('00000006')).status,'pending');
    await pg.exec("UPDATE access_card_index_sync SET last_full_at=now()");
    const g=await create('g'),h=await create('h');
    const pair=await Promise.all([g('00000010'),h('00000010')]);
    assert.deepEqual(pair.map(result=>result.status).sort(),['clear','duplicate']);
  } finally {await pg.close()}
});
