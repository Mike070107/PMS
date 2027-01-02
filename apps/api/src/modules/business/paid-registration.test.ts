import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccessCardIssuanceService } from '../access-card-issuance/access-card-issuance.service';
import { BusinessExecutionService } from './business-execution.service';
import { Building, House, VehicleIntake } from '../../entities';
import { legacyRegistrationProfile } from './parking-registration-profile';
import { prepareFamilyRegistration } from '../access-card-issuance/parking-family';
function fixture(){
 const txn:any={id:90,tenantId:1,createdBy:8,houseId:7,communityId:2,txnNo:'PK-TEST-REG',amountCents:30000,startDate:'2026-11-06',endDate:'2026-12-31',snapshot:{intake:{id:4},vehicle:{plateNo:'沪TEST01'},parking:{newVehicle:true,systems:[{kind:'local',database:'parking2',sourceRecordId:'',label:'二期地面'}]}}};
 const intake:any={id:4,tenantId:1,houseId:7,communityId:2,transactionId:90,status:'approved',kind:'paid',plate:'沪TEST01',houseLabel:'枫桦景苑二期/228弄3号502',ownerName:'合成业主',ownerPhone:'',contactPhone:'',vehicleClass:'住户车-1',garages:['local:phase2_parking'],garageNumbers:{}};
 const house:any={id:7,tenantId:1,roomNo:'502',building:{communityId:2,tenantId:1,lane:'228',buildingNo:'3'},unit:null};
 const ops:any[]=[];let query:any={id:2,status:'completed',term:'沪TEST01',completedAt:new Date(),rows:[]};const s:any=Object.create(BusinessExecutionService.prototype);
 s.config={get:()=> 'on'};s.txnRepo={createQueryBuilder:()=>({update(){return this},set(){return this},where(){return this},execute:async()=>({affected:1})}),findOneOrFail:async()=>txn,manager:{getRepository:(entity:any)=>({findOne:async()=>entity===VehicleIntake?intake:entity===House?house:null})},update:async(_:any,v:any)=>Object.assign(txn,v)};
 s.opRepo={findOne:async({where}:any)=>ops.find(o=>where.id?o.id===where.id:o.idempotencyKey===where.idempotencyKey)||null};
 s.issuance={createParkingQuery:async()=>query,getParkingQuery:async()=>query,createParkingOperation:async(d:any)=>{let o=ops.find(o=>o.idempotencyKey===d.idempotencyKey);if(!o){o={...d,id:ops.length+1,status:'pending'};ops.push(o)}return o}};
 s.log=async()=>{};s.deliyun={findVehiclesByPlate:async()=>{throw Error('不应查德立云')}};
 return {s,txn,intake,house,ops,setQuery:(q:any)=>query=q};
}
test('停车新增任务使用本车联系手机，保留业主电话快照',async()=>{
 const h=fixture();h.intake.ownerPhone='13800000000';h.intake.contactPhone='13711112222';await h.s.runOne(90);
 assert.equal(h.ops[0].payload.ownerPhone,'13711112222');assert.equal(h.intake.ownerPhone,'13800000000');
});
test('先收款后扫码时从原收款快照取类别，四类均映射月租车且不改金额',async()=>{
 for(const [cls,identity] of [['住户车-1','住户车'],['住户车-3','住户车'],['租户车-1','租户车'],['租户车-2','租户车'],['产权车位','住户车']]) {
  const h=fixture();h.txn.amountCents=15000;h.intake.vehicleClass='';h.txn.snapshot.estimate={vehicleClass:cls};
  await h.s.runOne(90);assert.equal(h.ops[0]?.kind,'add_vehicle',cls+' 应进入原新增队列');
  assert.equal(h.ops[0].payload.startDate,h.txn.startDate,'未手填起期时使用原收款起期');
  assert.equal(h.ops[0].payload.carType,1,cls+' 授权类型应为月租车');assert.equal(h.ops[0].payload.identity,identity,cls);
  assert.equal(h.ops[0].payload.amount,150);assert.equal(h.txn.amountCents,15000);
 }
});

test('一期新办任务明确传递开始日期，并保留手动指定的日期', async () => {
  for (const override of [undefined, '2026-11-09']) {
    const h = fixture();
    h.intake.garages = ['local:phase1_parking'];
    h.txn.snapshot.parking.legacyStartDate = override;
    await h.s.runOne(90);
    assert.equal(h.ops[0]?.database, 'parking1');
    assert.equal(h.ops[0]?.payload.startDate, override ?? h.txn.startDate);
  }
});

test('原收款快照优先于后来填写的类别，未知或冲突类别不自动猜测',async()=>{
 const charged=fixture();charged.intake.vehicleClass='租户车-1';charged.txn.snapshot.estimate={vehicleClass:'产权车位'};await charged.s.runOne(90);assert.equal(charged.ops[0]?.payload.identity,'住户车');
 for(const cls of ['其他','出租车','住户车/租户车','非住户车','未知住户车类别']){const h=fixture();h.txn.snapshot.estimate={vehicleClass:cls};await h.s.runOne(90);assert.equal(h.ops.length,0);assert.equal(h.txn.externalSyncStatus,'manual');}
 const legacy=fixture();legacy.intake.vehicleClass='';legacy.txn.snapshot.ruleName='住户车-1';await legacy.s.runOne(90);assert.equal(legacy.ops[0]?.payload.identity,'住户车');
});

test('亲情车型仍须走独立凭证审核，不借付费新车绕过校验',async()=>{
 assert.deepEqual(legacyRegistrationProfile('亲情车'),{carType:1,identity:'亲情车'});
 assert.throws(()=>prepareFamilyRegistration({identity:'亲情车',plate:'沪TEST01'},null),/上传二维码/);
 const h=fixture();h.txn.snapshot.estimate={vehicleClass:'亲情车'};await h.s.runOne(90);assert.equal(h.ops.length,0);assert.equal(h.txn.externalSyncStatus,'manual');assert.match(h.txn.snapshot.execution.lastError,/亲情车.*审核/);
});

test('新办已审核收款进入新增队列，旧库回读后下发设备，设备确认前不报生效',async()=>{
 const h=fixture();await h.s.runOne(90);assert.equal(h.ops[0]?.kind,'add_vehicle','不能再直接转人工');assert.equal(h.ops[0].payload.amount,300);assert.equal(h.ops[0].payload.ownerRoom,'228/3/502');assert.equal(h.ops[0].payload.effective[8],'1');assert.notEqual(h.txn.externalSyncStatus,'synced');
 h.ops[0].status='completed';h.ops[0].result={verified:true,plate:'沪TEST01',issueId:'301',endDate:'2026-12-31',effective:h.ops[0].payload.effective,state:1};await h.s.runOne(90);assert.equal(h.ops[1]?.kind,'download_vehicle');assert.notEqual(h.txn.externalSyncStatus,'synced');h.ops[1].status='completed';h.ops[1].result={verified:true,deviceVerification:'confirmed',effective:h.ops[0].payload.effective,download:h.ops[0].payload.effective,plate:'沪TEST01',issueId:'301',endDate:'2026-12-31',channelEvidenceVersion:1};await h.s.runOne(90);assert.equal(h.txn.externalSyncStatus,'synced');assert.equal(h.ops.length,2);
});

test('审核未通过、跨户或非原收款登记不能开通',async()=>{for(const patch of [{status:'submitted'},{houseId:8},{transactionId:91},{plate:'沪OTHER1'}]){const h=fixture();Object.assign(h.intake,patch);await h.s.runOne(90);assert.equal(h.ops.length,0);assert.equal(h.txn.externalSyncStatus,'manual');}});
test('双库查重等待中不新增，完成后继续同一笔；未知或重复结果不能放行',async()=>{const h=fixture();h.setQuery({id:3,status:'pending'});await h.s.runOne(90);assert.equal(h.ops.length,0);assert.equal(h.txn.externalSyncStatus,'queued');assert.equal(h.txn.snapshot.execution.registrationQueryId,3);h.setQuery({id:3,status:'completed',term:'沪TEST01',completedAt:new Date(),rows:[]});await h.s.runOne(90);assert.equal(h.ops.length,1);const bad=fixture();bad.setQuery({id:2,status:'completed',term:'沪TEST01',completedAt:new Date(),rows:[{database:'parking2',fields:{P_plate:'沪TEST01'}}]});await bad.s.runOne(90);assert.equal(bad.ops.length,0);assert.equal(bad.txn.externalSyncStatus,'manual');assert.equal(bad.txn.snapshot.execution.nextAt,null);assert.match(bad.txn.snapshot.execution.lastError,/已存在/);});
test('新增任务失败或回读不符不下发、不重复新增、不伪装成功',async()=>{for(const bad of [{status:'failed',lastError:'fixture failed'},{status:'completed',result:{verified:true,plate:'沪OTHER1',endDate:'2026-12-31',effective:'1'}}]){const h=fixture();await h.s.runOne(90);Object.assign(h.ops[0],bad);await h.s.runOne(90);await h.s.runOne(90);assert.equal(h.ops.length,1);assert.equal(h.txn.externalSyncStatus,'manual');}});
test('新增成功但快照写前中断，稳定幂等键复用任务不再次新增',async()=>{const h=fixture();await h.s.runOne(90);h.txn.snapshot.execution={attempts:0};await h.s.runOne(90);assert.equal(h.ops.length,1);});
test('设备任务结束但未确认不标已生效',async()=>{const h=fixture();await h.s.runOne(90);h.ops[0].status='completed';h.ops[0].result={verified:true,plate:'沪TEST01',issueId:'301',endDate:'2026-12-31',effective:h.ops[0].payload.effective,state:1};await h.s.runOne(90);h.ops[1].status='completed';h.ops[1].result={verified:true};await h.s.runOne(90);assert.equal(h.txn.externalSyncStatus,'manual');});
test('演练不建写任务，缺车位号及未支持云场不乱写',async()=>{const h=fixture();h.s.config.get=()=> 'dry-run';await h.s.runOne(90);assert.equal(h.ops.length,0);assert.equal(h.txn.externalSyncStatus,'dry_run');for(const garages of [['local:phase2_main_garage'],['deliyun:枫桦景苑']]){const x=fixture();x.intake.garages=garages;await x.s.runOne(90);assert.equal(x.ops.length,0);assert.equal(x.txn.externalSyncStatus,'manual');}});
test('一期二期新办同一笔收款只分配一次金额，大车库自动包括二期入口授权',async()=>{const h=fixture();h.intake.garages=['local:phase1_parking','local:phase2_main_garage'];h.intake.garageNumbers={main:'B-12'};await h.s.runOne(90);assert.equal(h.ops.length,2);assert.equal(h.ops[0].payload.amount,300);assert.equal(h.ops[1].payload.amount,0);assert.equal(h.ops[1].payload.effective[8],'1');assert.equal(h.ops[1].payload.effective[14],'1');assert.equal(h.ops[1].payload.spaces,'B-12');});

test('枫桦人防新办复用专用接口，仅本地设备完成后开通并核对云归属/车位/日期',async()=>{
 const h=fixture();h.txn.endDate='2099-12-31';h.intake.garages=['local:phase2_parking','deliyun:枫桦景苑'];h.txn.startDate=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());h.intake.garageNumbers={civil:'MF12'};let calls=0,found:any[]=[];
 h.s.deliyun={findVehiclesByPlate:async()=>({rows:found}),setCivilDefenseAuthorization:async(p:any)=>{calls++;assert.equal(p.ownerRoom,'228/3/502');assert.equal(p.parkingSpace,'MF12');found=[{id:'88',plate:'沪TEST01',ownerName:'228/3/502',cardNo:'MF12',endDate:'2099-12-31',civilDefenseAuthorized:true}];return {vehicleId:'88',plate:'沪TEST01',authorized:true,created:true,verified:true}}};
 h.s.opRepo.create=(v:any)=>v;h.s.opRepo.save=async(v:any)=>{if(!v.id){v.id=h.ops.length+1;h.ops.push(v)}return v};
 await h.s.runOne(90);assert.equal(h.ops[0]?.kind,'add_vehicle');assert.equal(calls,0);h.ops[0].status='completed';h.ops[0].result={verified:true,plate:'沪TEST01',issueId:'301',endDate:'2099-12-31',effective:h.ops[0].payload.effective,state:1};await h.s.runOne(90);assert.equal(calls,0);h.ops[1].status='completed';h.ops[1].result={verified:true,deviceVerification:'confirmed',effective:h.ops[0].payload.effective,download:h.ops[0].payload.effective,plate:'沪TEST01',issueId:'301',endDate:'2099-12-31',channelEvidenceVersion:1};await h.s.runOne(90);assert.equal(calls,1);assert.equal(h.txn.externalSyncStatus,'synced');await h.s.runOne(90);assert.equal(calls,1);
});

test('civil registration preserves uncertain operations and never blindly resubmits',async()=>{const h=fixture();h.txn.startDate=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());let writes=0;h.s.opRepo.create=(v:any)=>v;h.s.opRepo.save=async(v:any)=>{if(!v.id){v.id=h.ops.length+1;h.ops.push(v)}return v};h.s.deliyun={findVehiclesByPlate:async()=>({rows:[]}),setCivilDefenseAuthorization:async()=>{writes++;throw Error('fixture unknown outcome')}};const a=await h.s.runCivilRegistration(h.txn,'\u6caaTEST01','228/3/502','MF12','2026-12-31');assert.equal(a.status,'manual');const b=await h.s.runCivilRegistration(h.txn,'\u6caaTEST01','228/3/502','MF12','2026-12-31');assert.equal(b.status,'manual');assert.equal(writes,1);assert.equal(h.ops.length,1);});
test('civil registration refuses an existing plate without any mutation',async()=>{const h=fixture();let writes=0;h.s.deliyun={findVehiclesByPlate:async()=>({rows:[{id:'other'}]}),setCivilDefenseAuthorization:async()=>{writes++}};const a=await h.s.runCivilRegistration(h.txn,'\u6caaTEST01','228/3/502','MF12','2026-12-31');assert.equal(a.status,'manual');assert.equal(writes,0);assert.equal(h.ops.length,0);});
test('civil completed record cannot be reused for changed owner, space or period',async()=>{const h=fixture();h.ops.push({id:1,idempotencyKey:'biz:PK-TEST-REG:register:deliyun:\u67ab\u6866\u666f\u82d1',status:'completed',result:{verified:true,plate:'\u6caaTEST01',ownerRoom:'228/3/502',parkingSpace:'MF12',endDate:'2026-12-31'}});const a=await h.s.runCivilRegistration(h.txn,'\u6caaTEST01','228/3/502','MF13','2026-12-31');assert.equal(a.status,'manual');});

test('设备超时后人工重试实时核对原车，不重复新增或收费',async()=>{
 const h=fixture();
 await h.s.runOne(90);
 const bits=h.ops[0].payload.effective;
 h.ops[0].status='completed';
 h.ops[0].result={verified:true,plate:'沪TEST01',issueId:'301',endDate:'2026-12-31',effective:bits,state:1};
 await h.s.runOne(90);
 h.ops[1].status='failed';
 await h.s.runOne(90);
 h.txn.serviceType='parking_monthly'; h.s.txnRepo.findOne=async()=>h.txn; h.s.kick=()=>{};
 h.s.txnRepo.update=async(_:unknown,patch:object)=>{Object.assign(h.txn,patch);return {affected:1}};
 const fields={P_plate:'沪TEST01',P_id:301,End_Time:'2026-12-31 00:00:00',Car_Zt:1,P_Effective:bits,P_Download:'0'.repeat(256)};
 await h.s.retry(90,{tenantId:1,id:8});
 h.setQuery({id:8,status:'pending',term:'沪TEST01',rows:[]});await h.s.runOne(90);
 assert.equal(h.txn.externalSyncStatus,'queued');
 h.setQuery({id:8,status:'completed',term:'沪TEST01',rows:[{database:'parking2',fields}]});await h.s.runOne(90);
 assert.equal(h.txn.externalSyncStatus,'queued');assert.equal(h.ops.length,3);
 fields.Car_Zt=0;fields.P_Download=bits;
 await h.s.runOne(90);
 assert.equal(h.txn.externalSyncStatus,'queued');assert.equal(h.ops.length,3);
 h.ops[2].status='completed';h.ops[2].result={verified:true,deviceVerification:'confirmed',channelEvidenceVersion:1,plate:'沪TEST01',issueId:'301',endDate:'2026-12-31',effective:bits,download:bits};
 await h.s.runOne(90);
 assert.equal(h.txn.externalSyncStatus,'synced');assert.equal(h.ops.length,3);
});

test('729商铺沿用原收款流水新增停车登记，重复执行只保留一个任务', async () => {
  const h = fixture();
  Object.assign(h.house.building, {lane:null,buildingNo:'729'}); h.house.roomNo='商铺';
  await h.s.runOne(90);
  assert.equal(h.ops[0]?.payload.ownerAddress, '729/商铺');
  assert.equal(h.ops[0]?.payload.ownerRoom, 'PMS-7');
  await h.s.runOne(90);
  assert.equal(h.ops.length, 1);
});

test('独立商铺通过正式收费任务发送原名和稳定商铺标识', async () => {
  const h = fixture();
  Object.assign(h.intake, { houseId: null, shopBuildingId: 34, houseLabel: '枫桦景苑二期/建行' });
  Object.assign(h.txn, { houseId: null });
  h.txn.snapshot.intake.shopBuildingId = 34;
  const manager = h.s.txnRepo.manager;
  const original = manager.getRepository;
  manager.getRepository = (entity: unknown) => entity === Building ? {
    findOneBy: async (where: any) => {
      assert.deepEqual(where, { id: 34, tenantId: 1, buildingType: 'shop' });
      return { id: 34, tenantId: 1, communityId: 2, buildingNo: 'S-08', shopName: '建行' };
    },
  } : original(entity);
  await h.s.runOne(90);
  assert.equal(h.ops[0]?.payload.ownerAddress, '建行');
  assert.equal(h.ops[0]?.payload.ownerRoom, 'PMS-S34');
  await h.s.runOne(90);
  assert.equal(h.ops.length, 1);
});

test('不同小区同号店铺按选中的房产读取，公寓保留楼栋、单元和房号',async()=>{
 for(const [community,building,unit,room,expected] of [
  [2,'729',null,'商铺','729/商铺'],[3,'729',null,'商铺','729/商铺'],[3,'B座','2','A-009','B座/2/A-009'],
 ] as const){
  const h=fixture(); h.txn.communityId=h.intake.communityId=h.house.building.communityId=community;
  h.house.id=h.txn.houseId=h.intake.houseId=community*100+7;
  Object.assign(h.house.building,{lane:null,buildingNo:building});h.house.unit=unit?{unitNo:unit}:null;h.house.roomNo=room;
  await h.s.runOne(90);assert.equal(h.ops[0]?.payload.ownerAddress,expected,JSON.stringify(h.txn.snapshot.execution));assert.equal(h.ops[0]?.payload.ownerRoom,`PMS-${h.house.id}`);
 }
 const wrong=fixture();wrong.house.building.communityId=7;
 await wrong.s.runOne(90);assert.equal(wrong.ops.length,0);
});

test('旧助手返回 confirmed 但下载位未齐时保存失败回执并释放任务', async () => {
  for (const download of ['0000000', '0000100', '0000001']) {
    const task: any = { id: 1, kind: 'download_vehicle', database: 'parking1', payload: { effective: '0000101' },
      status: 'running', leaseAgentKey: 'gateway', leaseExpiresAt: new Date() };
    const repo = { findOne: async () => task, save: async (record: unknown) => assert.equal(record, task) };
    const manager = { getRepository: () => repo };
    const service = Object.assign(Object.create(AccessCardIssuanceService.prototype), {
      authenticateAgent: async () => ({ kind: 'parking_gateway', agentKey: 'gateway', tenantId: 1 }),
      parkingOperationRepo: { manager: { transaction: (run: (m: typeof manager) => unknown) => run(manager) } },
    });
    await service.reportParkingOperation('gateway', 'fixture', { taskId: 1, result: 'success',
      values: { verified: true, deviceVerification: 'confirmed', effective: '0000101', download } });
    assert.equal(task.status, 'failed');
    assert.equal(task.leaseAgentKey, null);
    assert.equal(task.result.deviceVerification, 'unconfirmed');
    assert.equal(task.result.download, download);
  }
});

test('已续期且下载未确认时只复用一笔设备任务，保留续费流水',async()=>{
 const h=fixture();delete h.txn.snapshot.intake;delete h.txn.snapshot.parking.newVehicle;
 const sys={kind:'local',database:'parking2',sourceRecordId:'77',previousEndDate:'2026-11-30',label:'二期'};
 const bits='0000000010101'.padEnd(256,'0');
 h.ops.push({id:1,tenantId:1,status:'completed',kind:'renew_vehicle',result:{verified:true,plate:'沪TEST01',issueId:'77',effective:bits,endDate:'2026-12-31'}});
 const state={steps:[{key:'local:parking2:77',status:'waiting',operationId:1}]};
 await h.s.runSystems(h.txn,state,'on',1,'沪TEST01','2026-12-31',[sys]);
 assert.equal(h.ops[1]?.kind,'download_vehicle');assert.equal(h.txn.externalSyncStatus,'queued');
 await h.s.runSystems(h.txn,h.txn.snapshot.execution,'on',2,'沪TEST01','2026-12-31',[sys]);
 assert.equal(h.ops.length,2);assert.equal(h.txn.snapshot.execution.steps[0].operationId,1);
 h.ops[1].status='completed';h.ops[1].result={verified:true,plate:'沪TEST01',issueId:'77',effective:bits,download:bits,deviceVerification:'confirmed',endDate:'2026-12-31',channelEvidenceVersion:1};
 await h.s.runSystems(h.txn,h.txn.snapshot.execution,'on',3,'沪TEST01','2026-12-31',[sys]);
 assert.equal(h.txn.externalSyncStatus,'synced');
});

for (const clock of ['23:59:59','00:00:00']) test('亲情车原单只读核对已下载的二期授权 '+clock,async()=>{
  const h=fixture(),plate='沪TEST01',end='2026-12-31',bits='0000000010101';
  h.txn.snapshot.parking={vehicleClass:'亲情车'};
  h.ops.push({id:1,kind:'renew_vehicle',status:'failed'});
  h.setQuery({id:7,completedAt:new Date(),status:'completed',term:plate,rows:[{database:'parking2',fields:{
    P_plate:plate,P_id:42,End_Time:end+' '+clock,Car_Zt:0,Car_Brand:'亲情车',P_Effective:bits,P_Download:bits,
    PmsMeta__DeviceRead:'v1',PmsMeta__Device9:'confirmed',PmsMeta__Device11:'confirmed',PmsMeta__Device13:'confirmed'}}]});
  await h.s.runSystems(h.txn,{recheckRegistrationDownload:true,steps:[{key:'local:parking2:42',operationId:1,status:'pending'}]},
    'on',1,plate,end,[{kind:'local',label:'二期',database:'parking2',sourceRecordId:'42'}]);
  assert.equal(h.ops.length,1);
  assert.equal(h.txn.externalSyncStatus,clock==='23:59:59'?'synced':'manual');
});

test('续办保留成功车库，原续期报错但日期已生效时只补设备步骤',async()=>{
  const h=fixture(), plate='沪TEST01', end='2026-12-31', bits='0000101';
  const systems=[{kind:'local',label:'一期',database:'parking1',sourceRecordId:'42'},
    {kind:'deliyun',label:'人防',park:'枫桦景苑'}];
  h.ops.push({id:1,kind:'renew_vehicle',status:'failed',lastError:'回执超时'});
  h.setQuery({id:7,status:'completed',term:plate,rows:[{database:'parking1',fields:{
    P_plate:plate,P_id:42,End_Time:end+' 23:59:59',Car_Zt:1,P_Effective:bits}}]});
  const state={recheckRegistrationDownload:true,resumeToken:'operator-1',steps:[
    {key:'local:parking1:42',operationId:1,status:'pending'},
    {key:'deliyun:枫桦景苑',status:'done',operationId:66}]};
  const run=()=>h.s.runSystems(h.txn,h.txn.snapshot.execution || state,'on',1,plate,end,systems);
  await run();assert.equal(h.ops.length,2);assert.equal(h.ops[1].kind,'download_vehicle');
  h.ops[1].status='failed';await run();assert.equal(h.ops[2].payload.selectiveDownload,true);
  await run();assert.equal(h.ops.length,3);
  h.ops[2].status='completed';h.ops[2].result={verified:true,channelEvidenceVersion:1,deviceVerification:'confirmed',
    issueId:'42',plate,endDate:end,effective:bits,download:bits};
  await run();assert.equal(h.txn.externalSyncStatus,'synced');
  assert.equal(h.txn.snapshot.execution.steps[0].operationId,1);
  assert.equal(h.txn.snapshot.execution.steps[1].operationId,66);
});

test('仅补办原人防授权，保留后续续到的较晚日期',async()=>{
  const s:any=Object.create(AccessCardIssuanceService.prototype);
  s.pendingGarageAdjustments=async()=>[{plate:'沪TEST01',legacyId:1,legacyStatus:'completed',civilId:2,civilStatus:'failed',
    room:'228/1/201',space:'MF12',endDate:'2026-12-31'}];
  s.parkingOperationRepo={findOneByOrFail:async()=>({id:2,payload:{authorized:true},idempotencyKey:'original-deliyun',sourceRecordId:'17'})};
  s.deliyun={findVehiclesByPlate:async()=>({rows:[{id:'17',endDate:'2027-01-31'}]})};
  let sent:any;s.setDeliyunCivilDefenseAuthorization=async(dto:any)=>{sent=dto;return {status:'completed'};};
  await s.continueGarageAdjustment(2,{},{tenantId:1,id:6},{});
  assert.equal(sent.idempotencyKey,'original-deliyun');assert.equal(sent.endDate,'2027-01-31');
  assert.equal(sent.parkingSpace,'MF12');
  s.deliyun.findVehiclesByPlate=async()=>({rows:[{id:'replacement'}]});
  await assert.rejects(()=>s.continueGarageAdjustment(2,{},{tenantId:1,id:6},{}),/编号已变化/);
});

test('原续期只能由原助手按原车、原日期恢复一次',async()=>{
  const s:any=Object.create(AccessCardIssuanceService.prototype);
  const op:any={sourceRecordId:'42',payload:{plate:'沪TEST01',endDate:'2027-01-31',previousEndDate:'2026-12-31'},
    attempt:3,expected:{renewalAgentKey:'original-agent'},lastError:'回执超时'};
  let count=0;s.parkingOperationRepo={findOneBy:async()=>op,update:async(_:any,change:any)=>{count++;Object.assign(op,change);return {affected:1};}};
  s.agentRepo={findOneBy:async()=>({status:'online',enabled:true,lastSeenAt:new Date(),capabilities:{parkingSelectiveDownloadV1:true}})};
  const run=(end:string)=>s.resumeOriginalRenewal(1,1,'42','沪TEST01',end,'2027-01-31','once',9);
  assert.equal(await run('2026-11-30'),false);assert.equal(await run('2026-12-31'),true);
  assert.equal(await run('2026-12-31'),false);assert.equal(count,1);assert.equal(op.payload.selectiveDownload,true);
  assert.equal(op.attempt,3);
  assert.equal(op.expected.resumeAttempt,3);
  assert.equal(s.isVerifiedRenewalResume({...op,kind:'renew_vehicle'}),true);
  for(const patch of [{attempt:4},{status:'running'},{kind:'download_vehicle'},{expected:{}},{payload:{}}])
    assert.equal(s.isVerifiedRenewalResume({...op,kind:'renew_vehicle',...patch}),false);
});

test('超时后现场队列自行完成，按原单逐机复查办结且不补发',async()=>{
 const h=fixture(), plate='沪TEST01', end=h.txn.endDate, bits='000000000000001010101', more='000000001010101010101';
 const sys={kind:'local',database:'parking2',sourceRecordId:'42',label:'二期大车库'};
 h.txn.status='paid';h.txn.snapshot.parking={systems:[sys]};h.s.txnRepo.manager.query=async()=>[];
 h.ops.push({id:1,kind:'renew_vehicle',database:'parking2',sourceRecordId:'42',payload:{plate,businessTxnNo:h.txn.txnNo},status:'completed',
   result:{verified:true,issueId:'42',plate,endDate:end,effective:bits}});
 h.txn.snapshot.execution={attempts:0,steps:[{key:'local:parking2:42',kind:'local',operationId:1,status:'waiting'}]};
 const run=()=>h.s.runOne(90);
 await run();assert.equal(h.ops[1].kind,'download_vehicle');
 h.ops[1].status='failed';h.ops[1].lastError='旧库队列和车辆下载位在60秒内未全部确认，未确认通道：15、17、19、21（15号机：队列未确认）';
 h.ops[1].completedAt=new Date();await run();assert.equal(h.txn.externalSyncStatus,'queued');assert.equal(h.ops.length,2);
 assert.equal(h.txn.snapshot.execution.steps[0].deviceTimeoutAt,h.ops[1].completedAt.toISOString());
 h.ops[1].completedAt=new Date(0);
 const fields:any={P_plate:plate,P_id:42,End_Time:end,Car_Zt:1,P_Effective:more,P_Download:more};
 const read=()=>h.setQuery({id:7,status:'completed',term:plate,completedAt:new Date(),rows:[{database:'parking2',fields}]});
 read();await run();assert.equal(h.ops.length,2,'旧助手没有逐机证据，禁止盲补');
 fields.End_Time=end+' 23:59:59';fields.PmsMeta__DeviceRead='v1';
 for(const machine of [9,11,13,15,17,19,21])fields['PmsMeta__Device'+machine]='confirmed';
 fields.P_Download=bits;read();await run();assert.notEqual(h.txn.externalSyncStatus,'synced');
 fields.P_Download=more;fields.Car_Zt=0;read();await run();
 assert.equal(h.txn.externalSyncStatus,'synced');assert.equal(h.ops.length,2);
 assert.equal(h.ops[1].status,'failed','保持历史失败回执');
 assert.deepEqual(h.txn.snapshot.execution.steps[0].receiptRead.confirmed,[9,11,13,15,17,19,21]);
 assert.equal(h.txn.snapshot.execution.steps[0].receiptRead.queryId,7);
});

test('续费设备超时自动按原单回读，新增授权保留，缺一台不结单',async()=>{
 const h=fixture(), plate='沪TEST01', end=h.txn.endDate, bits='000000000000001010101', more='000000001010101010101';
 const sys={kind:'local',database:'parking2',sourceRecordId:'42',label:'二期大车库'};
 h.txn.status='paid';h.txn.snapshot.parking={systems:[sys]};h.s.txnRepo.manager.query=async()=>[];
 h.ops.push({id:1,kind:'renew_vehicle',database:'parking2',sourceRecordId:'42',payload:{plate,businessTxnNo:h.txn.txnNo},status:'completed',
   result:{verified:true,issueId:'42',plate,endDate:end,effective:bits}});
 h.txn.snapshot.execution={attempts:0,steps:[{key:'local:parking2:42',kind:'local',operationId:1,status:'waiting'}]};
 const run=()=>h.s.runOne(90);
 await run();assert.equal(h.ops[1].kind,'download_vehicle');
 h.ops[1].status='failed';h.ops[1].lastError='旧库队列和车辆下载位在60秒内未全部确认，未确认通道：15、17、19、21（15号机：队列未确认）';
 h.ops[1].completedAt=new Date();await run();assert.equal(h.txn.externalSyncStatus,'queued');assert.equal(h.ops.length,2);
 assert.equal(h.txn.snapshot.execution.steps[0].deviceTimeoutAt,h.ops[1].completedAt.toISOString());
 h.ops[1].completedAt=new Date(0);
 const fields:any={P_plate:plate,P_id:42,End_Time:end,Car_Zt:1,P_Effective:more,P_Download:more};
 const read=()=>h.setQuery({id:7,status:'completed',term:plate,completedAt:new Date(),rows:[{database:'parking2',fields}]});
 read();await run();assert.equal(h.ops.length,2,'旧助手没有逐机证据，禁止盲补');
 fields.End_Time=end+' 23:59:59';fields.PmsMeta__DeviceRead='v1';
 for(const machine of [9,11,13,15,17,19,21])fields['PmsMeta__Device'+machine]='confirmed';
 for(const state of ['pending','unknown','mismatch','missing','unverified']){
   fields.PmsMeta__Device17=state;read();await run();assert.equal(h.ops.length,2,state);
   assert.notEqual(h.txn.externalSyncStatus,'synced');
 }
 fields.PmsMeta__Device17='failed';read();
 await run();await run();assert.equal(h.ops.length,3);assert.equal(h.ops[2].payload.selectiveDownload,true);assert.equal(h.ops[2].payload.effective,more);assert.equal(h.ops[2].payload.receiptRetryMachines,'17');
 h.ops[2].status='completed';h.ops[2].completedAt=new Date();h.ops[2].result={verified:true,channelEvidenceVersion:1,deviceVerification:'confirmed',plate,issueId:'42',endDate:end,effective:more,download:bits};
 await run();assert.notEqual(h.txn.externalSyncStatus,'synced');
 h.ops[2].result.download=more;await run();assert.equal(h.txn.externalSyncStatus,'synced');assert.equal(h.ops.length,3);
 assert.equal(h.txn.snapshot.execution.steps[0].operationId,1);
 assert.equal(h.txn.snapshot.execution.steps[0].deviceTimeoutAt,undefined);
});

test('历史续费设备补偿拒绝注销、替换、日期变化、减少授权、后续收款和撤销',async()=>{
 const plate='沪TEST01',end='2026-12-31',bits='0000101';
 for(const variant of ['removed','changed','expiry','channel','later','reversed','offline','valid']){
  const h=fixture();h.txn.status='paid';h.s.txnRepo.manager.query=async()=>variant==='later'?[{}]:[];
  const sys={kind:'local',database:'parking1',sourceRecordId:'42',label:'一期'};
  h.txn.snapshot.parking={systems:[sys]};
  if(variant==='reversed') h.txn.snapshot.reversedByTxnNo='reverse';
  const base={database:'parking1',sourceRecordId:'42',payload:{plate,endDate:end,businessTxnNo:h.txn.txnNo}};
  h.ops.push({...base,id:1,kind:'renew_vehicle',status:'completed',result:{plate,endDate:end,issueId:'42',effective:bits,verified:true}},
   {...base,id:2,kind:'download_vehicle',status:'failed',lastError:'旧库授权通道与本次任务不一致，已停止下发',completedAt:new Date(0)});
  h.txn.snapshot.execution={attempts:0,deviceRecovery:true,steps:[{key:'local:parking1:42',kind:'local',operationId:1,downloadOperationId:2,status:'manual'}]};
  h.setQuery({id:7,status:'completed',term:plate,completedAt:new Date(),rows:[{database:'parking1',fields:{P_plate:plate,
   P_id:variant==='changed'?43:42,End_Time:variant==='expiry'?'2027-01-31':end,Car_Zt:variant==='removed'?0:1,P_Effective:variant==='channel'?'0000100':bits}}]});
  if(variant==='offline') h.s.issuance.createParkingQuery=async()=>{throw Error('现场助手离线')};
  await h.s.runOne(90);
  assert.equal(h.ops.length,variant==='valid'?3:2,variant);
  assert.equal(h.txn.externalSyncStatus,['offline','valid'].includes(variant)?'queued':'manual',variant);
  if(variant==='valid')assert.equal(h.ops[2].kind,'download_vehicle');
 }
});

test('历史扫描仅接回设备未确认的已收款续费，保留已完成步骤并按快照抢占',async()=>{
 const h=fixture(), writes:any[]=[];
 const old={key:'local:parking1:42',kind:'local',status:'manual',operationId:8,downloadOperationId:9,
  note:'有效期已回读，设备下发任务 #9 缺少有效的逐机回执'};
 const txn={id:3,tenantId:1,externalSyncStatus:'manual',snapshot:{parking:{systems:[{kind:'local',database:'parking1',sourceRecordId:'42'},{kind:'deliyun',park:'人防'}]},
  execution:{steps:[old,{kind:'deliyun',key:'deliyun:人防',status:'done',operationId:7}]}}};
 const conflict=structuredClone(txn);conflict.snapshot.execution.steps[1].status='manual';
 const reversed=structuredClone(txn);Object.assign(reversed.snapshot,{reversedByTxnNo:'R'});
 h.s.txnRepo.createQueryBuilder=()=>({where(){return this},andWhere(){return this},orderBy(){return this},limit(){return this},
  getMany:async()=>[txn,conflict,reversed],update(){return this},set(v:any){writes.push(v);return this},execute:async()=>({affected:1})});
 await h.s.recoverDeviceBacklog();await h.s.recoverDeviceBacklog();
 assert.equal(writes.length,1);assert.equal(writes[0].externalSyncStatus,'queued');
 assert.deepEqual(writes[0].snapshot.execution.steps,txn.snapshot.execution.steps);
 assert.equal(writes[0].snapshot.execution.deviceRecovery,true);assert.equal(h.ops.length,0);
});

for(const [state,clock,expected] of [[0,'23:59:59','synced'],[1,'23:59:59','queued'],[0,'00:00:00','manual']] as const) test('二期新办复查必须同时核对截止秒、车辆总状态和逐机回执 '+state+' '+clock,async()=>{
 const h=fixture();h.txn.status='paid';h.s.txnRepo.manager.query=async()=>[];
 await h.s.runOne(90);
 const effective=h.ops[0].payload.effective;
 Object.assign(h.ops[0],{status:'completed',result:{verified:true,plate:'沪TEST01',issueId:'301',endDate:'2026-12-31',effective,state:1}});
 await h.s.runOne(90);
 Object.assign(h.ops[1],{status:'failed',lastError:'未确认通道：9、11、13',completedAt:new Date(0)});
 h.setQuery({id:9,term:'沪TEST01',status:'completed',completedAt:new Date(),rows:[{database:'parking2',fields:{
  P_id:301,P_plate:'沪TEST01',Car_Zt:state,End_Time:'2026-12-31 '+clock,P_Effective:effective,P_Download:effective,PmsMeta__DeviceRead:'v1',
  PmsMeta__Device9:'confirmed',PmsMeta__Device11:'confirmed',PmsMeta__Device13:'confirmed'
 }}]});
 await h.s.runOne(90);assert.equal(h.ops.length,2);assert.equal(h.txn.externalSyncStatus,expected);
});
