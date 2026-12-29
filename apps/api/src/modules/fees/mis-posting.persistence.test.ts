import { Hmpay1798400000000 } from '../../migrations/1798400000000-Hmpay';
import { sourceKey,targetHash } from './hmpay';
import 'reflect-metadata';import assert from 'node:assert/strict';import test from 'node:test';import {PGlite} from '@electric-sql/pglite';import {DataSource} from 'typeorm';
import {BusinessTransaction} from '../../entities/business-transaction.entity';import {MisPostingService} from './mis-posting.service';
for(const withHmpay of [false,true])test((withHmpay?'Hmpay: ':'Cash: ')+'real TypeORM Repository.save transaction, durable idempotency, cross-key bill exclusion and recovery with isolated PostgreSQL',async()=>{
 const db=new PGlite();const ds=new DataSource({type:'postgres',entities:[BusinessTransaction]});await(ds as any).buildMetadatas();
 // Single isolated PGlite session, leased per QueryRunner. No network/PostgreSQL connection is opened.
 let tail=Promise.resolve();const queries:string[]=[];
 const client={on(){},removeListener(){},query:async(sql:string,params:any[])=>{queries.push(sql);const r=await db.query(sql,params);return{...r,rowCount:r.affectedRows??r.rows.length}}};
 (ds.driver as any).master={connect(cb:any){const prior=tail;let release:()=>void;tail=new Promise<void>(r=>release=r);void prior.then(()=>cb(null,client,()=>release()))}};(ds as any).isInitialized=true;
 const old=[process.env.MIS_POSTING_MODE,process.env.MIS_POSTING_MAPPING,process.env.HMPAY_SOURCE];process.env.MIS_POSTING_MODE='on';process.env.MIS_POSTING_MAPPING=JSON.stringify({tenants:{'1':{collectors:{'7':{id:'SYNTHETIC',name:'隔离员工'}},methods:{cash:{id:1,name:'现金'},wechat:{id:2,name:'微信'}}}}});
 try{await db.exec(`CREATE TABLE business_transactions(id serial PRIMARY KEY,tenant_id int NOT NULL,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(),created_by int,updated_by int,txn_no varchar(40) NOT NULL,service_type varchar(40) NOT NULL,status varchar(20) NOT NULL,rule_id int,community_id int,house_id int,owner_id int,target_type varchar(30),target_id int,quantity int,start_date date,end_date date,amount_cents int,payment_method varchar(30),external_sync_status varchar(20),invoice_status varchar(20),remark varchar(500),snapshot jsonb NOT NULL DEFAULT '{}',UNIQUE(tenant_id,txn_no));`);
 const repo=ds.getRepository(BusinessTransaction),reader:any={postingContext:async()=>({houseId:11,communityId:10,address:'合成小区1号101室',ownerId:'900719925474099999',officeCodes:['01'],bills:[{id:'900719925474099991',feeCode:'01',period:'202601',amountCents:12345}]})};let writes=0,readsAfterCommit=0;const connector:any={inspect:async()=>{if(writes)readsAfterCommit++;return {state:writes?'synced':'unpaid'}},post:async()=>{writes++;return{state:'synced'}}};
 const service=new MisPostingService(repo,reader,connector),dto={houseId:11,billIds:['900719925474099991'],amountCents:12345,paymentMethod:'cash',confirmed:true,idempotencyKey:'123e4567-e89b-42d3-a456-426614174000'},user:any={id:7,tenantId:1},access:any={scopeAll:false,communityIds:[10]};
 const source={tenant:1,office:0,users:[7],merchant:'test',store:'store',terminal:'terminal',tokenHash:'a'.repeat(64)};
 process.env.HMPAY_SOURCE=JSON.stringify(source);
 await new Hmpay1798400000000().up({query:(sql:string)=>db.exec(sql)} as any);
 const hmpayId='223e4567-e89b-42d3-a456-426614174001',now=Date.now();
 await db.query('INSERT INTO hmpay_sessions VALUES ($1,$2,7,12345,$3,$3,$4,$5)',[hmpayId,sourceKey(source),now,'test-trx',targetHash(JSON.stringify(['mis',11,dto.billIds]))]);
 await db.query("INSERT INTO hmpay_feed VALUES ($1,$2,'ok',$3)",[sourceKey(source),now,JSON.stringify([{amount:12345,method:'wechat',paid:now,trx:'test-trx'}])]);
 if(withHmpay){
 await assert.rejects(()=>service.create({...dto,hmpayId},user,access),/河马付/);
 assert.equal(await repo.count(),0);
 Object.assign(dto,{hmpayId,paymentMethod:'wechat'});
 }
 const [a,b]=await Promise.all([service.create(dto,user,access),service.create(dto,user,access)]);assert.equal(a.id,b.id);assert.equal(await repo.count(),1);assert.equal(writes,0);
 const receipt=(await db.query<{txn_id:number|string;method:string}>('SELECT txn_id,method FROM hmpay_receipts')).rows;
 if(withHmpay){assert.equal(receipt.length,1);assert.equal(Number(receipt[0].txn_id),a.id);assert.equal(receipt[0].method,'wechat');}else assert.equal(receipt.length,0);
 const saved=await repo.findOneByOrFail({id:a.id});assert.equal(saved.status,'paid');assert.equal(saved.externalSyncStatus,'mis_queued');assert.equal((saved.snapshot.mis as any).command.ownerId,'900719925474099999');assert.equal(saved.amountCents,12345);assert.match((saved.snapshot.mis as any).command.receiptNo,/^PMS:[0-9A-Z]{1,7}$/);assert.equal((saved.snapshot.mis as any).command.receiptNo,(a.snapshot.mis as any).command.receiptNo);
 assert.equal((await service.detail(a.id,user,access)).amountCents,12345);await assert.rejects(()=>service.detail(a.id,{...user,tenantId:2},access),/不存在|范围/);await assert.rejects(()=>service.detail(a.id,user,{scopeAll:false,communityIds:[]} as any),/不存在|范围/);
 await assert.rejects(()=>service.create({...dto,idempotencyKey:'223e4567-e89b-42d3-a456-426614174000'},user,access),/已经登记/);assert.equal(await repo.count(),1);
 await Promise.all([service.runOne(a.id),service.runOne(a.id)]);assert.equal(writes,1);const after=await repo.findOneByOrFail({id:a.id});assert.equal(after.status,'paid');assert.equal(after.externalSyncStatus,'synced');
 assert.equal(readsAfterCommit,1);
 // 下一场景模拟超时后原凭证仍未缴。
 connector.inspect=async()=>({state:'unpaid'});
 await repo.query("UPDATE business_transactions SET external_sync_status='mis_running',updated_at='2000-01-01' WHERE id=$1",[a.id]);await service.sweep();assert.equal(writes,1);assert.equal((await repo.findOneByOrFail({id:a.id})).externalSyncStatus,'mis_manual');
 await service.retry(a.id,user,access);assert.equal((await repo.findOneByOrFail({id:a.id})).externalSyncStatus,'mis_queued');assert.equal(writes,1);
 // 已提交的原凭证经人工重试核实后，保留回查证据，不能仍显示前一次失败。
 await repo.query("UPDATE business_transactions SET external_sync_status='mis_manual' WHERE id=$1",[a.id]);
 connector.inspect=async()=>({state:'synced'});
 await service.retry(a.id,user,access);
 const recovered=await repo.findOneByOrFail({id:a.id});
 assert.equal(recovered.externalSyncStatus,'synced');
 assert.equal((recovered.snapshot.mis as any).result.state,'synced');
 assert.equal((recovered.snapshot.mis as any).action,'inspect');
 assert.equal(writes,1);
 // 20 个持续断线的旧凭证不能挡住新收款。
 await repo.query("UPDATE business_transactions SET external_sync_status='mis_unknown' WHERE id=$1",[a.id]);
 await repo.query(`INSERT INTO business_transactions(tenant_id,txn_no,service_type,status,amount_cents,external_sync_status,snapshot)
   SELECT 1,'queued-'||i,'mis_property','paid',12345,CASE WHEN i=20 THEN 'mis_queued' ELSE 'mis_unknown' END,snapshot
   FROM business_transactions CROSS JOIN generate_series(1,20) i WHERE id=$1`,[a.id]);
 connector.inspect=async()=>{throw Error('系统暂时断线')};
 await service.sweep();await service.sweep();
 assert.equal(writes,2);
 // 核验期间被退款的原单，不得因回查结果再次进入销账队列。
 await repo.query("UPDATE business_transactions SET external_sync_status='mis_manual' WHERE id=$1",[a.id]);
 connector.inspect=async()=>{
   await repo.query("UPDATE business_transactions SET status='refunded' WHERE id=$1",[a.id]);
   return {state:'unpaid'};
 };
 await service.retry(a.id,user,access);
 assert.equal((await repo.findOneByOrFail({id:a.id})).externalSyncStatus,'mis_manual');
 await assert.rejects(service.retry(a.id,user,access),/非已收款/);
 assert.ok(queries.some(q=>q.includes('pg_advisory_xact_lock')));assert.ok(queries.some(q=>q.startsWith('INSERT INTO "business_transactions"')));assert.ok(queries.some(q=>q==='COMMIT'));
 }finally{for(const[i,key]of ['MIS_POSTING_MODE','MIS_POSTING_MAPPING','HMPAY_SOURCE'].entries())old[i]===undefined?delete process.env[key]:process.env[key]=old[i];await db.close()}
});
