const test=require('node:test'),assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs'),http=require('node:http');
const {createRequire}=require('node:module'),{chromium}=require('playwright-core');
const app=path.resolve(__dirname,'..'),api=path.resolve(app,'../api'),apiRequire=createRequire(path.join(api,'package.json'));
apiRequire('ts-node').register({project:path.join(api,'tsconfig.json'),transpileOnly:true});
apiRequire('reflect-metadata');
const {PGlite}=apiRequire('@electric-sql/pglite'),{DataSource}=apiRequire('typeorm');
const {BusinessTransaction}=apiRequire('./src/entities/business-transaction.entity.ts');
const {BusinessLedgerService}=apiRequire('./src/modules/business/business-ledger.service.ts');
const esbuild=createRequire(require.resolve('vite'))('esbuild');
const evidence=path.resolve(app,'../../outputs/records-operation-details-20261115');
// Real Records React -> loopback adapter -> real ledger service + PostgreSQL-compatible PGlite SQL.
// Authentication is a fixed scoped fixture; NO production DB, payment, assistant or device access.
test('办理记录中文系统操作：真实React与ledger SQL，桌面/窄屏、部分结果、人工、日期差异、等待/失败/恢复',{timeout:120000},async()=>{
 fs.mkdirSync(evidence,{recursive:true});const db=new PGlite();await db.waitReady;
 await db.exec(`CREATE TABLE baiwang_cashier_previews(tenant_id int,txn_id int,prepared_at timestamptz,failed_at timestamptz); CREATE TABLE baiwang_invoice_orders(tenant_id int,receipt_no text,state text,invoice_no text,submit_started_at timestamptz,submit_finished_at timestamptz,submit_outcome text,submit_reason text,updated_at timestamptz);CREATE TABLE communities(id int,tenant_id int,name text);CREATE TABLE buildings(id int,tenant_id int,lane text,building_no text,community_id int,road_name text);CREATE TABLE houses(id int,tenant_id int,building_id int,room_no text,shop_name text);CREATE TABLE users(id int,tenant_id int,name text);CREATE TABLE business_transactions(id bigint PRIMARY KEY,txn_no text,tenant_id int,community_id int,house_id int,created_by int,service_type text,status text,amount_cents int,payment_method text,external_sync_status text,created_at timestamptz,snapshot jsonb,quantity int,start_date date,end_date date);
 INSERT INTO communities VALUES(10,1,'隔离合成小区');INSERT INTO buildings VALUES(1,1,'','1');INSERT INTO houses VALUES(1,1,1,'101');INSERT INTO users VALUES(7,1,'合成收款人');`);
 const snapshots=[
  {vehicle:{plateNo:'沪TEST01'},parking:{systems:[{kind:'local',database:'parking1',sourceRecordId:'5273',label:'一期地面车库',previousEndDate:'2026-06-30'},{kind:'local',database:'parking2',sourceRecordId:'5274',label:'二期地面车库',previousEndDate:'2026-07-31'}],target:'local:phase1_parking',vehicleClass:'亲情车'},rule:{name:'亲情车'},estimate:{startDate:'2026-11-15',endDate:'2027-10-31'},execution:{steps:[{key:'local:parking2:5274',label:'二期地面车库',kind:'local',status:'waiting',operationId:72,note:'现场助手处理中'},{key:'local:parking1:5273',label:'一期地面车库',kind:'local',status:'done',operationId:71,note:'到期日已是本次目标'}]}},
  {vehicle:{plateNo:'沪TEST02'},parking:{systems:[{kind:'local',database:'parking1',sourceRecordId:'5275',label:'一期地面车库',previousEndDate:'2026-06-30'}]},execution:{manualDone:{at:'2026-11-15T00:00:00Z',by:7,note:'物业人工核查登记'}}},
  {vehicle:{plateNo:'沪TEST03'},parking:{newVehicle:true,target:'local:phase1_parking',systems:[{kind:'local',database:'parking2',sourceRecordId:'10',label:'二期地面车库'},{kind:'local',database:'parking2',sourceRecordId:'11',label:'二期大车库'}]},execution:{steps:[{key:'registration:parking2',label:'二期停车资料',kind:'local',status:'dry_run',note:'仅演练，不写入'},{key:'registration:check',label:'一期二期车牌查重',kind:'local',status:'waiting',note:'尚未新增'},{key:'registration:parking1',label:'一期地面车库',kind:'local',status:'failed',operationId:73,note:'设备确认缺失'}],finishedAt:'2026-11-15T00:10:00Z',lastError:'设备确认缺失'}},
 ];
 Object.assign(snapshots[0],{propertySpaces:[{garage:'main',spaceNo:'39'}],review:{reason:'对齐到月底',manualAmountCents:0,standardAmountCents:13500,requestedBy:7,decision:'approved'}});
 snapshots[0].parking.systems[1].targetKey='local:phase2_main_garage';
 snapshots[0].parking.systems[1].label='二期大车库';
 for(let i=0;i<snapshots.length;i++)await db.query(`INSERT INTO business_transactions VALUES($1,$2,1,10,1,7,'parking_monthly','paid',0,'alipay',$3,'2026-11-15T00:15:00+08',$4,11,'2026-11-15','2027-10-30')`,[301+i,'SYNTHETIC-'+i,['queued','synced','failed'][i],JSON.stringify(snapshots[i])]);
 await db.exec(`INSERT INTO business_transactions VALUES(304,'SYNTHETIC-RED',1,10,1,7,'parking_monthly','paid',75000,'alipay',
   'synced','2026-11-15T21:08:07+08','{"collectionDate":"2026-11-14","vehicle":{"plateNo":"沪TEST04"}}',5,'2026-12-01','2027-04-30');`);
 await db.exec(`CREATE TABLE parking_operations(id int,tenant_id int,kind text,database text,idempotency_key text,source_record_id text,payload jsonb,result jsonb,status text,created_by int,requested_at timestamptz,completed_at timestamptz,last_error text);
 CREATE TABLE parking_history(id int,tenant_id int,event_type text,source text,database text,source_record_id text,plate_before text,plate_after text,operator_user_id int,occurred_at timestamptz);
 INSERT INTO parking_operations VALUES
 (279,1,'add_vehicle','parking2','biz:SYNTHETIC-2:register:parking2',NULL,'{"plate":"沪TEST03","businessTxnNo":"SYNTHETIC-2"}','{"issueId":"12"}','completed',7,'2026-11-15T01:00Z','2026-11-15T01:00Z',NULL),
 (294,1,'delete_vehicle','parking2','manual','12','{"plate":"沪TEST05","refund":0,"depositRefund":0}','{"verified":true,"remaining":0}','completed',7,'2026-11-16T13:46Z','2026-11-16T13:46Z',NULL);`);
 const ds=new DataSource({type:'postgres',entities:[BusinessTransaction]});await ds.buildMetadatas();const real=ds.getRepository(BusinessTransaction);
 const wrap=qb=>{const clone=qb.clone.bind(qb);qb.clone=()=>wrap(clone());qb.getRawMany=async()=>{const[sql,params]=qb.getQueryAndParameters();return(await db.query(sql,params)).rows};qb.getRawOne=async()=>(await qb.getRawMany())[0];return qb};
 const repo={manager:{connection:{query:async(sql,params)=>(await db.query(sql,params)).rows}},createQueryBuilder:alias=>wrap(real.createQueryBuilder(alias))};
 await db.exec(`ALTER TABLE business_transactions ADD COLUMN target_type text, ADD COLUMN target_id int;
 CREATE TABLE access_card_issue_batches(id int,tenant_id int,project_phase text,workstation_id text,target_building_ids jsonb,created_at timestamptz,created_by int,house_id int,community_id int,address_snapshot text,legacy_room_key text,quantity int,status text);
 CREATE TABLE access_card_issue_items(id int,tenant_id int,batch_id int,sequence int,card_completed_at timestamptz,legacy_synced_at timestamptz,access_completed_at timestamptz,controller_results jsonb,ic_card_no text,legacy_house_sequence int);
 CREATE TABLE access_card_agents(tenant_id int,kind text,agent_key text,name text);
 CREATE TABLE local_integrations(tenant_id int,key text,name text);
 CREATE TABLE local_integration_tasks(tenant_id int,issuance_item_id int,integration_key text,status text,completed_at timestamptz,operation text);
 CREATE TABLE access_card_issue_events(id int,tenant_id int,batch_id int,item_id int,step text,status text,message text,detail jsonb,created_at timestamptz);
 INSERT INTO access_card_issue_batches VALUES(502,1,'phase2',NULL,'[1]','2026-11-16T10:00Z',7,1,10,'合成路1号101','1/101',1,'completed');
 INSERT INTO access_card_issue_batches VALUES(503,1,'phase2',NULL,'[1]','2026-11-16T10:05Z',7,1,10,'合成路1号101','1/101',1,'waiting_for_card');
 INSERT INTO business_transactions VALUES(306,'SYNTHETIC-CARD-FREE',1,10,1,7,'access_card','paid',0,NULL,'mocked','2026-11-16T10:05Z','{"cardIssue":{"batchId":503,"quantity":1}}',1,NULL,NULL);
 INSERT INTO access_card_issue_items VALUES(11,1,502,1,'2026-11-16T10:01:12Z','2026-11-16T10:02:13Z','2026-11-16T11:03:15Z','[]','A1234567',10);
 INSERT INTO access_card_issue_items VALUES(12,1,503,1,NULL,NULL,NULL,'[]',NULL);
 INSERT INTO access_card_issue_events VALUES
 (5,1,503,12,'card_write','waiting','非枫桦景苑卡或卡片损坏，已停止写入','{}','2026-11-16T10:05:01Z'),
 (6,1,503,12,'card_write','waiting','非枫桦景苑卡或卡片损坏，已停止写入','{}','2026-11-16T10:05:07Z'),
 (1,1,502,NULL,'created','succeeded','建立任务','{}','2026-11-16T10:00Z'),
 (2,1,502,11,'access_grant','failed','设备离线','{"controllerResults":[{"buildingId":1,"status":"controller_failed","accessDatabaseWritten":true}]}','2026-11-16T10:03:14Z'),
 (3,1,502,11,'access_retry_auto','waiting','离线重试已排队','{}','2026-11-16T11:03:14Z'),
 (4,1,502,11,'access_grant','succeeded','已确认','{"controllerResults":[{"buildingId":1,"status":"controller_uploaded"}]}','2026-11-16T11:03:15Z');`);
 repo.manager.getRepository=()=>({find:async({where})=>(await db.query(`SELECT id,batch_id AS "batchId",item_id AS "itemId",created_at AS "createdAt",step,status,message,detail
   FROM access_card_issue_events WHERE tenant_id=$1 AND batch_id=ANY($2::int[]) ORDER BY created_at,id`,[where.tenantId,where.batchId.value])).rows});
 const service=new BusinessLedgerService(repo),calls=[],errors=[];let fail=false,release;
 const held=new Promise(r=>release=r);let hold=true;
 const built=await esbuild.build({stdin:{resolveDir:app,loader:'tsx',contents:`
 import React from 'react';import {createRoot} from 'react-dom/client';import {MemoryRouter} from 'react-router-dom';import Records from '@/pages/Records';
 import '@/styles/design.css';import '@/styles/app.css';import '@/styles/large.css';import '@/styles/guards.css';
 createRoot(document.getElementById('root')).render(<MemoryRouter initialEntries={['/records'+location.search]}><main style={{padding:16,maxWidth:1200,margin:'auto'}}><p>隔离合成数据 · 不收费、不下发设备</p><Records/></main></MemoryRouter>);`},bundle:true,write:false,outfile:'entry.js',format:'iife',jsx:'automatic',alias:{'@':path.join(app,'src')},define:{'process.env.NODE_ENV':'"development"'},plugins:[{name:'scoped-ledger-fixture',setup(b){
  b.onResolve({filter:/^@pms\/api-client$/},()=>({path:'api',namespace:'fixture'}));
  b.onResolve({filter:/^@\/lib\/auth$/},()=>({path:'session',namespace:'fixture'}));
  b.onLoad({filter:/.*/,namespace:'fixture'},a=>({loader:'js',contents:a.path==='session'?`const session={generation:1,user:{id:7},actingTenant:{id:1},access:{scopeAll:false,communityIds:[10],pages:{fees:{edit:true}}}};export const useSession=()=>session;export const auth={captureIdentity:()=>session,isCurrent:s=>s===session};`:`export async function request(o){const q=new URLSearchParams();for(const [k,v]of Object.entries(o.query||{}))if(v!==undefined)q.set(k,String(v));const r=await fetch('/fixture'+o.url+'?'+q,{method:o.method||'GET',headers:{'Content-Type':'application/json'},body:o.data?JSON.stringify(o.data):undefined});const v=await r.json();if(!r.ok)throw Error(v.error);return v;}`}));
 }}]});
 const js=built.outputFiles.find(f=>f.path.endsWith('.js')).contents,css=built.outputFiles.find(f=>f.path.endsWith('.css'))?.contents||'';
 const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://127.0.0.1');
  if(url.pathname.startsWith('/fixture/')){
   calls.push({path:url.pathname,query:Object.fromEntries(url.searchParams)});res.setHeader('content-type','application/json');
   if(req.method==='POST'&&url.pathname==='/fixture/business/transaction-ledger/304/reverse'){
    let body='';for await(const chunk of req)body+=chunk;
    assert.deepEqual(JSON.parse(body),{reason:'隔离验收重复录入'});
    await db.exec(`UPDATE business_transactions SET snapshot=snapshot||'{"reversedByTxnNo":"PKR-304"}'::jsonb WHERE id=304;
      INSERT INTO business_transactions VALUES(305,'PKR-304',1,10,1,7,'parking_monthly','refunded',-75000,'alipay',
        'queued','2026-11-15T22:00:00+08','{"vehicle":{"plateNo":"沪TEST04"},"reversal":{"originalTxnNo":"SYNTHETIC-RED","reason":"隔离验收重复录入","reviewValidity":true}}',
        5,'2026-12-01','2027-04-30');`);
    return res.end(JSON.stringify({reversalTxnNo:'PKR-304',amountCents:-75000}));
   }
   try{assert.equal(req.method,'GET');assert.equal(url.pathname,'/fixture/business/transaction-ledger','禁止写接口');if(hold)await held;if(fail)throw Error('synthetic read failure');const q=Object.fromEntries(url.searchParams);q.includeOperations=Number(q.includeOperations);q.page=Number(q.page||1);q.pageSize=Number(q.pageSize||20);return res.end(JSON.stringify(await service.list(q,{id:7,tenantId:1},{scopeAll:false,communityIds:[10]})));}catch(e){res.statusCode=400;return res.end(JSON.stringify({error:e.message}));}
  }
  if(url.pathname==='/entry.js'){res.setHeader('content-type','text/javascript');return res.end(js);}
  if(url.pathname==='/entry.css'){res.setHeader('content-type','text/css');return res.end(css);}
  res.setHeader('content-type','text/html;charset=utf-8');res.end('<html lang="zh-CN"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/entry.css"></head><body><div id="root"></div><script src="/entry.js"></script></body></html>');
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
 try{
  browser=await chromium.launch({channel:'msedge',headless:true});
  for(const width of [1440,390]){
   const page=await browser.newPage({viewport:{width,height:1100},timezoneId:'America/New_York'});page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(/same key|unique.*key/i.test(m.text()))errors.push(m.text());});
   await page.route('**/*',route=>{assert.equal(new URL(route.request().url()).hostname,'127.0.0.1','不得外联');return route.continue();});
   await page.goto(`http://127.0.0.1:${server.address().port}`);
   if(hold){await page.getByRole('status').waitFor();assert.match(await page.getByRole('status').textContent(),/正在读取/);hold=false;release();}
   const freeCard=page.getByRole('row').filter({hasText:'SYNTHETIC-CARD-FREE'});
   const freeText=await freeCard.innerText({timeout:5000});
   assert.match(freeText,/零元发卡/);assert.match(freeText,/无需开票/);assert.match(freeText,/发卡进度见详情/);
   assert.doesNotMatch(freeText,/未接自动同步|已登记收款|暂无关联发票/);
   await freeCard.getByRole('button',{name:'详情'}).click();
   assert.match(await page.getByRole('region',{name:'门禁发卡进度'}).innerText(),/任务 #503/);
   const rejection=page.getByTestId('record-card-timeline').locator('[data-step="card_write"]');
   assert.equal(await rejection.count(),1);
   assert.match(await rejection.innerText(),/18:05:07/);
   assert.match(await rejection.innerText(),/换卡/);
   await page.getByRole('button',{name:'查看原单进度与重试'}).waitFor({timeout:3000});
   await freeCard.getByRole('button',{name:'收起'}).click();
   const card=page.getByRole('row').filter({hasText:'独立发卡'});
   await card.getByRole('button',{name:'详情'}).click();
   const timeline=page.getByTestId('record-card-timeline');
   assert.match(await timeline.locator('[data-step="card_write"]').innerText(),/18:01:12/);
   assert.match(await timeline.locator('[data-step="legacy_sync"]').innerText(),/18:02:13/);
   assert.match(await timeline.locator('[data-step="access_db"]').innerText(),/18:03:14/);
   assert.equal(await timeline.locator('[data-step="access_grant"]').count(),1);
   assert.doesNotMatch(await timeline.innerText(),/离线重试已排队|设备离线/);
   assert.match(await timeline.innerText(),/A1234567/);
   assert.match(await timeline.innerText(),/合成路1号101\/10/);
   assert.match(await timeline.locator('[data-step="access_grant"][data-status="succeeded"]').innerText(),/19:03:15/);
   await card.getByRole('button',{name:'收起'}).click();
   const cancelled=page.getByRole('row').filter({hasText:'注销车辆 沪TEST05'});
   await cancelled.getByRole('button',{name:'详情'}).click();
   await page.getByText('当时未记录',{exact:true}).waitFor();
   await page.getByText('已核实，旧库剩余 0 条',{exact:true}).waitFor();
   await cancelled.getByRole('button',{name:'收起'}).click();
   const row=page.getByRole('row').filter({hasText:'沪TEST01'});await row.getByRole('button',{name:'详情',exact:true}).click();
   const section=page.getByRole('region',{name:'车辆系统操作'}),detail=page.locator('.rec-detail');await section.waitFor();
   assert.equal(await section.locator('.rec-operation').count(),2);const body=await detail.textContent();
   assert.match(body,/调整停车有效期/);assert.match(body,/关联任务#71/);assert.match(body,/等待执行回执/);assert.match(body,/日期不一致/);assert.match(body,/2027-10-30/);assert.match(body,/2027-10-31/);assert.match(body,/现场通行：未验证/);
   assert.match(await section.locator('article').nth(1).locator('.rec-operation-heading').innerText(),/二期大车库.*车位号 39/);
   assert.doesNotMatch(await section.locator('article').first().innerText(),/车位号 39/);
   const pricing=page.getByRole('region',{name:'人工核价'});
   assert.deepEqual(await pricing.locator('dd').allTextContents(),['¥ 135.00','¥ 0.00','¥ 0.00']);
   assert.match(await pricing.innerText(),/对齐到月底/);
   assert.match(await pricing.innerText(),/当时未记录/);
   assert.ok(!/parkingSystems|parkingTarget|sourceRecordId|local:parking|\{"/.test(body));assert.ok(!body.includes('车位编号隔离'));
   const geometry=await detail.boundingBox(),viewport=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}));
   assert.ok(geometry.width<=width-30,JSON.stringify({geometry,width}));assert.ok(viewport.scroll<=width+1,JSON.stringify(viewport));
   await detail.scrollIntoViewIfNeeded();await page.screenshot({path:path.join(evidence,`records-operations-${width}.png`),fullPage:true,animations:'disabled'});
   await page.getByRole('row').filter({hasText:'沪TEST02'}).getByRole('button',{name:'详情',exact:true}).click();
   const manual=page.locator('.rec-detail').filter({hasText:'沪TEST02'});assert.match(await manual.textContent(),/人工登记办结/);assert.match(await manual.textContent(),/未记录分步结果/);assert.match(await manual.textContent(),/2026-11-15 08:00/,'纽约浏览器仍显示北京时间');assert.ok(!(await manual.textContent()).includes('已写入并回读'));
   await page.getByRole('row').filter({hasText:'沪TEST03'}).getByRole('button',{name:'详情',exact:true}).click();
   const registration=page.locator('.rec-detail').filter({hasText:'沪TEST03'});assert.match(await registration.textContent(),/车牌查重/);assert.match(await registration.textContent(),/新增车辆登记/);assert.match(await registration.textContent(),/执行失败/);assert.match(await registration.textContent(),/本轮处理结束/);assert.match(await registration.textContent(),/2026-11-15 08:10/);assert.equal(await registration.locator('.rec-operation').count(),4,'同库两个车库保持两项目标且无重复渲染key');
   await page.getByRole('textbox',{name:'办理记录搜索'}).fill('沪TEST01');fail=true;await page.getByRole('button',{name:'查询',exact:true}).click();
   await page.getByRole('alert').filter({hasText:'办理记录读取失败'}).waitFor();assert.equal(await page.getByRole('textbox',{name:'办理记录搜索'}).inputValue(),'沪TEST01');
   assert.equal(await page.locator('.rec-detail').count(),0,'失败不残留旧单明细');fail=false;await page.getByRole('alert').filter({hasText:'办理记录读取失败'}).getByRole('button',{name:'重试',exact:true}).click();
   await row.waitFor();assert.equal(await page.getByRole('button',{name:'详情',exact:true}).count(),1);await row.getByRole('button',{name:'详情',exact:true}).click();await page.getByRole('region',{name:'车辆系统操作'}).waitFor();
   await page.getByRole('textbox',{name:'办理记录搜索'}).fill('沪TEST04');
   await page.getByRole('button',{name:'查询',exact:true}).click();
   const reversibleRow=page.getByRole('row').filter({hasText:'沪TEST04'});
   const reverse=reversibleRow.getByRole('button',{name:'红冲',exact:true});
   await reverse.waitFor();
   const reversibleDetails=reversibleRow.getByRole('button',{name:'详情',exact:true});
   assert.equal(await reversibleRow.getByRole('cell',{name:'2026-11-14',exact:true}).count(),1);
   await reverse.scrollIntoViewIfNeeded();
   assert.equal(await reversibleRow.locator('.rec-actions').evaluate(node=>getComputedStyle(node).flexWrap),'nowrap');
   const detailButton=await reversibleDetails.boundingBox(), reverseButton=await reverse.boundingBox();
   assert.ok(Math.abs(detailButton.y-reverseButton.y)<1 && reverseButton.x>=detailButton.x+detailButton.width,'明细和红冲左右并排');
   await reversibleDetails.click();
   assert.match(await page.locator('.rec-detail').textContent(),/收费日期2026-11-14[\s\S]*登记时间2026-11-15 21:08/);
   await reversibleRow.getByRole('button',{name:'收起',exact:true}).click();
   await reverse.click();
   const dialog=page.getByRole('dialog',{name:'红冲停车收款'});
   assert.match(await dialog.innerText(),/沪TEST04[\s\S]*750\.00[\s\S]*另行核对/);
   await dialog.getByRole('button',{name:'确认红冲',exact:true}).click();
   const reason=dialog.getByRole('textbox',{name:'红冲原因'});
   assert.equal(await reason.getAttribute('aria-invalid'),'true');
   await reason.fill('隔离验收重复录入');
   await page.screenshot({path:path.join(evidence,`records-reversal-${width}.png`),fullPage:true,animations:'disabled'});
   await dialog.getByRole('button',{name:'确认红冲',exact:true}).click();
   await page.getByText('已红冲 ¥ -750.00 · 红冲单 PKR-304',{exact:true}).waitFor();
   await page.getByText('停车红冲 沪TEST04',{exact:true}).waitFor();
   const reversalRow=page.getByRole('row').filter({hasText:'停车红冲 沪TEST04'});
   await reversalRow.getByText('有效期待回退核对',{exact:true}).waitFor();
   await reversalRow.getByRole('button',{name:'详情',exact:true}).click();
   await page.getByRole('region',{name:'车辆系统操作'}).getByText('有效期待回退核对',{exact:true}).waitFor();
   assert.equal(await reverse.count(),0);
   assert.equal(await page.getByTestId('ledger-net').innerText(),'¥ 0.00');
   await page.goto(`http://127.0.0.1:${server.address().port}/?q=${encodeURIComponent('沪TEST04')}`);
   await page.getByText('停车红冲 沪TEST04',{exact:true}).waitFor();
   assert.equal(await page.getByRole('textbox',{name:'办理记录搜索'}).inputValue(),'沪TEST04');
   assert.equal(await page.getByText('停车续期 沪TEST01',{exact:true}).count(),0);
   await page.close();
   await db.exec(`DELETE FROM business_transactions WHERE id=305;
    UPDATE business_transactions SET snapshot=snapshot-'reversedByTxnNo' WHERE id=304;`);
  }
  assert.deepEqual(errors,[]);fs.writeFileSync(path.join(evidence,'browser-verification.json'),JSON.stringify({result:'passed',widths:[1440,390],calls,errors,boundary:'Real React Records + BusinessLedgerService + isolated PGlite SQL; fixed auth fixture; no production, payment, assistant/device writes; no field access proof'},null,2));
 }finally{release();if(browser)await browser.close();await new Promise(r=>server.close(r));await db.close();}
});
