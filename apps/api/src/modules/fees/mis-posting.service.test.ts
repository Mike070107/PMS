import 'reflect-metadata';import assert from 'node:assert/strict';import test from 'node:test';import {MisPostingService} from './mis-posting.service';
const mapping=JSON.stringify({tenants:{'1':{collectors:{'7':{id:'SYNTHETIC',name:'隔离员工'}},methods:{cash:{id:1,name:'现金'}}}}});
function fixture(){const stored:any[]=[];const source={postingContext:async()=>({houseId:11,communityId:10,address:'隔离小区1号101室',ownerId:'900719925474099999',officeCodes:['01'],bills:[{id:'900719925474099991',feeCode:'01',period:'202601',amountCents:12345}]})};const repo:any={query:async()=>[{id:stored.length+1}],create:(x:any)=>({...x}),findOne:async({where}:any)=>stored.find(x=>Object.entries(where).every(([k,v])=>x[k]===v))||null,save:async(x:any)=>{x.id=stored.length+1;stored.push(x);return x}};const connector:any={inspect:async()=>({state:'unpaid'}),post:async()=>{throw Error('must not run before durable record')}};repo.manager={transaction:async(fn:any)=>fn({query:async(sql:string)=>{assert.match(sql,/pg_advisory_xact_lock/);return[]},getRepository:()=>repo})};repo.createQueryBuilder=()=>{let ids:string[]=[],tenant=0;const q:any={where(_s:string,p:any){tenant=p.tenant;return q},andWhere(_s:string,p:any){if(p?.billIds)ids=p.billIds;return q},getOne:async()=>stored.find(x=>x.tenantId===tenant&&x.status==='paid'&&x.snapshot.mis.command.bills.some((b:any)=>ids.includes(b.id)))||null};return q};return{service:new MisPostingService(repo,source as any,connector),stored,repo,connector};}
test('worker claims once, preserves the payment fact after unknown COMMIT and only reads the original receipt next time',async()=>{
 const old=process.env.MIS_POSTING_MODE;process.env.MIS_POSTING_MODE='on';try{
 const f=fixture();let posts=0,inspects=0;f.stored.push({id:1,tenantId:1,serviceType:'mis_property',status:'paid',externalSyncStatus:'mis_queued',snapshot:{mis:{command:{receiptNo:'PMS:SYNTHETIC'},attempts:0}}});
 f.repo.update=async(where:any,patch:any)=>{const row=f.stored.find(x=>Object.entries(where).every(([k,v])=>(v as any)?._type==='equal'?JSON.stringify(x[k])===JSON.stringify((v as any)._value):x[k]===v));if(!row)return{affected:0};Object.assign(row,patch);return{affected:1}};
 f.connector.post=async(command:any)=>{assert.equal(command.receiptNo,'PMS:SYNTHETIC');assert.equal(f.stored[0].externalSyncStatus,'mis_running');posts++;await Promise.resolve();throw Object.assign(new Error('合成断线'),{state:'unknown'})};
 f.connector.inspect=async(command:any)=>{inspects++;assert.equal(command.receiptNo,'PMS:SYNTHETIC');return{state:'synced'}};
 await Promise.all([f.service.runOne(1),f.service.runOne(1)]);assert.equal(posts,1);assert.equal(f.stored[0].status,'paid');assert.equal(f.stored[0].externalSyncStatus,'mis_unknown');
 await f.service.runOne(1);assert.equal(inspects,1);assert.equal(posts,1);assert.equal(f.stored[0].externalSyncStatus,'synced');assert.equal(f.stored[0].status,'paid');
 const entry={billId:'123',before:{收款人:null},after:{收款人:'合成收费员'}};
 f.stored[0].externalSyncStatus='mis_queued';
 f.connector.post=async()=>({state:'synced',alreadyPosted:false,fills:[entry]});
 await f.service.runOne(1);
 const saved=f.stored[0].snapshot.mis.fillHistory;
 assert.deepEqual(saved[0].fills,[entry]);
 assert.equal(saved[0].runId,f.stored[0].snapshot.mis.runId);
 f.stored[0].externalSyncStatus='mis_unknown';
 await f.service.runOne(1);
 assert.deepEqual(f.stored[0].snapshot.mis.fillHistory,saved);
 f.stored[0].externalSyncStatus='mis_queued';f.connector.post=async()=>{f.stored[0].snapshot={...f.stored[0].snapshot,mis:{...f.stored[0].snapshot.mis,runId:'NEW-CLAIM'}};return{state:'synced'}};await f.service.runOne(1);assert.equal(f.stored[0].externalSyncStatus,'mis_running','stale completion must not overwrite a newer claim snapshot');assert.equal(f.stored[0].snapshot.mis.runId,'NEW-CLAIM');
 }finally{old===undefined?delete process.env.MIS_POSTING_MODE:process.env.MIS_POSTING_MODE=old}
});
const user:any={id:7,tenantId:1},access:any={scopeAll:false,communityIds:[10]},dto:any={houseId:11,billIds:['900719925474099991'],amountCents:12345,paymentMethod:'cash',confirmed:true,idempotencyKey:'123e4567-e89b-42d3-a456-426614174000'};
test('lookup recovers only the current collector original receipt without issuing any MIS calls',async()=>{const f=fixture();assert.deepEqual(await (f.service as any).lookup(dto.idempotencyKey,user,access),{found:false});f.stored.push({id:12,tenantId:1,createdBy:7,communityId:10,txnNo:'MIS-'+dto.idempotencyKey,serviceType:'mis_property',status:'paid',snapshot:{mis:{command:{bills:[]}}}});const original=await (f.service as any).lookup(dto.idempotencyKey,user,access);assert.equal(original.found,true);assert.equal(original.posting.id,12);await assert.rejects(()=>(f.service as any).lookup(dto.idempotencyKey,{id:8,tenantId:1},access),/本人/);await assert.rejects(()=>(f.service as any).lookup(dto.idempotencyKey,user,{scopeAll:false,communityIds:[20]}),/范围/);await assert.rejects(()=>(f.service as any).lookup('bad-key',user,access),/标识/)});
test('MIS collection saves the payment fact separately from queued external posting and reuses the receipt',async()=>{
 const old=[process.env.MIS_POSTING_MODE,process.env.MIS_POSTING_MAPPING];process.env.MIS_POSTING_MODE='on';process.env.MIS_POSTING_MAPPING=mapping;
 try{const f=fixture();const first=await f.service.create(dto,user,access);assert.equal(f.stored.length,1);assert.equal(first.status,'paid');assert.equal(first.externalSyncStatus,'mis_queued');assert.equal(first.amountCents,12345);assert.equal((first.snapshot.mis as any).command.collectorId,'SYNTHETIC');assert.equal((first.snapshot.mis as any).command.ownerId,'900719925474099999');assert.equal((await f.service.create(dto,user,access)).id,first.id);assert.equal(f.stored.length,1);
 await assert.rejects(()=>f.service.create({...dto,idempotencyKey:'223e4567-e89b-42d3-a456-426614174000'},user,access),/已登记|原办理/);assert.equal(f.stored.length,1);
 const refused=fixture();refused.connector.inspect=async()=>{throw new Error('合成封帐/本人映射失效')};await assert.rejects(()=>refused.service.create(dto,user,access),/核实|核验|封帐|映射/);assert.equal(refused.stored.length,0);
 await assert.rejects(()=>f.service.create({...dto,amountCents:999},user,access),/同一|幂等|金额/);
 }finally{for(const [i,k]of ['MIS_POSTING_MODE','MIS_POSTING_MAPPING'].entries())old[i]===undefined?delete process.env[k]:process.env[k]=old[i];}
});
