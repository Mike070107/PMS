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

test('收款前校验不分配单号、不保存、不写MIS，提交时再次检查并拒绝重复收款',async()=>{
 const old=[process.env.MIS_POSTING_MODE,process.env.MIS_POSTING_MAPPING];process.env.MIS_POSTING_MODE='on';process.env.MIS_POSTING_MAPPING=mapping;
 try {
  const f=fixture(),{idempotencyKey,confirmed,...check}=dto;
  const reserve=f.repo.query;f.repo.query=async()=>{throw Error('预检不能分配单号')};
  f.connector.inspect=async()=>({state:'unpaid',collectorPrefilled:true,collectorChanged:true});
  const checked=await f.service.preflight(check,user,access);
  assert.equal(checked.ok,true);assert.ok(checked.collectorName);assert.equal(checked.collectorChanged,true);
  assert.equal('collectorId' in checked,false);
  assert.equal(f.stored.length,0);
  await assert.rejects(()=>f.service.preflight({...check,amountCents:1},user,access),/金额/);
  f.repo.query=reserve;await f.service.create(dto,user,access);
  await assert.rejects(()=>f.service.preflight(check,user,access),/已登记|已经登记/);
  assert.equal(f.stored.length,1);
 }finally{for(const [i,k]of ['MIS_POSTING_MODE','MIS_POSTING_MAPPING'].entries())old[i]===undefined?delete process.env[k]:process.env[k]=old[i];}
});

test('停车应收预检只查询，逐项拦截月份不全、车牌变化，正式登记仍在事务中加锁',async()=>{
 const vars=['MIS_POSTING_MODE','MIS_POSTING_MAPPING','MIS_PARKING_GENERATION_MODE'];
 const old=vars.map(k=>process.env[k]);
 process.env.MIS_POSTING_MODE='on';process.env.MIS_POSTING_MAPPING=mapping;process.env.MIS_PARKING_GENERATION_MODE='on';
 try{
  for(const code of ['04','14']){
   const f=fixture(),{idempotencyKey,confirmed,...check}=dto;
   const context=await (f.service as any).reader.postingContext();context.bills[0].feeCode=code;
   (f.service as any).reader.postingContext=async()=>context;
   let plate='changed';
   const request={id:1,plate:'fixture',fee_code:code,bills:[{action:'reuse',billId:check.billIds[0],collectCents:12345},{action:'reuse',billId:'222',collectCents:12345}]};
   f.repo.manager.query=async(sql:string)=>{
    assert.match(sql,/^SELECT /);assert.doesNotMatch(sql,/FOR UPDATE|INSERT|DELETE/);
    return sql.includes('JOIN business_transactions')?[]:sql.includes('mis_parking_requests')?[request]:[{plate}];
   };
   await assert.rejects(()=>f.service.preflight(check,user,access),/收齐/);
   request.bills.pop();
   await assert.rejects(()=>f.service.preflight(check,user,access),/车牌绑定/);
   plate=request.plate;assert.equal((await f.service.preflight(check,user,access)).ok,true);
   assert.equal(f.stored.length,0);
   const calls:string[]=[];
   f.repo.manager.transaction=async(fn:any)=>fn({getRepository:()=>f.repo,query:async(sql:string)=>{
    calls.push(sql);return sql.includes('JOIN business_transactions')?[]:sql.includes('SELECT * FROM mis_parking_requests')?[request]:[{plate}];
   }});
   await f.service.create(dto,user,access);
   assert.equal(calls.filter(s=>s.includes('FOR UPDATE')).length,2);
   assert.equal(calls.filter(s=>s.startsWith('UPDATE mis_parking_requests')).length,1);
  }
 }finally{vars.forEach((key,i)=>{if(old[i]===undefined)delete process.env[key];else process.env[key]=old[i]})}
});

test('提交成功后独立回查，断线只查原凭证，核实后刷新镜像，不二次写入',async()=>{
 const old=process.env.MIS_POSTING_MODE; process.env.MIS_POSTING_MODE='on';
 try{
  const f=fixture(), calls:string[]=[];
  const row:any={id:2,tenantId:1,serviceType:'mis_berth',status:'paid',externalSyncStatus:'mis_queued',snapshot:{mis:{command:{receiptNo:'PMS:2',bills:[{id:'42'}]}}}};
  f.stored.push(row);
  f.repo.update=async(_:any,p:any)=>{Object.assign(row,p);return {affected:1}};
  f.connector.post=async()=>{calls.push('post');return {state:'synced'}};
  f.connector.inspect=async()=>{calls.push('inspect');if(calls.length===2)throw Error('timeout');return {state:'synced'}};
  (f.service as any).mirror={refreshPostedBills:async()=>{calls.push('mirror')}};
  await f.service.runOne(2);assert.equal(row.externalSyncStatus,'mis_unknown');
  await f.service.runOne(2);assert.equal(row.externalSyncStatus,'synced');
  assert.deepEqual(calls,['post','inspect','inspect','mirror']);
 }finally{if(old==null)delete process.env.MIS_POSTING_MODE;else process.env.MIS_POSTING_MODE=old}
});

test('未关联一通操作员时提示联系一通MIS管理员且禁止收费',()=>{
 const env={MIS_POSTING_MODE:'on',MIS_FEES_TENANT_ID:'1',MIS_FEES_USER:'fixture',MIS_FEES_PASSWORD:'fixture',MIS_POSTING_MAPPING:mapping};
 const before={...process.env};
 try{
  Object.assign(process.env,env);
  const service=new MisPostingService({} as any,{} as any,{});
  const result=service.readiness({id:8,tenantId:1} as any,{scopeAll:true} as any);
  assert.equal(result.enabled,false);
  assert.equal(result.reason,'当前操作员账号没有一通MIS权限，联系一通MIS管理员开通账号');
  assert.equal(service.readiness({id:7,tenantId:1} as any,{scopeAll:true} as any).enabled,true);
 }finally{for(const key of Object.keys(env))if(before[key]===undefined)delete process.env[key];else process.env[key]=before[key];}
});
