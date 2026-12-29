import {ParkingQuoteChanged} from './mis-parking-generation';
import {DataSource} from 'typeorm';
import {BusinessTransaction} from '../../entities/business-transaction.entity';
import {MisPostingService} from './mis-posting.service';
import 'reflect-metadata';
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {PGlite} from '@electric-sql/pglite';
import {ParkingBindings1797300000000} from '../../migrations/1797300000000-ParkingBindings';
import {ParkingRequests1797300100000} from '../../migrations/1797300100000-ParkingRequests';
import {ParkingRequestService} from './mis-parking-request.service';
import {BaiwangInvoiceService} from './baiwang-invoice.service';
import {ensureInvoiceOrders} from '../../production-baiwang-invoice-migration';
import {setTimeout as delay} from 'node:timers/promises';
import {misParkingPeriod} from './mis-parking-period';

test('04普通与14调整实收月数均直接生成，保留日志、通知和实收后回读',async()=>{
 const db=new PGlite();
 const manager=(conn:any)=>({query:async(sql:string,args:any[]=[])=> (await conn.query(sql,args)).rows});
 const m=manager(db);
 const old={...process.env};
 const ds=new DataSource({type:'postgres',entities:[BusinessTransaction]});await(ds as any).buildMetadatas();
 // Single isolated PGlite session, leased per QueryRunner. No network/PostgreSQL connection is opened.
 let tail=Promise.resolve();const queries:string[]=[];
 const client={on(){},removeListener(){},query:async(sql:string,params:any[])=>{queries.push(sql);const r=await db.query(sql,params);return{...r,rowCount:r.affectedRows??r.rows.length}}};
 (ds.driver as any).master={connect(cb:any){const prior=tail;let release:()=>void;tail=new Promise<void>(r=>release=r);void prior.then(()=>cb(null,client,()=>release()))}};(ds as any).isInitialized=true;

 try{
  const migration=ds.createQueryRunner();
  try{await ensureInvoiceOrders(migration);await ensureInvoiceOrders(migration)}finally{await migration.release()}
  await new ParkingBindings1797300000000().up(m as any);await new ParkingRequests1797300100000().up(m as any);
  await db.exec(`CREATE TABLE communities(id int,tenant_id int,office_id int); INSERT INTO communities VALUES(5,1,11);
    CREATE TABLE parking_operations(id int,tenant_id int,database text,kind text,source_record_id text,status text,payload jsonb,result jsonb,updated_at timestamptz DEFAULT now());
    CREATE TABLE houses(id int,tenant_id int,building_id int,unit_id int,room_no text);
    ALTER TABLE houses ADD COLUMN full_address text, ADD COLUMN road_name text;
    CREATE TABLE users(id int,tenant_id int,house_id int,role text,status text,name text,phone text,contact_phones jsonb,phone_reverification_required boolean DEFAULT false);
    CREATE TABLE owner_property_links(tenant_id int,house_id int,owner_id int);
    CREATE TABLE buildings(id int,tenant_id int,lane text,building_no text);
    CREATE TABLE units(id int,tenant_id int,unit_no text);
    INSERT INTO houses(id,tenant_id,building_id,unit_id,room_no) VALUES(2,1,8,NULL,'403');INSERT INTO buildings VALUES(8,1,'5511','332');
    CREATE TABLE notifications(tenant_id int,receiver_id int,channel text,event_key text,title text,payload jsonb,status text);
    CREATE TABLE business_transactions(id serial PRIMARY KEY,tenant_id int NOT NULL,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(),created_by int,updated_by int,txn_no varchar(40) NOT NULL,service_type varchar(40) NOT NULL,status varchar(20) NOT NULL,rule_id int,community_id int,house_id int,owner_id int,target_type varchar(30),target_id int,quantity int,start_date date,end_date date,amount_cents int,payment_method varchar(30),external_sync_status varchar(20),invoice_status varchar(20),remark varchar(500),snapshot jsonb NOT NULL DEFAULT '{}',UNIQUE(tenant_id,txn_no));
    INSERT INTO mis_parking_bindings(tenant_id,house_id,registration_id,plate,operator_id) VALUES(1,2,'10','沪A12345',7),(1,2,'11','沪A12345',7);`);
  process.env.MIS_POSTING_MODE='on';process.env.MIS_PARKING_GENERATION_MODE='on';process.env.MIS_FEES_TENANT_ID='1';
  process.env.MIS_POSTING_MAPPING=JSON.stringify({tenants:{1:{collectors:{7:{id:'TEST',name:'测试'}},methods:{cash:{id:1,name:'现金'}}}}});
  const user:any={id:7,tenantId:1},access:any={scopeAll:true,pages:{fees:{view:true,edit:true}}};
  for(const feeCode of ['04','14'] as const){
    const special=feeCode==='14',reg=special?'11':'10',rate=special?6750:15000,office=special?'02':'01',garage=special?'002':'001';
    const decision=special?{kind:'adjusted' as const,paidMonths:7}:{kind:'ordinary' as const,firstCar:true};
    const period=misParkingPeriod('202701',12,decision);
    const inventory=period.chargeMonths.map((period,index)=>({period,action:'reuse',billId:String((special?200:100)+index),collectCents:rate}));
    const target=special?'2028-02-29':'2027-12-31';
    let retryRenew=0,fieldDownload='';
    let generated=0,renewed=0,verified=0,downloaded=0,changed=true;
    const bits=special?'0000000010101':'0000101';
    const service=new ParkingRequestService({...m,transaction:(fn:any)=>db.transaction(t=>fn(manager(t)))} as any,
      {parkingRegistrations:async()=>({communityId:5,firstPlate:'沪A12345',registrations:[{registrationId:reg,ownerId:'3',boundPlate:'沪A12345',officeCode:office,garageCode:garage}]}),
       previewParkingMonths:async()=>({inventory,end:'202712'})} as any,
      {generateParking:async(c:any)=>{assert.deepEqual(c.decision,decision);if(changed)throw new ParkingQuoteChanged('首月在预览后已缴费');generated++;return inventory;},inspect:async()=>{verified++;return {state:'synced'}}} as any,
      {userIdsWithPermission:async()=>[8],filterUsersCoveringOffice:async()=>new Map([[8,'office']])} as any,
      {createParkingQuery:async()=>({id:55}),getParkingQuery:async()=>({status:'completed',term:'沪A12345',completedAt:new Date('2026-12-29T01:18:01Z'),rows:[{database:special?'parking2':'parking1',fields:{P_Plate:'沪A12345',P_id:'42',End_Time:special&&renewed?target:'2026-12-31',P_Effective:bits,P_Download:fieldDownload,PmsMeta__DeviceRead:'v1',PmsMeta__Device9:'confirmed',PmsMeta__Device11:'confirmed',PmsMeta__Device13:'confirmed'}}]}),
       createParkingOperation:async(op:any)=>{assert.equal(op.payload.endDate,target);assert.equal(op.payload.startDate,undefined);if(op.kind==='download_vehicle'){if(downloaded)assert.equal(op.payload.selectiveDownload,true);assert.equal(op.payload.effective,bits);downloaded++;return {id:77+downloaded};}
         assert.equal(op.payload.amount,inventory.length*rate/100);renewed++;return {id:77};},
       resumeOriginalRenewal:async()=>{retryRenew++;return true},
       getParkingOperation:async(id:number)=>({id,status:(id===77&&!retryRenew)||id===78?'failed':'completed',sourceRecordId:'42',payload:{plate:'沪A12345'},result:{
         endDate:target,plate:'沪A12345',effective:bits,...(id>=78?{issueId:'42',verified:true,
         channelEvidenceVersion:1,deviceVerification:'confirmed',download:bits}:{})}})} as any);
    const dto={houseId:2,feeCode,registrationId:reg,plate:'沪A12345',first:'202701',months:12,...(special?{paidMonths:7}:{}),amountCents:inventory.length*rate,requestKey:crypto.randomUUID()};
    const expired=await service.submit({...dto,requestKey:crypto.randomUUID()},user,access);

    assert.equal((await service.visible(user,access,expired.id))[0].state,'quote_changed');
    assert.equal(generated,0);assert.equal(renewed,0);changed=false;
    const created=await service.submit(dto,user,access);
    const ready=created;
    assert.equal(ready.state,'ready');
    if(special){
      assert.equal(ready.pricing.kind,'adjusted');assert.equal(ready.pricing.paidMonths,7);
      assert.equal(ready.created_by,7);assert.equal(ready.decision_at,null);
      await assert.rejects(service.decide(ready.id,true,'',{...user,id:8},access));
      assert.equal((await service.submit(dto,user,access)).id,ready.id);
    }
    assert.equal(generated,1);assert.equal(renewed,0);
    const bills=inventory.map(b=>({id:b.billId,period:b.period,feeCode,amountCents:rate}));
    // 04 让 MIS 回执挂起；14 让百旺取号挂起。另一条链必须能先完成。
    let release!:()=>void, entered!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve});
    const started=new Promise<void>(resolve=>{entered=resolve});
    const wait=async()=>{entered();await gate};
    let writesConfirmed=0;
    const posting=new MisPostingService(ds.getRepository(BusinessTransaction),{postingContext:async()=>({houseId:2,communityId:5,address:'隔离地址',ownerId:'3',officeCodes:[office],bills})},{inspect:async()=>({state:writesConfirmed?'synced':'unpaid'}),post:async()=>{if(!special)await wait();writesConfirmed++;return {state:'synced'}}});
    const payment={houseId:2,billIds:bills.map(b=>b.id),amountCents:dto.amountCents,paymentMethod:'cash',confirmed:true,idempotencyKey:crypto.randomUUID()};
    const pre=await posting.preflight(payment,user,access);
    assert.ok('renewal' in pre);
    assert.equal(pre.renewal?.plate,'沪A12345');
    assert.equal(pre.renewal?.endDate,'2027-12-31');
    const dated={...payment,renewalKey:pre.renewal!.key,...(special?{renewalEndDate:target}:{})};
    await assert.rejects(posting.create({...dated,renewalEndDate:'2027-02-29'},user,access),/日期/);
    await assert.rejects(posting.create({...dated,renewalKey:'stale'},user,access),/变化/);
    const receipt=await posting.create(dated,user,access);
    await assert.rejects(posting.create({...dated,renewalEndDate:'2028-03-02'},user,access),/幂等/);
    assert.equal(renewed,0);
    assert.equal((await posting.create(dated,user,access)).id,receipt.id);
    const project=special?'车库管理费':'泊位费';
    const invoices=new BaiwangInvoiceService(null as any,{
      products:async()=>[{id:feeCode,spmc:project,spmcJc:'*现代服务*'+project,spbm:'3079900000000000000',rateBps:600}],
      settings:()=>({issuingEnabled:true,catalog:{[feeCode]:{spmc:project,spmcJc:'*现代服务*'+project,spbm:'3079900000000000000',rateBps:600}}}),
      seller:async()=>({xsfDz:'测试地址',xsfMc:'隔离销方',xsfNsrsbh:'SANDBOX',qyId:'t',sksbh:'t'}),
      orderId:async()=>{if(special)await wait();return 'order-'+feeCode},
      submit:async()=>{if(special)throw Error('模拟百旺失联');return {accepted:true}},
      result:async()=>({number:'990000000000000000'+feeCode,day:'2026-12-03'}),record:async()=>({})
    } as any,ds);
    const buyer={kind:'person' as const,name:'隔离房号'};
    const preview=await invoices.preview(receipt.id,buyer,user,access);
    assert.equal(preview.invoice.detailParam[0].spmcJc,'*现代服务*'+project);
    const issue=()=>invoices.confirm(receipt.id,buyer,preview.hash,user,access);
    const finishParking=async()=>{await posting.runOne(receipt.id);for(let i=0;i<4;i++)await service.sweep()};
    const first=special?issue():finishParking();
    try{
      await started;
      const other=special?finishParking():(async()=>{
        assert.equal((await issue()).state,'accepted');
        assert.equal((await invoices.reconcile(receipt.id,user,access)).state,'issued');
        assert.equal((await posting.detail(receipt.id,user,access)).externalSyncStatus,'mis_running');
      })();
      const timer=new AbortController();
      try{await Promise.race([other,delay(4000,null,{signal:timer.signal}).then(()=>{throw Error('外部请求占用了另一条办理链的数据库事务')})])}finally{timer.abort()}
    }finally{release();await first}
    if(special)assert.equal((await issue()).state,'review');
    const status=async()=>(await service.visible(user,access,ready.id))[0];
    const retry=(stage:string,token:string)=>service.retry(ready.id,user,access,{stage,token});
    const failed=await status();
    assert.equal(failed.failureStage,'renewal');assert.equal(failed.misStatus,'synced');assert.equal(failed.paidStatus,'paid');
    assert.equal(downloaded,0);
    await assert.rejects(retry('download',failed.retryToken));
    await assert.rejects(retry('renewal','stale'));
    const attempts=await Promise.allSettled([retry('renewal',failed.retryToken),retry('renewal',failed.retryToken)]);
    assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1);
    for(let i=0;i<5;i++)await service.sweep();
    const device=await status();
    const live=(await posting.detail(receipt.id,user,access)).parking[0];
    assert.equal(live.requestId,String(ready.id));assert.equal(live.failureStage,'download');assert.equal(live.renewedAt,device.renewedAt);
    assert.equal(device.failureStage,'download');assert.ok(device.renewedAt);assert.equal(downloaded,1);
    assert.equal(retryRenew,special?0:1);
    await assert.rejects(retry('renewal',failed.retryToken));
    await assert.rejects(retry('renewal',device.retryToken));
    await retry('download',device.retryToken);
    for(let i=0;i<4;i++)await service.sweep();
    const done=await status();
    assert.equal(done.state,'synced');assert.equal(done.renewedAt,device.renewedAt);
    assert.equal(retryRenew,special?0:1);assert.equal(downloaded,2);
    await assert.rejects(retry('download',device.retryToken));
    assert.equal(writesConfirmed,1);assert.equal(verified,1);assert.equal(renewed,1);assert.equal(downloaded,2);
    assert.equal((await service.visible(user,access,ready.id))[0].state,'synced');
    if(special){
      // 模拟同笔任务已完成、申请没有拿到任务编号。只有完整的同单回执可以自动归档。
      const [{txn_no}]=await m.query('SELECT txn_no FROM business_transactions WHERE id=$1',[receipt.id]);
      const payload={plate:dto.plate,endDate:target,businessTxnNo:txn_no};
      const proof={...payload,issueId:'42',effective:bits,verified:true};
      await m.query(`INSERT INTO parking_operations(id,tenant_id,database,kind,source_record_id,status,payload,result)
        VALUES(301,1,'parking2','renew_vehicle','42','completed',$1,$2),
              (302,1,'parking2','download_vehicle','42','completed',$1,$3)`,
        [payload,proof,{...proof,channelEvidenceVersion:1,download:bits,deviceVerification:'confirmed'}]);
      const reset=()=>m.query(`UPDATE mis_parking_requests SET state='paid',operation_id=NULL,parking_query_id=55,
        command=command-'renewed'-'downloadId'-'resumeAt'-'resumeStage'-'receiptReuse'-'externalRenewal' WHERE id=$1`,[ready.id]);
      fieldDownload='0'.repeat(bits.length);
      await reset();await service.sweep();
      assert.equal((await status()).state,'synced');
      assert.equal((await status()).externalRenewal.deviceConfirmed,false);
      fieldDownload=bits;
      await reset();await service.sweep();await service.sweep();
      assert.equal((await status()).state,'synced');
      const [log]=await m.query("SELECT command->'receiptReuse' proof FROM mis_parking_requests WHERE id=$1",[ready.id]);
      assert.equal(log.proof.downloadId,302);assert.equal(log.proof.operationId,301);
      assert.equal(renewed,1);assert.equal(downloaded,2);
      await m.query("UPDATE parking_operations SET payload=payload || '{\"businessTxnNo\":\"other\"}'::jsonb WHERE id=302");
      await reset();await service.sweep();
      const external=await status();
      assert.equal(external.state,'synced');assert.equal(external.operation_id,null);
      assert.equal(external.externalRenewal.actual,target);
      assert.equal(external.externalRenewal.deviceConfirmed,true);
      assert.equal(external.externalRenewal.checkedAt,'2026-12-29T01:18:01.000Z');
      assert.equal((await posting.detail(receipt.id,user,access)).parking[0].externalRenewal.actual,target);
      await reset();
      await m.query(`UPDATE mis_parking_requests SET state='payment_review',last_error='现场到期日 2027-12-31，未重复续期或缩短有效期',command=command||'{"failureStage":"renewal"}' WHERE id=$1`,[ready.id]);
      await service.sweep();
      assert.equal((await status()).state,'synced');
      assert.equal(renewed,1);assert.equal(downloaded,2);
      assert.equal((await service.visible(user,access,undefined,true)).some(r=>r.id===ready.id),false);
    }
  }
  // 既有账单和新生成的月账单都能按所选月份收费，不调用生成接口。
  for(const code of ['04','14']){
    const reg=code==='04'?'10':'11',garage=code==='04'?'001':'002';
    const bill={id:code==='04'?'650':'651',feeCode:code,period:'202901',amountCents:12500};
    if(code==='14')await m.query(`INSERT INTO mis_parking_requests(tenant_id,community_id,house_id,registration_id,fee_code,plate,first_month,last_month,
      request_key,created_by,state,command,bills) VALUES(1,5,2,'11','14','沪A12345','202901','202902',$1,7,'ready',$2,$3)`,
      [crypto.randomUUID(),JSON.stringify({database:'parking2',amountCents:25000,months:2,decision:{kind:'ordinary'}}),
       JSON.stringify([bill,{...bill,id:'652',period:'202902'}].map(b=>({action:'reuse',period:b.period,billId:b.id,collectCents:b.amountCents})))]);
    let bound:string|null=null;
    const svc=new MisPostingService(ds.getRepository(BusinessTransaction),{
      postingContext:async()=>({houseId:2,communityId:5,address:'隔离',ownerId:'3',officeCodes:['02'],registrationId:reg,bills:[bill]}),
      parkingRegistrations:async()=>({communityId:5,houseId:2,roomTerm:'',firstPlate:undefined,registrations:[{registrationId:reg,officeCode:'02',ownerId:'3',boundPlate:bound,garageCode:garage}]})
    },{inspect:async()=>({state:'unpaid'})});
    const base={houseId:2,billIds:[bill.id],amountCents:12500,paymentMethod:'cash',confirmed:true,idempotencyKey:crypto.randomUUID()};
    if(code==='04'){
      const unbound=await svc.preflight(base,user,access);
      assert.ok('parkingNotice' in unbound);
      assert.equal(unbound.renewal,undefined);
      assert.match(unbound.parkingNotice!,/只收款并销账/);
      await assert.rejects(svc.create({...base,renewalKey:'1'.repeat(64),renewalEndDate:'2029-02-15'},user,access),/变化/);
    }
    bound='沪A12345';
    const boundPreview=await svc.preflight(base,user,access);
    assert.ok('renewal' in boundPreview && boundPreview.renewal);
    const plan=boundPreview.renewal;
    assert.equal(plan.endDate,'2029-01-31');
    const cmd={...base,renewalKey:plan.key,renewalEndDate:'2029-03-18'};
    await assert.rejects(svc.create({...cmd,amountCents:1},user,access),/金额/);
    const paid=await svc.create(cmd,user,access);
    assert.equal((await svc.create(cmd,user,access)).id,paid.id);
    const links=await m.query('SELECT command,state,bills FROM mis_parking_requests WHERE posting_id=$1',[paid.id]);
    assert.equal(links.length,1);assert.equal(links[0].state,'paid');assert.equal(links[0].bills.length,1);
    assert.equal(links[0].command.renewal.endDate,'2029-03-18');assert.equal(links[0].command.amountCents,12500);
    if(code==='14')assert.equal((await m.query("SELECT bills FROM mis_parking_requests WHERE state='ready' AND registration_id='11'"))[0].bills[0].billId,'652');
  }
  const bills=Array.from({length:12},(_,i)=>({id:String(81000+i),feeCode:'01',period:'2026'+String(i+1).padStart(2,'0'),amountCents:250}));
  let propertyPosts=0;
  const posting=new MisPostingService(ds.getRepository(BusinessTransaction),{postingContext:async()=>({houseId:2,communityId:5,address:'隔离路5511弄332号403室',ownerId:'3',ownerName:'测试住户',officeCodes:['01'],bills})},{inspect:async()=>({state:propertyPosts?'synced':'unpaid'}),post:async()=>{propertyPosts++;return {state:'synced'}}});
  const payment={houseId:2,billIds:bills.map(b=>b.id),amountCents:3000,paymentMethod:'cash',confirmed:true,idempotencyKey:crypto.randomUUID()};
  const receipt=await posting.create(payment,user,access);
  assert.equal((await posting.create(payment,user,access)).id,receipt.id);
  let issuedCount=0;
  const invoices=new BaiwangInvoiceService(null as any,{
    products:async()=>[{id:'01',spmc:'物业管理费',spmcJc:'*测试*物业管理费',spbm:'1000000000000000000',rateBps:100}],
    enabled:async()=>true,settings:async()=>({issuingEnabled:true,catalog:{'01':{spmc:'物业管理费',spmcJc:'*测试*物业管理费',spbm:'1000000000000000000',rateBps:100}}}),
    seller:async()=>({xsfDz:'测试地址',xsfMc:'隔离销方',xsfNsrsbh:'SANDBOX',qyId:'t',sksbh:'t'}),orderId:async()=>'property12',
    submit:async()=>{issuedCount++;return {accepted:true}},result:async()=>({number:'99000000000000000001',day:'2026-12-03'}),record:async()=>({})
  } as any,ds);
  await Promise.all([posting.runOne(receipt.id),invoices.prepareAfterPayment(receipt.id,user,access)]);
  const preview=await invoices.defaults(receipt.id,user,access);
  assert.equal(issuedCount,0);assert.equal(preview.note,'202601-202612');assert.equal(preview.prepared.invoice.gmfMc,'隔离路5511弄332号403室 测试住户');assert.equal(Number(preview.prepared.invoice.jshj),30);
  const detail=await posting.detail(receipt.id,user,access);
  assert.equal(propertyPosts,1);assert.equal(detail.bills.length,12);assert.equal(detail.externalSyncStatus,'synced');assert.ok(detail.execution.startedAt&&detail.execution.finishedAt);
  await invoices.confirm(receipt.id,{kind:'person',name:preview.personTitle},preview.prepared.hash,user,access);
  await invoices.reconcile(receipt.id,user,access);
  const [history]=await m.query("SELECT submit_started_at,submit_finished_at,submit_outcome,state FROM baiwang_invoice_orders WHERE tenant_id=1 AND receipt_no=$1",['@cashier:'+receipt.id]);
  assert.equal(issuedCount,1);assert.equal(history.submit_outcome,'accepted');assert.equal(history.state,'issued');assert.ok(history.submit_started_at&&history.submit_finished_at);
  // One paid parking order, six matching bills. A lost MIS response must not create money or renewal work.
  const lines=Array.from({length:6},(_,i)=>({id:String(800+i),period:'20270'+(i+1),feeCode:'04',amountCents:15000}));
  const [original]=await m.query(`INSERT INTO business_transactions(tenant_id,community_id,house_id,created_by,txn_no,service_type,status,start_date,end_date,
    amount_cents,payment_method,external_sync_status,snapshot) VALUES(1,5,2,7,'PKTEST','parking_monthly','paid','2026-12-25','2027-06-30',
    90000,'cash','synced',$1) RETURNING id`,[JSON.stringify({parking:{plate:'沪A12345',systems:[{database:'parking2'}]},execution:{mode:'on'},
    collectionDate:'2026-12-27',estimate:{requiresReview:true},review:{decision:'approved',manualAmountCents:90000,endDate:'2027-06-30'}})]);
  const [req]=await m.query(`INSERT INTO mis_parking_requests(tenant_id,community_id,house_id,registration_id,fee_code,plate,first_month,last_month,
    request_key,created_by,state,command,bills) VALUES(1,5,2,'10','04','沪A12345','202701','202706',$1,7,'ready',$2,$3) RETURNING id`,
    [crypto.randomUUID(),JSON.stringify({database:'parking2',amountCents:90000,ownerId:'3',office:'01'}),
     JSON.stringify(lines.map(b=>({billId:b.id,action:'reuse',period:b.period,collectCents:b.amountCents})))]);
  let writes=0,externalPaid=true;
  const settle=new MisPostingService(ds.getRepository(BusinessTransaction),{postingContext:async()=>({houseId:2,communityId:5,address:'隔离地址',ownerId:'3',officeCodes:['01'],bills:lines})},
    {readParkingBills:async()=>lines.map((b,i)=>({...b,ownerId:'3',officeCode:'01',amount:150,paidAt:externalPaid&&i===0?'20261227':null})),
     inspect:async()=>({state:writes?'synced':'unpaid'}),post:async(c:any)=>{writes++;assert.equal(c.paidDate,'20261227');throw Error('lost response')}});
  const input={houseId:2,billIds:lines.map(b=>b.id),amountCents:90000,paymentMethod:'cash'};
  const settlement={...input,confirmed:true,original:original.id,requestId:String(req.id)};
  const before=await m.query('SELECT count(*) FROM business_transactions');
  await assert.rejects(settle.preflight(input,user,access),/有已缴或退款记录/);
  assert.equal(writes,0);
  externalPaid=false;
  assert.equal((await settle.preflight(input,user,access)).parking?.original,original.id);
  await assert.rejects(settle.preflight({...input,billIds:['800']},user,access),/全部账单/);
  await assert.rejects(settle.create({...input,confirmed:true,idempotencyKey:crypto.randomUUID()},user,access),/已有停车收款/);
  await assert.rejects(settle.settleParking(settlement,user,{...access,scopeAll:false,communityIds:[6]}),/范围/);
  await assert.rejects(settle.settleParking(settlement,user,access),/未确认一通/);
  assert.equal(writes,1);
  assert.ok((await settle.inspectParking(original.id,user,access)).synced);
  await assert.rejects(settle.settleParking(settlement,user,access),/已办结/);
  assert.equal(writes,1);
  assert.deepEqual(await m.query('SELECT count(*) FROM business_transactions'),before);
  assert.deepEqual(await m.query('SELECT state,posting_id,operation_id FROM mis_parking_requests WHERE id=$1',[req.id]),
    [{state:'synced',posting_id:original.id,operation_id:null}]);
  // 另一个已收原单。金额和收款人等一致，只缺旧系统三个编号才可跳过重复销账。
  const [old]=await m.query(`INSERT INTO business_transactions(tenant_id,community_id,house_id,created_by,txn_no,service_type,status,start_date,end_date,
    amount_cents,payment_method,external_sync_status,snapshot) SELECT tenant_id,community_id,house_id,created_by,'PKOLD',service_type,status,
    start_date,end_date,amount_cents,payment_method,external_sync_status,jsonb_set(snapshot-'parkingMis','{parking,plate}','"沪B12345"')
    FROM business_transactions WHERE id=$1 RETURNING id`,[original.id]);
  const [legacy]=await m.query(`INSERT INTO mis_parking_requests(tenant_id,community_id,house_id,registration_id,fee_code,plate,first_month,last_month,
    request_key,created_by,state,command,bills) SELECT tenant_id,community_id,house_id,'12',fee_code,'沪B12345',first_month,last_month,
    $1,created_by,'ready',command,bills FROM mis_parking_requests WHERE id=$2 RETURNING id`,[crypto.randomUUID(),req.id]);
  await m.query("INSERT INTO mis_parking_bindings(tenant_id,house_id,registration_id,plate,operator_id) VALUES(1,2,'12','沪B12345',7)");
  await m.query(`INSERT INTO parking_operations(id,tenant_id,database,kind,source_record_id,status,payload,result)
    VALUES(400,1,'parking2','renew_vehicle','43','completed','{"businessTxnNo":"PKOLD"}','{"plate":"沪B12345","verified":true,"endDate":"2027-06-30"}')`);
  let mismatch=true;
  const reader=new MisPostingService(ds.getRepository(BusinessTransaction),{} as any,{
    readParkingBills:async(c:any)=>lines.map(b=>({...b,ownerId:'3',officeCode:'01',amount:150,paidAt:'20261227',
      paymentMethod:c.paymentMethod,collectorName:mismatch?'不匹配':c.collectorName,collectorId:null,paymentMethodId:null,receiptNo:null})),
    post:async()=>{throw Error('不得写一通')}});
  const originalCount=await m.query('SELECT count(*) FROM business_transactions');
  await reader.reconcilePaidParking();
  assert.equal((await m.query('SELECT state FROM mis_parking_requests WHERE id=$1',[legacy.id]))[0].state,'ready');
  mismatch=false;await reader.reconcilePaidParking();await reader.reconcilePaidParking();
  const [closed]=await m.query("SELECT state,posting_id,command->'legacyReconciliation' audit FROM mis_parking_requests WHERE id=$1",[legacy.id]);
  assert.equal(closed.state,'synced');assert.equal(closed.posting_id,old.id);
  assert.equal(closed.audit.missing.length,3);
  assert.deepEqual(await m.query('SELECT count(*) FROM business_transactions'),originalCount);
  const alerts=await m.query('SELECT event_key FROM notifications');
  assert.ok(!alerts.some((r:any)=>r.event_key==='parking.review'));
  for(const name of ['parking.ready','parking.synced'])assert.ok(alerts.some((r:any)=>r.event_key===name));
 } finally{
  for(const key of ['MIS_POSTING_MODE','MIS_PARKING_GENERATION_MODE','MIS_FEES_TENANT_ID','MIS_POSTING_MAPPING'])
    if(old[key]===undefined)delete process.env[key];else process.env[key]=old[key];
  await db.close();
 }
});
