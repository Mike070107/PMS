import {cardMilestones,CardNode} from './record-card-progress';
import 'reflect-metadata';import assert from 'node:assert/strict';import test from 'node:test';import {PGlite} from '@electric-sql/pglite';import {DataSource} from 'typeorm';import {BusinessTransaction} from '../../entities/business-transaction.entity';import {BusinessLedgerService} from './business-ledger.service';
test('ledger uses SQL scope, whole-filter aggregates, stable 20/50/100 paging and Beijing collection dates',async()=>{
 const db=new PGlite(),ds=new DataSource({type:'postgres',entities:[BusinessTransaction]});await(ds as any).buildMetadatas();const real=ds.getRepository(BusinessTransaction),sqls:string[]=[];
 const wrap=(qb:any)=>{const clone=qb.clone.bind(qb);qb.clone=()=>wrap(clone());qb.getRawMany=async()=>{const[sql,params]=qb.getQueryAndParameters();sqls.push(sql);return(await db.query(sql,params)).rows};qb.getRawOne=async()=>(await qb.getRawMany())[0];return qb};const repo:any={manager:{connection:{query:async(sql:string,params:any[])=> (await db.query(sql,params)).rows}},createQueryBuilder:(alias:string)=>wrap(real.createQueryBuilder(alias))};
 try{await db.exec(`CREATE TABLE business_transactions(id int PRIMARY KEY,tenant_id int,community_id int,house_id int,created_by int,txn_no text,service_type text,status text,amount_cents int,payment_method text,external_sync_status text,created_at timestamptz,snapshot jsonb,quantity int,start_date date,end_date date,target_type text,target_id int);
 CREATE TABLE houses(id int,tenant_id int,building_id int,room_no text,shop_name text);CREATE TABLE buildings(id int,tenant_id int,community_id int,lane text,building_no text,road_name text);CREATE TABLE communities(id int,tenant_id int,name text);CREATE TABLE users(id int,tenant_id int,name text);INSERT INTO users VALUES(7,1,'Tester');
 INSERT INTO communities VALUES(10,1,'枫桦景苑二期');INSERT INTO buildings VALUES(8,1,10,'228','6','合成路');INSERT INTO houses VALUES(9,1,8,'502',NULL);
 INSERT INTO business_transactions SELECT n,1,10,NULL,7,'T'||n,'mis_property','paid',100,'cash','mis_queued','2026-11-06T01:00:00+08'::timestamptz,jsonb_build_object('house',jsonb_build_object('address',CASE WHEN n=1 THEN 'needle% road' ELSE '合成小区' END)),1 FROM generate_series(1,26)n;
 INSERT INTO business_transactions VALUES(100,1,20,NULL,7,'OUT','mis_property','paid',90000,'cash','synced','2026-11-06T01:00:00+08','{}',1),(101,2,10,NULL,7,'TENANT','mis_property','paid',90000,'cash','synced','2026-11-06T01:00:00+08','{}',1),(102,1,NULL,NULL,7,'NULL','mis_property','paid',90000,'cash','synced','2026-11-06T01:00:00+08','{}',1),(103,1,10,NULL,7,'PREVIOUS','mis_property','paid',90000,'cash','synced','2026-11-05T23:59:59+08','{}',1);`);
 const service=new BusinessLedgerService(repo),user:any={id:7,tenantId:1},access:any={scopeAll:false,communityIds:[10]},q={from:'2026-11-06',to:'2026-11-06'};
 await db.exec('UPDATE business_transactions SET house_id=9 WHERE id=1');assert.equal((await service.list({...q,q:'228/6/502'},user,access)).total,1,'复用全站地址识别，不按展示地址字符串猜匹配');
  await db.exec("CREATE TABLE baiwang_cashier_previews(tenant_id int,txn_id int,prepared_at timestamptz,failed_at timestamptz); CREATE TABLE baiwang_invoice_orders(tenant_id int,receipt_no text,state text,invoice_no text,submit_started_at timestamptz,submit_finished_at timestamptz,submit_outcome text,submit_reason text,updated_at timestamptz); INSERT INTO baiwang_invoice_orders(tenant_id,receipt_no,state,invoice_no) VALUES(1,'@cashier:1','issued','10000000000000000831'),(2,'@cashier:1','issued','20000000000000000831'),(1,'@cashier:2','review',NULL)");
  const issued=await service.list({...q,invoice:'issued',pageSize:10} as any,user,access);
  assert.equal(issued.total,1);assert.equal((issued.rows[0] as any).invoiceNumber,'10000000000000000831');
  assert.equal((await service.list({...q,invoice:'all',q:'10000000000000000831'} as any,user,access)).total,1);
  assert.equal((await service.list({...q,invoice:'issued',q:'20000000000000000831'} as any,user,access)).total,0);
 const second=await service.list({...q,page:2},user,access);assert.equal(second.total,26);assert.equal(second.pageSize,20);assert.equal(second.rows.length,6);assert.equal(second.summary.netCents,2600);assert.deepEqual(second.rows.map((r:any)=>r.id),[6,5,4,3,2,1]);
 assert.equal((second.summary as any).paidCount,26);assert.deepEqual((second.summary as any).byService,[{serviceType:'mis_property',paidCents:2600,paidCount:26}]);
 const large=await service.list({...q,pageSize:50},user,access);assert.equal(large.rows.length,26);const beyond=await service.list({...q,page:999},user,access);assert.equal(beyond.page,2);assert.equal(beyond.rows.length,6);
 assert.equal((await service.list({...q,q:'needle%'},user,access)).total,1);assert.equal((await service.list(q,user,{scopeAll:true} as any)).total,28);
 assert.equal((await service.list(q,user,{scopeAll:false,communityIds:[]} as any)).total,0);await assert.rejects(()=>service.list(q,user),/授权/);await assert.rejects(()=>service.list({...q,pageSize:500},user,access),/分页/);await assert.rejects(()=>service.list({...q,communityId:20},user,access),/范围/);
 assert.ok(sqls.some(s=>/LIMIT 20/.test(s)));assert.ok(sqls.some(s=>/SUM/.test(s)&&!/LIMIT/.test(s)));
 // 停车续期明细：plateNo/原到期/新到期/操作人/收款方式中文；单 SQL 返回 snapshot，不额外查库
 await db.query(`INSERT INTO business_transactions(id,tenant_id,community_id,house_id,created_by,txn_no,service_type,status,amount_cents,payment_method,external_sync_status,created_at,snapshot,quantity,start_date,end_date) VALUES(200,1,10,NULL,7,'PKT','parking_monthly','paid',150000,'wechat','synced','2026-11-06T09:30:00+08',$1,12,'2026-11-01','2027-10-30')`,[JSON.stringify({parking:{plate:'TEST123',systems:[{label:'P1',previousEndDate:'2026-10-31'},{label:'P2',previousEndDate:'2026-11-30'}]},vehicle:{plateNo:'TEST123',validUntil:'2027-10-30'},estimate:{startDate:'2026-11-01',endDate:'2027-10-30',vehicleClass:'住户车-1'},ruleName:'住户车-1'})]);
 const parking:any=(await service.list({...q,serviceType:'parking_monthly'},user,access)).rows[0];
 assert.equal(parking.detail.plateNo,'TEST123');
 assert.equal(parking.detail.periodFrom,'2026-10-31','原到期日取多系统最早值');
 assert.equal(parking.detail.periodTo,'2027-10-30');
 assert.equal(parking.detail.operatorName,'Tester');
 assert.equal(parking.detail.paymentMethod,'微信');
 await db.exec(`INSERT INTO business_transactions VALUES
  (202,1,10,NULL,7,'PK-BACK','parking_monthly','paid',45000,'cash','synced','2026-11-07T09:30:00+08',
   '{"collectionDate":"2026-11-05"}',3,'2026-11-01','2027-01-30');`);
 const backdated=await service.list({from:'2026-11-05',to:'2026-11-05',serviceType:'parking_monthly'},user,access);
 assert.equal(backdated.summary.paidCents,45000);
 assert.equal(backdated.rows[0].collectionDate,'2026-11-05');
 assert.equal(new Date(backdated.rows[0].createdAt).toISOString(),'2026-11-07T01:30:00.000Z');
 assert.equal((await service.list({from:'2026-11-07',to:'2026-11-07',serviceType:'parking_monthly'},user,access)).total,0);
 await db.exec('DELETE FROM business_transactions WHERE id=202');
 assert.equal(parking.detail.serviceType,'停车续期');
 assert.equal(parking.detail.amountCents,150000);
 assert.equal(parking.detail.extra.parkingSystems.length,2);
 assert.equal(parking.detail.extra.vehicleClass,'住户车-1');
 // 同名车库按精确步骤key匹配；总synced不推定每步成功。
 await db.query(`UPDATE business_transactions SET snapshot=$1 WHERE id=200`,[JSON.stringify({parking:{plate:'TEST123',systems:[{kind:'local',database:'parking1',sourceRecordId:'1',label:'同名车库',previousEndDate:'2026-10-31'},{kind:'local',database:'parking2',sourceRecordId:'2',label:'同名车库',previousEndDate:'2026-11-30'}]},estimate:{endDate:'2027-10-31'},execution:{finishedAt:'2026-11-06T02:00:00Z',steps:[{key:'local:parking2:2',label:'同名车库',kind:'local',status:'waiting',operationId:72,note:'等待现场助手'},{key:'local:parking1:1',label:'同名车库',kind:'local',status:'done',operationId:71,note:'到期日已是目标'}]}})]);
 const detailed:any=(await service.list({...q,serviceType:'parking_monthly'},user,access)).rows[0];
 assert.equal(detailed.detail.parkingOperations[0].operationId,71);
 assert.equal(detailed.detail.parkingOperations[0].status,'done');
 assert.equal(detailed.detail.parkingOperations[1].operationId,72);
 assert.equal(detailed.detail.parkingOperations[1].status,'waiting');
 assert.equal(detailed.detail.parkingOperations[1].previousEndDate,'2026-11-30');
 assert.equal(detailed.detail.parkingOperations[0].targetEndDate,'2027-10-30');
 assert.equal(detailed.detail.execution.finishedAt,'2026-11-06T02:00:00.000Z');
 assert.ok(!('finishedAt' in detailed.detail.parkingOperations[0]));
 assert.ok(sqls.some(s=>/end_date::text/.test(s)),'数据库日期直接返回文本，不转UTC导致日期前移');
 await db.query(`UPDATE business_transactions SET snapshot=$1 WHERE id=200`,[JSON.stringify({parking:{plate:'TEST123',newVehicle:true},execution:{manualDone:{at:'2026-11-06T03:00:00Z',by:7,note:'人工核查登记'},steps:[{key:'registration:check',label:'一期、二期车牌查重',kind:'local',status:'waiting',note:'尚未新增'},{key:'registration:parking1',label:'一期地面',kind:'local',status:'manual',operationId:88,note:'设备确认缺失'}]}})]);
 const registration:any=(await service.list({...q,serviceType:'parking_monthly'},user,access)).rows[0];
 assert.equal(registration.detail.parkingOperations[0].action,'check');
 assert.equal(registration.detail.parkingOperations[1].action,'register');
 assert.equal(registration.detail.execution.manualDone.note,'人工核查登记');
 assert.equal(registration.detail.execution.status,'synced');
 await db.query(`UPDATE business_transactions SET snapshot=$1 WHERE id=200`,[JSON.stringify({parking:{systems:[{label:'旧登记',database:'parking1',sourceRecordId:'7'}]}})]);
 const legacy:any=(await service.list({...q,serviceType:'parking_monthly'},user,access)).rows[0];
 assert.equal(legacy.detail.parkingOperations[0].status,'unrecorded');
 await db.query(`UPDATE business_transactions SET snapshot=$1 WHERE id=200`,[JSON.stringify({parking:{},execution:{target:'deliyun:枫桦景苑',operationId:99,planned:{previousEndDate:'2026-10-01',endDate:'2027-10-30'},finishedAt:'2026-11-06T03:00:00Z'}})]);
 const cloudLegacy:any=(await service.list({...q,serviceType:'parking_monthly'},user,access)).rows[0];
 assert.equal(cloudLegacy.detail.parkingOperations[0].plannedPreviousEndDate,'2026-10-01');
 assert.equal(cloudLegacy.detail.parkingOperations[0].previousEndDate,null,'执行计划不得冒充收款时快照');
 assert.equal(cloudLegacy.detail.parkingOperations[0].plannedTargetEndDate,'2027-10-30');
 assert.equal(cloudLegacy.detail.execution.operationId,99);
 await db.query(`UPDATE business_transactions SET snapshot=$1 WHERE id=200`,[JSON.stringify({parking:{systems:[null,false,'bad',{label:'不完整旧快照'}]},execution:{steps:[null,false,'bad']}})]);
 const partial:any=(await service.list({...q,serviceType:'parking_monthly'},user,access)).rows[0];
 assert.equal(partial.detail.parkingOperations.length,1);
 assert.equal(partial.detail.parkingOperations[0].status,'unrecorded');
 // 门禁卡收费单：办理记录详情带出真实发卡批次时间线（节点时间与成败）。
 await db.exec(`CREATE TABLE access_card_issue_batches(id int,tenant_id int,project_phase text,workstation_id text,target_building_ids jsonb,address_snapshot text);
  CREATE TABLE access_card_issue_items(id int,tenant_id int,batch_id int,sequence int,card_completed_at timestamptz,legacy_synced_at timestamptz,access_completed_at timestamptz,controller_results jsonb,ic_card_no text,legacy_house_sequence int);
  CREATE TABLE access_card_agents(tenant_id int,kind text,agent_key text,name text);
  CREATE TABLE local_integrations(tenant_id int,key text,name text);
  CREATE TABLE local_integration_tasks(tenant_id int,issuance_item_id int,integration_key text,status text,completed_at timestamptz,operation text);
  INSERT INTO access_card_issue_batches VALUES(501,1,'phase2',NULL,'[]');
  INSERT INTO access_card_issue_items VALUES(1,1,501,1,NULL,'2026-11-06T09:06:00+08',NULL,'[]'),(2,1,501,2,NULL,NULL,NULL,'[]');
  INSERT INTO local_integrations VALUES(1,'local-test','二号收银电脑');
  INSERT INTO local_integration_tasks VALUES(1,2,'local-test','succeeded','2026-11-06T09:04:00+08','card.write'),(1,2,'local-test','succeeded','2026-11-06T09:03:01+08','card.inspect');
  CREATE TABLE access_card_issue_events(id int, tenant_id int, batch_id int, item_id int, step text, status text, message text, detail jsonb, created_at timestamptz);
  INSERT INTO access_card_issue_events VALUES
   (1,1,501,NULL,'created','succeeded','已创建发卡任务：2 张','{}','2026-11-06T09:00:00+08'),
   (2,1,501,1,'card_write','succeeded','实卡写入并逐块回读通过','{"stationName":"一号收银电脑"}','2026-11-06T09:05:00+08'),
   (3,1,501,1,'access_grant','waiting','门禁主板离线，系统每小时自动重试下发','{"controllerResults":[{"buildingNo":"18","status":"controller_uploaded"},{"buildingNo":"19","status":"controller_failed","accessDatabaseWritten":true}]}','2026-11-06T09:10:00+08');`);
 await db.query(`INSERT INTO business_transactions(id,tenant_id,community_id,house_id,created_by,txn_no,service_type,status,amount_cents,payment_method,external_sync_status,created_at,snapshot,quantity,start_date,end_date)
  VALUES(300,1,10,NULL,7,'CARD','access_card','paid',2000,'cash','synced','2026-11-06T09:00:00+08',$1,2,NULL,NULL)`,
  [JSON.stringify({ cardIssue: { batchId: 501, quantity: 2, error: null } })]);
 repo.manager.getRepository=()=>({find:async({where}:any)=>(await db.query(
  `SELECT id, tenant_id AS "tenantId", batch_id AS "batchId", item_id AS "itemId", step, status, message, detail, created_at AS "createdAt"
   FROM access_card_issue_events WHERE tenant_id=$1 AND batch_id=ANY($2::int[]) ORDER BY created_at,id`,
  [where.tenantId,where.batchId.value])).rows});
 const cardRow:any=(await service.list({...q,serviceType:'access_card'},user,access)).rows[0];
 assert.equal(cardRow.detail.cardIssue.batchId,501);
 assert.equal(cardRow.detail.cardIssue.quantity,2);
 assert.deepEqual(cardRow.detail.cardIssue.events.map((event:any)=>event.step),['access_grant','access_db','legacy_sync','card_write','card_write','card_inspect','created']);
 assert.equal(cardRow.detail.cardIssue.events[0].status,'waiting');
 assert.match(String(cardRow.detail.cardIssue.events[0].message),/每小时自动重试/);
 assert.equal(cardRow.detail.cardIssue.events[3].station,'一号收银电脑');assert.equal(cardRow.detail.cardIssue.events[4].station,'二号收银电脑');
 assert.deepEqual(cardRow.detail.cardIssue.events[0].buildings.map((b:any)=>[b.name,b.status,b.databaseWritten]),[['18','controller_uploaded',false],['19','controller_failed',true]]);
 await db.exec(`ALTER TABLE access_card_issue_batches ADD COLUMN created_at timestamptz, ADD COLUMN created_by int, ADD COLUMN house_id int, ADD COLUMN community_id int, ADD COLUMN legacy_room_key text, ADD COLUMN quantity int, ADD COLUMN status text;


 UPDATE access_card_issue_batches SET created_at='2026-11-06T08:00:00+08',quantity=1,community_id=10,status='processing';
 INSERT INTO access_card_issue_batches(id,tenant_id,community_id,house_id,created_by,created_at,address_snapshot,legacy_room_key,quantity,status,target_building_ids) VALUES
 (502,1,10,9,7,'2026-11-06T10:00:00+08','228/26/1103','228/26/1103',1,'processing','[]'),
 (503,1,20,9,7,'2026-11-06T10:00:00+08','其他小区','',1,'processing','[]'),
 (504,2,10,9,7,'2026-11-06T10:00:00+08','其他租户','',1,'processing','[]');
 INSERT INTO access_card_issue_events VALUES (4,1,502,NULL,'created','succeeded','独立发卡','{}','2026-11-06T10:00:00+08');
 INSERT INTO access_card_issue_items(id,tenant_id,batch_id,sequence,ic_card_no) VALUES(3,1,502,1,'7070EE94');`);
 const standaloneQuery = {...q,serviceType:'access_card',includeOperations:1};
 const withStandalone = await service.list(standaloneQuery,user,access);
 assert.equal(withStandalone.total,2,'同一收费批次只显示一次，单独发卡也能查到');
 const standalone:any=withStandalone.rows[0];
 assert.equal(standalone.standaloneCard,true);
 assert.equal(standalone.detail.cardIssue.batchId,502);
 assert.equal(standalone.detail.cardIssue.events[0].status,'succeeded');
 assert.equal(withStandalone.summary.paidCount,1);
 await db.exec("UPDATE business_transactions SET target_type='access_card_batch',target_id=501,snapshot='{}' WHERE id=300");
 const linked=await service.list(standaloneQuery,user,access);
 assert.equal(linked.total,2);
 assert.equal((linked.rows.find((r:any)=>r.id===300) as any).detail.cardIssue.batchId,501);
 assert.equal((await service.list({...standaloneQuery,q:'7070EE94'},user,access)).total,1);
 assert.equal((await service.list({...standaloneQuery,q:'228/26/1103'},user,access)).total,1);
 // Persist the locked reversal with the real ledger SQL and verify net totals after re-reading.
 await db.exec('CREATE TABLE reversal_test_audit (original_id int, reversal_no text, reason text)');
 let auditFails=true;
 repo.manager.transaction=(run:any)=>db.transaction(async tx=>{
  const journal={
   findOne:async({where,lock}:any)=>{
    assert.equal(lock.mode,'pessimistic_write');
    const [row]=(await tx.query<any>(`SELECT id, tenant_id AS "tenantId", community_id AS "communityId", house_id AS "houseId",
      txn_no AS "txnNo", service_type AS "serviceType", amount_cents AS "amountCents", status,
      start_date::text AS "startDate", end_date::text AS "endDate", payment_method AS "paymentMethod",
      external_sync_status AS "externalSyncStatus", snapshot, quantity FROM business_transactions
      WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,[where.id,where.tenantId])).rows;
    return row;
   },
   create:(row:any)=>row,
   save:async(row:any)=>{
    if(row.id){
     await tx.query('UPDATE business_transactions SET snapshot=$1 WHERE id=$2',[row.snapshot,row.id]);
     return row;
    }
    await tx.query(`INSERT INTO business_transactions(id,txn_no,tenant_id,community_id,house_id,created_by,service_type,
      status,amount_cents,payment_method,external_sync_status,created_at,snapshot,quantity,start_date,end_date)
      VALUES(201,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'2026-11-07T09:00:00+08',$11,$12,$13,$14)`,
      [row.txnNo,row.tenantId,row.communityId,row.houseId,row.createdBy,row.serviceType,row.status,row.amountCents,
       row.paymentMethod,row.externalSyncStatus,row.snapshot,row.quantity,row.startDate,row.endDate]);
    return {...row,id:201};
   },
  };
  return run({getRepository:()=>journal,create:(_entity:any,row:any)=>row,save:async(_entity:any,row:any)=>{
   if(auditFails)throw Error('模拟审计写入失败');
   await tx.query('INSERT INTO reversal_test_audit VALUES($1,$2,$3)',[row.transactionId,row.detail.reversalTxnNo,row.detail.reason]);
  }});
 });
 await assert.rejects(service.reverseParkingPayment(200,'重复登记',user,{scopeAll:false,communityIds:[20]} as any),/范围/);
 await assert.rejects(service.reverseParkingPayment(200,'重复登记',{...user,tenantId:2},access),/范围/);
 await assert.rejects(service.reverseParkingPayment(200,'   ',user,access),/红冲原因/);
 await db.exec("UPDATE business_transactions SET external_sync_status='running' WHERE id=200");
 await assert.rejects(service.reverseParkingPayment(200,'重复登记',user,access),/仅可红冲/);
 await db.exec("UPDATE business_transactions SET external_sync_status='synced' WHERE id=200");
 await assert.rejects(service.reverseParkingPayment(200,'重复登记',user,access),/模拟审计写入失败/);
 assert.equal((await service.list({serviceType:'parking_monthly'},user,access)).total,1,'审计失败整个事务回滚');
 auditFails=false;
 const reversed=await service.reverseParkingPayment(200,'确认重复登记',user,access);
 assert.deepEqual(reversed,{reversalTxnNo:'PKR-200',amountCents:-150000});
 assert.deepEqual(await service.reverseParkingPayment(200,'继续重试',user,access),reversed);
 const both=await service.list({q:'PKT',serviceType:'parking_monthly'},user,access);
 assert.equal(both.total,2);
 assert.equal(both.summary.netCents,0);
 assert.equal(both.rows[0].reversal.originalTxnNo,'PKT');
 assert.equal(both.rows[1].reversedByTxnNo,'PKR-200');
 assert.equal(both.rows[1].externalSyncStatus,'synced');
 assert.equal(both.rows[1].detail.periodTo,'2027-10-30');
 assert.equal(both.rows[1].canReverse,false);
 assert.equal((await service.list({...q,serviceType:'parking_monthly'},user,access)).summary.netCents,150000);
 assert.equal((await service.list({from:'2026-11-07',to:'2026-11-07',serviceType:'parking_monthly'},user,access)).summary.netCents,-150000);
 assert.deepEqual((await db.query('SELECT * FROM reversal_test_audit')).rows,[{original_id:200,reversal_no:'PKR-200',reason:'确认重复登记'}]);
 await db.exec(`CREATE TABLE parking_operations(id int,tenant_id int,kind text,database text,idempotency_key text,source_record_id text,payload jsonb,result jsonb,status text,created_by int,requested_at timestamptz,completed_at timestamptz,last_error text);
 CREATE TABLE parking_history(id int,tenant_id int,event_type text,source text,database text,source_record_id text,plate_before text,plate_after text,operator_user_id int,occurred_at timestamptz);
 INSERT INTO parking_operations VALUES(294,1,'delete_vehicle','parking2','manual','12','{"plate":"TEST123","refund":0}', '{"verified":true,"remaining":0}','completed',7,'2026-11-07T03:00Z','2026-11-07T03:00Z',NULL);`);
 await db.query(`UPDATE business_transactions SET snapshot=snapshot||$1::jsonb WHERE id=200`,[JSON.stringify({
  vehicle:{plateNo:'TEST123'},propertySpaces:[{garage:'main',spaceNo:'39'}],quote:{unitPriceCents:6750,quantity:2,standardAmountCents:13500},
  review:{manualAmountCents:0,reason:'对齐到月底',requestedBy:7,decidedBy:7,decision:'approved'}
 })]);
 const timeline = await service.list({includeOperations:1,q:'TEST123'},user,{...access,scopeAll:true});
 const deleted=timeline.rows.find((r:any)=>r.operation?.kind==='delete_vehicle');
 assert.equal(deleted?.operation.taskId,294);
 assert.equal(deleted?.canReverse,false);
 const original=timeline.rows.find((r:any)=>r.id===200);
 assert.equal(original?.detail.extra.spaceNo,'大车库 39号');
 assert.equal(original?.detail.manualPricing.approvedAmount,0);
 assert.equal(original?.detail.extra.standardAmountCents,13500);
 assert.equal(original?.detail.manualPricing.decidedBy,'账号 #7');
 const paymentsOnly=await service.list({q:'TEST123'},user,{...access,scopeAll:true});
 assert.equal(timeline.total,paymentsOnly.total+1);
 assert.deepEqual(timeline.summary,paymentsOnly.summary);

 assert.ok(!((await service.list({includeOperations:1,q:'TEST123'},user,access)).rows.some((r:any)=>r.operation)),'无可靠小区归属时不泄露独立任务');
 await db.exec(`INSERT INTO parking_history VALUES
 (485,1,'vehicle_deleted','pms','parking2','12','TEST123','TEST123',7,'2026-11-07T03:00Z'),
 (501,1,'plate_change','pms','parking2','88','沪A12345','沪A23456',7,'2026-11-06T01:00Z'),
 (502,1,'vehicle_deleted','pms','parking2','88','沪A23456','沪A23456',7,'2026-11-07T04:00Z');
 UPDATE business_transactions SET snapshot=jsonb_set(snapshot,'{parking}','{"plate":"沪A12345","systems":[{"database":"parking2","sourceRecordId":"88"}]}') WHERE id=200;
 INSERT INTO parking_operations VALUES(900,1,'download_vehicle','parking2','biz:PKT:register-download:parking2','88','{"plate":"沪A12345"}','{"deviceVerification":"confirmed"}','completed',7,now(),now(),null);`);
 const full=await service.list({includeOperations:1,q:'沪A23456'},user,{...access,scopeAll:true});
 assert.ok(full.rows.some((r:any)=>r.operation?.historyId===502),'无原任务的历史注销也可查到');
 const oldPayment=full.rows.find((r:any)=>r.id===200);
 assert.ok(oldPayment,'用新车牌可查到同一旧库登记的原收款');
 assert.deepEqual(oldPayment.detail.tasks.map((t:any)=>t.taskId),[900],'按业务键关联的设备任务仅挂在原单');
 assert.ok(!full.rows.some((r:any)=>r.operation?.taskId===900));
 const dedup=await service.list({includeOperations:1,q:'TEST123'},user,{...access,scopeAll:true});
 assert.equal(dedup.rows.filter((r:any)=>r.operation?.kind==='delete_vehicle').length,1,'注销回执及同一次PMS变更历史只显示一次');
 // 收费记录筛选不应丢失关联的续期与下发任务，也不能按车牌猜测关联。
 await db.exec(`CREATE TABLE mis_parking_requests(id int,tenant_id int,posting_id int,state text,plate text,last_error text,updated_at timestamptz);
 INSERT INTO mis_parking_requests VALUES(1,1,1,'synced','TEST123',NULL,now()),(2,2,1,'synced','OTHER',NULL,now());
 ALTER TABLE mis_parking_requests ADD COLUMN command jsonb DEFAULT '{}';
 CREATE TABLE invoice_print_receipts(tenant_id int,txn_id int,invoice_no text,kind text,state text,job int,requested_at timestamptz,received_at timestamptz);
 INSERT INTO invoice_print_receipts VALUES (1,1,'10000000000000000831','print','sent',42,now(),now()),(2,1,'10000000000000000831','print','sent',99,now(),now());
 UPDATE business_transactions SET service_type='mis_berth' WHERE id=1;
 INSERT INTO parking_operations VALUES
 (901,1,'renew_vehicle','parking2','mis-parking:1:21','88','{"businessTxnNo":"T1"}','{}','completed',7,'2026-11-07T05:00Z','2026-11-07T05:01Z',NULL),
 (902,1,'download_vehicle','parking2','mis-parking:21:download:first','88','{"businessTxnNo":"T1"}','{}','pending',7,'2026-11-07T05:02Z',NULL,NULL),
 (903,2,'renew_vehicle','parking2','mis-parking:2:21','88','{"businessTxnNo":"T1"}','{}','completed',7,now(),now(),null);`);
 const filtered=await service.list({includeOperations:1,serviceType:'mis_berth',invoice:'all'},user,access);
 const proof=(filtered.rows[0] as any).detail;
 assert.equal(proof.parking.length,1);assert.ok(proof.parking[0].receivedAt);
 assert.deepEqual(proof.prints.map((p:any)=>p.job),[42]);
 const parkingTasks=filtered.rows.find((r:any)=>r.id===1).detail.tasks;
 assert.deepEqual(parkingTasks?.map((t:any)=>t.taskId),[902,901]);
 assert.equal(new Date(parkingTasks[0].requestedAt).toISOString(),'2026-11-07T05:02:00.000Z');
 assert.equal(parkingTasks[0].completedAt,null);
 assert.equal(new Date(parkingTasks[1].completedAt).toISOString(),'2026-11-07T05:01:00.000Z');
 }finally{await db.close()}
});

test('多栋下发重试时保留已成功楼栋，恢复后清除旧失败和重试提示',()=>{
 const success={name:'18',status:'controller_uploaded',databaseWritten:true};
 const failed={name:'19',status:'controller_failed',databaseWritten:true};
 const grant:CardNode={at:new Date(100),sequence:1,step:'access_grant',status:'failed',message:'主板离线',station:null,buildings:[success,failed]};
 const retry:CardNode={...grant,at:new Date(200),step:'access_retry_auto',status:'waiting',buildings:[]};
 const pending=cardMilestones([retry,grant]);
 assert.deepEqual(pending.map(n=>n.step),['access_retry_auto','access_grant']);
 assert.deepEqual(pending[1].buildings,[success]);
 const done={...grant,at:new Date(300),status:'succeeded',message:'已完成',buildings:[{...success,name:'19'}]};
 const final=cardMilestones([grant,retry,done]);
 assert.deepEqual(final.flatMap(n=>n.buildings.map(b=>b.name)),['19','18']);
 assert.ok(final.every(n=>n.status==='succeeded'&&!n.message?.includes('离线')));
});

test('回读失败后出现二次验卡或换卡记录，保留原回读时间和核对提示，已确认写卡的除外',()=>{
 const error:CardNode={at:new Date(100),sequence:1,step:'card_write',status:'waiting',message:'大铁门授权回读校验失败',station:null,buildings:[]};
 const later={...error,at:new Date(200),status:'failed',message:'非枫桦景苑卡或卡片损坏，已停止写入'};
 const retry={...later,at:new Date(300),step:'card_retry',status:'started',message:'重新验卡'};
 assert.match(cardMilestones([{...later,observedIcCardNo:'0936D803'}])[0].message!,/0936D803.*换卡/);
 assert.match(cardMilestones([{...later,observedIcCardNo:null}])[0].message!,/未读到卡号/);
 const nodes=cardMilestones([later,error,retry,{...later,sequence:2}]);
 assert.equal(nodes.length,2);
 const first=nodes.find(n=>n.sequence===1)!;
 assert.equal(first.at,error.at);assert.equal(first.status,'failed');
 assert.match(first.message!,/回读校验失败.*核对原卡/);
 assert.match(nodes.find(n=>n.sequence===2)!.message!,/换卡/);
 const success={...later,at:new Date(400),status:'succeeded',message:'回读通过'};
 assert.deepEqual(cardMilestones([error,later,success]),[success]);
});
