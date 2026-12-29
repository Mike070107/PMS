import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { BusinessExecutionService } from './business-execution.service';

import { BusinessController } from './business.controller';
import { ParkingRequestService } from '../fees/mis-parking-request.service';

import { AccessCardIssuanceService } from '../access-card-issuance/access-card-issuance.service';

test('待处理角标按租户和小区计数，包含待补资料和开通受阻，同笔待补资料只计一次', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE vehicle_intakes(id int, tenant_id int, community_id int, status text, created_at timestamp default now(),
        submitted_at timestamp, reviewed_at timestamp, office_confirmed_version int, transaction_id int, family_car_id int, files jsonb);
      ALTER TABLE vehicle_intakes ADD data_version int DEFAULT 1, ADD kind text, ADD log jsonb DEFAULT '[]';
      CREATE TABLE houses(id int,building_id int);
      CREATE TABLE buildings(id int,community_id int);
      CREATE TABLE family_cars(tenant_id int,house_id int,status text);
      INSERT INTO houses VALUES(1,10),(2,20);
      INSERT INTO buildings VALUES(10,1),(20,2);
      INSERT INTO family_cars VALUES(1,1,'opening'),(1,2,'manager'),(2,1,'opening'),(1,1,'active');
      CREATE TABLE parking_operations(tenant_id int,database text,status text,expected jsonb);
      INSERT INTO parking_operations VALUES(1,'plate-review','review','{"communityIds":[1,2]}');
      ALTER TABLE parking_operations ADD id int, ADD kind text, ADD payload jsonb DEFAULT '{}', ADD result jsonb,
        ADD idempotency_key text, ADD source_record_id text, ADD last_error text;
      CREATE TABLE communities(id int,tenant_id int,name text);
      INSERT INTO communities VALUES(1,1,'枫桦景苑一期'),(2,1,'枫桦景苑二期');
      INSERT INTO parking_operations(tenant_id,database,status,expected,id,kind,payload,idempotency_key)
        VALUES(1,'deliyun','failed','{}',51,'update_garages','{"plate":"测试车"}','pms-test-1-deliyun'),
        (1,'parking1','failed','{}',52,'renew_vehicle','{"plate":"测试车"}','pms-renew-v1-test');
      CREATE TABLE business_transactions(tenant_id int, community_id int, service_type text, external_sync_status text, snapshot jsonb);
      INSERT INTO vehicle_intakes(id,tenant_id,community_id,status) VALUES(10,1,1,'waiting'),(11,1,2,'submitted'),(12,2,1,'waiting');
      INSERT INTO vehicle_intakes(id,tenant_id,community_id,status,created_at) VALUES(13,1,1,'waiting',now()-interval '25 hours');
      INSERT INTO business_transactions VALUES (1,1,'parking_monthly','awaiting_docs','{"intake":{"id":10}}'),
        (1,1,'parking_monthly','manual','{}'),(1,1,'parking_monthly','synced','{}'),(2,1,'parking_monthly','manual','{}');`);
    const service = Object.assign(Object.create(BusinessExecutionService.prototype), {
      txnRepo: { query: async (sql:string, params:unknown[]) => (await db.query(sql,params)).rows },
    });
    assert.deepEqual(await service.pendingCount(1, [1]), {count:4});
    assert.deepEqual(await service.pendingCount(1, null), {count:8});
    assert.deepEqual(await service.pendingCount(1, [1], {intakes:false,families:true,transactions:false,reviews:false}), {count:1});
    assert.deepEqual(await service.pendingCount(1, []), {count:0});
    await db.exec(`UPDATE vehicle_intakes SET log='[{"action":"重复车牌待作废","duplicateVersion":1}]' WHERE id=13`);
    assert.deepEqual(await service.pendingCount(1, [1]), {count:5});
    await db.exec("INSERT INTO business_transactions VALUES (1,1,'other','review','{}'),(1,1,'parking_monthly','review','{}')");
    assert.deepEqual(await service.pendingCount(1, [1]), {count:6});
  } finally { await db.close(); }
});

test('角标只合并当前用户能看的分组，设备和门禁仅业务用户可见', async () => {
  const user={id:7,tenantId:1} as any;
  const ctrl=Object.assign(new BusinessController({} as any,{pendingCount:async()=>({count:0})} as any,{} as any),{
    parkingRequests:{pendingCount:async(u:any,a:any)=>{assert.equal(u,user);assert.deepEqual(a.communityIds,[2]);return 2}},
    issuance:{pendingIssueCount:async()=>2, pendingDeviceCount:async()=>1},
  }) as any;
  for(const [key,total] of [['business',5],['family-cars',0],['app:approve-manager',2],['app:family-car-approve',0]] as const){
    assert.deepEqual(await ctrl.pendingCount(user,{communityIds:[2],pages:{[key]:{view:true}}}),{count:total});
  }
});

test('停车待办按本人、收费权限、所属办公室审批资格和租户小区筛选，与清单一致',async()=>{
  const db=new PGlite();
  try{
    await db.exec(`CREATE TABLE mis_parking_requests(id int,tenant_id int,community_id int,state text,created_by int);
      INSERT INTO mis_parking_requests VALUES (1,1,2,'ready',7),(2,1,2,'payment_review',8),(3,1,2,'review',7),
      (4,1,2,'synced',7),(5,2,2,'ready',7),(6,1,3,'ready',7),(7,1,2,'rejected',7);`);
    const svc=Object.assign(Object.create(ParkingRequestService.prototype),{
      db:{query:async(sql:string,params:any[])=> (await db.query(sql,params)).rows},reviewers:async()=>[9]});
    for(const [id,fees,total] of [[7,false,1],[7,true,2],[8,false,1],[9,false,3],[10,false,0]]){
      assert.equal(await svc.pendingCount({tenantId:1,id},{communityIds:[2],pages:{fees:{view:fees}}}),total);
    }
  }finally{await db.close()}
});

test('助手按心跳、启用状态和停车云连接计数，空小区范围不查门禁', async () => {
  const online={status:'online',enabled:true,lastSeenAt:new Date()};
  const cloud={configured:true,connected:false};
  const svc=Object.assign(Object.create(AccessCardIssuanceService.prototype),{
    agentRepo:{find:async()=>[online,{...online,enabled:false},{...online,lastSeenAt:null}]},
    deliyun:{status:async()=>cloud},
  });
  assert.equal(await svc.pendingDeviceCount({tenantId:1}),3);
  cloud.connected=true;
  assert.equal(await svc.pendingDeviceCount({tenantId:1}),2);
  assert.equal(await svc.pendingIssueCount({tenantId:1},{communityIds:[]}),0);
});
