const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const http=require('node:http');
const fs=require('node:fs');
const {createRequire}=require('node:module');
const {chromium}=require('playwright-core');
const app=path.resolve(__dirname,'..');
const esbuild=createRequire(require.resolve('vite'))('esbuild');
const evidence=path.resolve(app,'../../outputs/pending-plate-review-20261115');
let bundle;
async function fixture(query=''){
 const built=bundle??=await esbuild.build({stdin:{contents:`import React from 'react';import{createRoot}from'react-dom/client';import{BrowserRouter,Routes,Route,Link}from'react-router-dom';import Pending from '@/pages/Pending';import FamilyCars from '@/pages/FamilyCars';import Plates from '@/pages/Plates';import{CarRenewal}from '@/components/cashier/ParkingTab';import{IconSprite}from'@/components/Icon';import '@/styles/design.css';import '@/styles/app.css';import '@/styles/large.css';import '@/styles/guards.css';import '@/styles/erp-reference.css';createRoot(document.getElementById('root')).render(<BrowserRouter><main style={{padding:16,maxWidth:1200,margin:'auto'}}><IconSprite/><p>显式示例，非生产住户资料</p><Link to="/pending">返回待处理</Link><Routes><Route path="/family-cars" element={<FamilyCars/>}/><Route path="/plates" element={<Plates/>}/><Route path="/test-renewal" element={<CarRenewal car={{plate:'沪ATEST01',lots:[{key:'main',label:'大车库',targetKey:'local:phase2_main_garage',system:'local',propertySpace:'A021',ref:{kind:'local'},garages:[]}]}} house={{id:1,communityId:1}} rules={[{id:1,enabled:true,serviceType:'parking_monthly',communityId:1,config:{vehicleClass:'产权车位'}}]} vehicleClass="产权车位" onCart={()=>{}}/>}/><Route path="*" element={<Pending/>}/></Routes></main></BrowserRouter>);`,loader:'tsx',resolveDir:app},bundle:true,write:false,format:'iife',jsx:'automatic',outfile:'fixture.js',alias:{'@':path.join(app,'src')},plugins:[{name:'transport-only',setup(b){b.onResolve({filter:/^(@pms\/api-client|@\/lib\/auth|@\/lib\/perm)$/},a=>({path:a.path,namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},a=>{
 if(a.path.endsWith('/auth'))return{contents:'export const useSession=()=>({user:{id:1}});',loader:'js'};
 if(a.path.endsWith('/perm'))return{contents:`const p=new URLSearchParams(location.search);window.__readonly=p.has('readonly');window.__denied=p.has('denied');export const can=(key,action='view')=>!window.__denied&&!(window.__readonly&&action!=='view')&&(!p.has('manager')||key==='app:approve-business-manager');`,loader:'js'};
 return{loader:'js',contents:`const p=new URLSearchParams(location.search);window.__calls=[];window.__fail=p.has('error');window.__delay=p.has('slow')?500:0;window.__status='submitted';
 const seed={id:61,kind:'paid',status:'submitted',houseId:1,houseLabel:'示例小区/198弄/示例室',ownerName:'示例住户',ownerPhone:'',plate:'示例车牌61',contactName:'示例车主',contactPhone:'',relation:'',vehicleClass:'示例类别',garages:['phase1'],garageNumbers:{},expiresAt:'2099-11-11T23:59:00+08:00',qrValid:true,openedAt:'2026-11-11T09:01:00+08:00',submittedAt:'2026-11-11T09:05:00+08:00',reviewedAt:null,reviewNote:'',files:[],transaction:null,familyCarId:null,createdAt:'2026-11-11T09:00:00+08:00'};
 export const address={tree:async()=>[]};export const uploadBlobTo=async()=>{throw Error('unexpected upload')};
 export const accessCardIssuance={deliyunVehiclesByPlate:async()=>({rows:[{endDate:'2027-01-31',parkingSpace:'MF12',civilDefenseAuthorized:true}]}),pendingIssues:async()=>{window.__calls.push({url:'/access-card-issuance/batches/pending',method:'GET'});return {rows:p.has('offlineCard')?[{itemId:71,batchId:70,sequence:1,roomLabel:'测试房号',offlineBuildings:['26'],nextRetryAt:'2026-12-21T02:34:57Z',controllerResults:[],attempts:1,accessStatus:'needs_operator',legacySyncStatus:'synced'},
 {itemId:72,batchId:70,sequence:2,roomLabel:'测试房号',offlineBuildings:['26'],nextRetryAt:null,controllerResults:[],attempts:2,accessStatus:'pending',legacySyncStatus:'synced'}]:[]}},readiness:async()=>({agents:[],deliyun:{configured:false,connected:false}})};
 export async function request({url,method='GET',query,data={}}){window.__calls.push({url,method,query,data});
 if(url.startsWith('/business/')&&url!=='/business/reviews'&&p.has('manager'))throw Error('示例403：收费页面未授权');
 if(url==='/access-card-issuance/plate-reviews/987/steps')return {steps:[{id:73,database:'parking1',status:'completed',verified:true},{id:74,database:'parking2',status:'running',verified:false}]};
 if(url==='/access-card-issuance/plate-reviews/987/revise'){window.__correctedPlate=data.newPlate;return {newPlate:data.newPlate};}
 if(url==='/access-card-issuance/plate-reviews/987/confirm' && method==='POST'){window.__plateApproved=true;return {};}
 if(p.has('billingChoice') && url==='/access-card-issuance/plate-reviews')return window.__plateApproved?[]:[{id:987,status:'approved',payload:{plate:'示例旧牌',newPlate:'示例新牌'},result:{billingChoicePending:true},createdAt:seed.createdAt}];
 if(url==='/access-card-issuance/plate-reviews/987/billing-choice'){
   if(method==='POST'){window.__plateApproved=true;return {saved:true};}
   return {oldClass:'租户车',newClass:'产权车',options:['租户车','产权车'],revision:'rev'};
 }
 if(url==='/access-card-issuance/plate-reviews' && p.has('manualPlate'))return window.__plateApproved?[]:[{id:987,status:'failed',payload:{plate:'旧牌',newPlate:'新牌'},createdAt:seed.createdAt,lastError:'需现场核实车位'}];
 if(url==='/access-card-issuance/plate-reviews' && p.has('readback'))return [{id:987,status:'approved',payload:{plate:'示例旧牌',newPlate:'示例新牌'},createdAt:seed.createdAt,result:{checkedAt:seed.createdAt},lastError:'系统正在核对人防回执（第 1 次）'}];
 if(url==='/access-card-issuance/plate-reviews')return p.has('plateReview')&&!window.__plateApproved?[{id:987,status:'review',payload:{plate:'鲁P1750F',newPlate:window.__correctedPlate||'沪APP2086'},createdAt:seed.createdAt}]:[];
 if(url==='/access-card-issuance/plate-reviews/987/decision' && method==='POST'){window.__plateApproved=true;return {};}
 if(url==='/access-card-issuance/parking/pending-garages/94/continue'){window.__garageDone=true;return {message:'原人防步骤已核对'};}
 if(url==='/access-card-issuance/parking/pending-garages')return p.has('garage')&&!window.__garageDone?[{id:94,plate:'沪TEST01',legacyId:93,legacyStatus:'completed',civilId:94,civilStatus:'failed',civilError:'到期日期回读不一致',room:'228/1/201',space:'MF12',endDate:'2026-12-31',authorized:'true'}]:[];
 if(p.has('twoRequests')){
  if(method==='POST'&&url.endsWith('/decision')){window.__handled=(window.__handled||0)+1;return {};}
  if(url==='/fees/mis/parking/requests')return ['12','13'].slice(window.__handled||0).map(id=>({id,plate:'沪TEST'+id,state:'review',fee_code:'04',amount_cents:15000,first_month:'202701',last_month:'202701'}));
 }
 if(url==='/fees/mis/parking/requests'&&p.has('cashier'))return [{id:'12',plate:'沪TEST12',state:'payment_review',fee_code:'04',posting_id:66,amount_cents:15000,first_month:'202701',last_month:'202701',cashierName:'示例收银员',applicantName:'示例申请人'}];
 if(url==='/fees/mis/parking/requests'||url==='/access-card-issuance/parking/pending-renewals')return [];
 if(url==='/business/execution/pending'&&p.has('ambiguous'))return [1,2].map(id=>{const note=id===1?'续期任务 #2354：Ambiguous withdrawal。':'旧库到期日 2026-12-31，原单到期日 2027-12-31。';return {id,txnNo:'PKEXAMPLE'+id,createdAt:seed.createdAt,amountCents:0,endDate:'2027-12-31',externalSyncStatus:'manual',snapshot:{vehicle:{plateNo:'示例退权车'},execution:{lastError:note,steps:[{key:'local',kind:'local',label:'二期地面车库',status:'manual',note}]}}}});
 if(url==='/business/execution/pending'&&p.has('autoDevice'))return [1,2].map(id=>({id,txnNo:'EXAMPLE'+id,createdAt:seed.createdAt,endDate:'2027-12-31',externalSyncStatus:'queued',snapshot:{vehicle:{plateNo:'示例'+id},execution:{steps:[{key:'local',kind:'local',label:'二期大车库',status:'waiting',deviceWait:true,...(id===1?{deviceTimeoutAt:'2026-12-21T08:50:00Z',deviceNext:Date.parse('2026-12-21T09:50:00Z'),receiptRead:{queryId:99,at:seed.createdAt,confirmed:[9,11],pending:[13],failed:[15],unknown:[]},note:'待确认通道 15、17、19、21'}:{note:'有效期已回读，正在等待各授权通道的下载回执。'}),operationId:id,downloadOperationId:id+10}]}}}));
 if(url==='/business/execution/pending')return p.has('noTxn')?[]:[{id:9,txnNo:'EXAMPLE',serviceType:'parking',amountCents:100,createdAt:seed.createdAt,endDate:null,externalSyncStatus:'awaiting_docs',snapshot:{intake:{id:61}}}];
 if(url==='/family-cars/87/manager-review' && method==='POST' && data.expectedVersion===2){window.familyApproved=true;return {};}
 if(url==='/family-cars' || url==='/family-cars/87'){
 const item={id:87,plate:'沪F12345',roomKey:'228/6/501',dataVersion:2,status:window.familyApproved?'opening':'manager',statusLabel:window.familyApproved?'开通中':'待经理审核',garages:['phase2'],fileCount:0,files:[],log:[{at:'2026-11-28T00:08:00Z',action:'办公室已确认资料',userName:'办公室'}]};
 if(window.familyApproved)item.log.push({at:'2026-11-28T00:09:00Z',action:'物业经理审核通过',userName:'物业经理'});
 if(url.endsWith('/87'))return item;
 if(p.has('openingQueue') && url==='/family-cars') {
 const rows=query.status==='opening'?[{...item,id:88,plate:'沪TEST88',lastError:'等待原旧库登记任务完成'},{...item,id:89,plate:'沪TEST89',lastError:'车库授权失败：状态回读不一致'}]:[];
 return {rows,total:rows.length};
 }
 const rows=(p.has('familyReview') || location.pathname==='/family-cars') && (!query.status || query.status===item.status)?[item]:[];
 return {rows,total:rows.length,page:1,pageSize:20};
 }
 if(url==='/business/reviews')return[];if(url==='/business/execution/mode')return{mode:'on'};
 if(url==='/business/parking-targets')return[];
 if(url==='/vehicle-intakes'){if(p.has('emptyOffice'))return [];if(window.__delay)await new Promise(r=>setTimeout(r,window.__delay));if(window.__fail)throw Error('示例：资料列表读取失败');const rows=[...(p.has('draft')?[{...seed,id:65,kind:'family',status:window.__draftStatus||'waiting',plate:'',qrValid:false}]:[]),{...seed,status:window.__status},{...seed,id:62,kind:'family',plate:'示例亲情车62',contactName:'',contactPhone:'13900001234'},{...seed,id:63,status:'approved',plate:'不应显示已通过'},{...seed,id:64,status:'void',plate:'不应显示已作废'}];return query?.status?rows.filter(r=>query.status.split(',').includes(r.status)):rows;}
 if(url==='/vehicle-intakes/65')return {...seed,id:65,kind:'family',status:'waiting',qrValid:false};
 if(url==='/vehicle-intakes/61/review'){window.__status=data.decision==='approve'?'approved':'reupload';return{...seed,status:window.__status};}
 if(url==='/vehicle-intakes/61')return{...seed,status:window.__status,...(p.has('property')?{vehicleClass:'产权车位',garages:['deliyun:枫桦景苑'],garageNumbers:{civil:'R012'}}:{})};
 if(url==='/vehicle-intakes/62')return{...seed,id:62,kind:'family',plate:'示例亲情车62',contactName:'',contactPhone:'13900001234'};
 throw Error('Unexpected fixture request: '+url);}`};});}}],define:{'process.env.NODE_ENV':'"development"','import.meta.env.BASE_URL':'"/"'}});
 const server=http.createServer((req,res)=>{const ext=req.url==='/fixture.js'?'js':req.url==='/fixture.css'?'css':'html';res.setHeader('Content-Type',{js:'text/javascript',css:'text/css',html:'text/html; charset=utf-8'}[ext]);res.end(ext==='html'?'<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script src="/fixture.js"></script>':built.outputFiles.find(f=>f.path.endsWith('.'+ext)).contents);});await new Promise(r=>server.listen(0,'127.0.0.1',r));const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});const page=await browser.newPage({viewport:{width:1440,height:1000},timezoneId:'Asia/Shanghai'});page.setDefaultTimeout(4000);const origin='http://127.0.0.1:'+server.address().port;await page.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(origin+'/pending'+query);return{page,errors,close:async()=>{await browser.close();await new Promise(r=>server.close(r));}};
}
test('亲情车经理从待处理打开原单，核对时间线与审核操作',async()=>{
 const f=await fixture('?familyReview=1');try {
  await f.page.setViewportSize({width:375,height:640});
   await f.page.locator('#tab-manager').click();
  await f.page.getByRole('region',{name:'待经理审核'}).waitFor();
  assert.equal(await f.page.locator('.stat').filter({hasText:'待经理审核'}).locator('.v').innerText(), '1');
  await f.page.getByRole('region',{name:'待经理审核'}).getByRole('button',{name:/沪F12345/}).click();
  const detail=f.page.getByRole('dialog',{name:/沪F12345/});
  await detail.getByText('操作记录',{exact:true}).waitFor();
  await detail.getByText(/办公室已确认资料/).waitFor();
  await detail.getByRole('button',{name:'经理审核通过（按申请期限）'}).scrollIntoViewIfNeeded();
  assert.equal(await detail.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  await detail.getByRole('button',{name:'经理审核通过（按申请期限）'}).click();
  await detail.getByText('物业经理审核通过',{exact:false}).waitFor();
  assert.equal(await detail.getByRole('button',{name:'经理审核通过（按申请期限）'}).count(),0);
  assert.equal(await f.page.evaluate(()=>window.__calls.filter(r=>r.url.endsWith('/manager-review')).length),1);
  assert.deepEqual(f.errors,[]);
 }finally{await f.close();}
});
test('pending includes paid and family submitted intakes, exact detail then real review, return refresh removes approved',async()=>{const f=await fixture();const{page}=f;try{const region=page.getByRole('region',{name:'新办车牌待审核资料'});await region.waitFor();await region.getByText('示例车牌61',{exact:false}).waitFor();await region.getByText('示例亲情车62',{exact:false}).waitFor();assert.equal(await region.getByText('不应显示已通过').count(),0);assert.equal(await region.getByText('不应显示已作废').count(),0);assert.equal(await page.getByText('新办车牌：款已收，等业主资料（在「车牌登记审核」查看扫码进度）',{exact:true}).count(),0,'submitted must not also be awaiting upload');
 fs.mkdirSync(evidence,{recursive:true});for(const width of[1440,390]){await page.setViewportSize({width,height:900});await page.screenshot({path:path.join(evidence,'pending-'+width+'.png'),fullPage:true});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,JSON.stringify(await page.evaluate(()=>[...document.querySelectorAll('body *')].filter(e=>e.getBoundingClientRect().right>innerWidth+1).slice(0,12).map(e=>[e.tagName,e.className,e.getBoundingClientRect().right]))));}
 await region.getByRole('button',{name:'查看并审核登记 #61',exact:true}).click();await page.waitForURL('**/plates?intakeId=61');const detail=page.getByRole('region',{name:'本次登记 #61',exact:true});await detail.getByRole('button',{name:'资料无误，通过',exact:true}).waitFor();await detail.getByRole('button',{name:'资料无误，通过',exact:true}).click();await page.waitForFunction(()=>window.__status==='approved');await page.getByRole('link',{name:'返回待处理',exact:true}).click();await region.getByText('示例亲情车62',{exact:false}).waitFor();assert.equal(await region.getByRole('button',{name:'查看并审核登记 #61',exact:true}).count(),0);assert.deepEqual(f.errors,[]);assert.equal(await page.evaluate(()=>window.__calls.filter(c=>c.method!=='GET').length),1);
 }finally{await f.close();}});
test('loading and failed intake list never report all clear, explicit retry and focus refresh retain data then remove void',async()=>{const f=await fixture('?slow=1&error=1&noTxn=1');const{page}=f;try{await page.getByText('正在读取待审核车牌…',{exact:true}).waitFor();assert.equal(await page.getByText('没有待处理事项',{exact:false}).count(),0);await page.getByRole('alert').filter({hasText:'示例：资料列表读取失败'}).waitFor();await page.evaluate(()=>{window.__fail=false;window.__delay=0;});await page.getByRole('button',{name:'刷新待审核车牌',exact:true}).click();await page.getByRole('button',{name:'查看并审核登记 #61',exact:true}).waitFor();await page.evaluate(()=>{window.__fail=true;window.dispatchEvent(new Event('focus'));});await page.getByRole('alert').filter({hasText:'示例：资料列表读取失败'}).waitFor();assert.equal(await page.getByRole('button',{name:'查看并审核登记 #61',exact:true}).count(),1,'retain last list on error');await page.evaluate(()=>{window.__fail=false;window.__status='void';window.dispatchEvent(new Event('focus'));});await page.waitForFunction(()=>!document.querySelector('[aria-label="查看并审核登记 #61"]'));assert.deepEqual(f.errors,[]);}finally{await f.close();}});
test('read-only view links to real detail without review controls, no intake permission makes no list request',async()=>{for(const query of['?readonly=1','?denied=1','?manager=1']){const f=await fixture(query);const{page}=f;try{if(!query.includes('readonly')) assert.equal(await page.evaluate(()=>window.__calls.some(c=>['/access-card-issuance/batches/pending','/business/execution/pending','/business/execution/mode'].includes(c.url))),false);if(query.includes('readonly')){await page.getByRole('button',{name:'查看登记 #61',exact:true}).click();await page.waitForURL('**/plates?intakeId=61');await page.getByRole('region',{name:'本次登记 #61',exact:true}).getByText('示例车牌61',{exact:false}).first().waitFor();assert.equal(await page.getByRole('button',{name:'资料无误，通过',exact:true}).count(),0);}else if(query.includes('manager')){await page.getByRole('button',{name:'查看并审核登记 #61',exact:true}).click();await page.waitForURL('**/plates?intakeId=61');await page.getByRole('region',{name:'本次登记 #61',exact:true}).getByRole('button',{name:'资料无误，通过',exact:true}).waitFor();assert.equal(await page.getByRole('checkbox').count(),0,'manager-only cannot edit garage settings');}else{await page.getByRole('heading',{name:'待处理',exact:true}).waitFor();assert.equal(await page.getByRole('region',{name:'新办车牌待审核资料'}).count(),0);assert.equal(await page.evaluate(()=>window.__calls.some(c=>c.url==='/vehicle-intakes')),false);}assert.equal(await page.evaluate(()=>window.__calls.some(c=>c.method!=='GET')),false);assert.deepEqual(f.errors,[]);}finally{await f.close();}}});

test('审核列表在车主姓名为空时仍显示本车联系手机',async()=>{
 const f=await fixture();
 try {
  await f.page.goto(new URL('/plates',f.page.url()).href);
  await f.page.getByRole('columnheader',{name:'车主 · 本车联系手机'}).waitFor();
  await f.page.getByRole('row').filter({hasText:'示例亲情车62'}).getByRole('cell',{name:'13900001234',exact:true}).waitFor();
 } finally {await f.close();}
});

test('续费及新登记的产权车类别后显示对应车库与车位号',async()=>{
 const f=await fixture();
 try {
  await f.page.setViewportSize({width:375,height:812});
  await f.page.goto(new URL('/test-renewal',f.page.url()).href);
  const choice=f.page.getByRole('radio',{name:'产权车（大车库 A021）'});
  await choice.waitFor();
  assert.equal(await choice.inputValue(),'产权车位');
  await f.page.goto(new URL('/plates?intakeId=61&property=1',f.page.url()).href);
  await f.page.getByText('产权车（人防车库 R012）',{exact:true}).first().waitFor();
 } finally {await f.close();}
});

test('待处理中先见待提交，点原单继续，提交后移入审核',async()=>{
 const f=await fixture('?draft=1');
 try {
   await f.page.locator('#tab-docs').click();
  const pending=f.page.getByRole('region',{name:'待提交资料',exact:true});
  await pending.getByText('亲情车办理申请单 #65').waitFor();
  await pending.getByRole('button',{name:'继续办理'}).click();
  await f.page.waitForURL('**/plates?intakeId=65');
  await f.page.getByRole('heading',{name:'亲情车办理申请单 #65'}).waitFor();
  await f.page.goto(new URL('/pending?draft=1',f.page.url()).href);
   await f.page.locator('#tab-docs').click();
  await pending.getByText('亲情车办理申请单 #65').waitFor();
  await f.page.evaluate(()=>{window.__draftStatus='submitted';window.dispatchEvent(new Event('focus'))});
  await pending.getByText('暂无待提交资料').waitFor();
   await f.page.locator('#tab-office').click();
  await f.page.getByRole('region',{name:'新办车牌待审核资料'}).getByRole('button',{name:'查看并审核登记 #65'}).waitFor();
 } finally {await f.close();}
});

test('开通等待与授权失败分别留在执行中和需人工处理',async()=>{
 const f=await fixture('?openingQueue=1&noTxn=1');try {
  for(const [plate,label] of [['沪TEST88','执行中 / 排队'],['沪TEST89','需人工处理']]){
   await f.page.getByRole('tab',{name:new RegExp(label)}).click();
   await f.page.getByRole('button',{name:'查看亲情车申请 '+plate}).waitFor();
   assert.equal(await f.page.locator('.stat').filter({hasText:label}).locator('.v').innerText(),'1');
  }
  assert.match(await f.page.locator('.pendRow').filter({hasText:'沪TEST89'}).innerText(),/状态回读不一致/);
 }finally{await f.close();}
});

test('换牌使用统一经理审核入口，核对新旧车牌并审核原申请',async()=>{
 const f=await fixture('?plateReview=1');try{
   await f.page.locator('#tab-manager').click();
  const row=f.page.getByRole('region',{name:'待经理审核'}).locator('.pendRow').filter({hasText:'沪APP2086'});
  await row.getByText(/鲁P1750F/).waitFor();
  await row.getByRole('button',{name:'审核通过'}).click();
  await row.waitFor({state:'detached'});
  assert.equal(await f.page.evaluate(()=>window.__plateApproved),true);
  const selected=f.page.locator('#tab-manager');
  assert.equal(await selected.getAttribute('aria-selected',{timeout:1500}),'true');
  assert.equal(await selected.locator('.v').textContent(),'0');
  assert.ok(await f.page.getByText('当前分类暂无待处理事项',{exact:true}).isVisible());
  await f.page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await f.page.locator('#tab-manager[aria-selected=true]').waitFor({timeout:2000});
  await f.page.reload();
  await f.page.locator('#tab-office[aria-selected=true]').waitFor({timeout:5000});
 }finally{await f.close();}
});

test('回执延迟的换牌单留在执行中并显示自动核对进度', async () => {
  const f = await fixture('?readback=1');
  try {
   await f.page.locator('#tab-running').click();
    for (const size of [{width:1440,height:900},{width:375,height:600}]) {
      await f.page.setViewportSize(size);
      await f.page.getByText('系统正在核对人防回执（第 1 次）',{exact:true}).waitFor();
      await f.page.getByText(/系统核对换牌回执/).waitFor();
      assert.equal(await f.page.locator('#pending-running').count(),1);
      assert.equal(await f.page.locator('#pending-manual').count(),0);
    }
  } finally { await f.close(); }
});


test('人工核对有说明才可办结并从待办消失',async()=>{
 const f=await fixture('?manualPlate=1');
 try {
   await f.page.locator('#tab-manual').click();
  await f.page.getByRole('button',{name:'人工确认',exact:true}).click();
  const submit=f.page.getByRole('button',{name:'已核对，确认办结'});
  assert.equal(await submit.isDisabled(),true);
  await f.page.getByLabel('现场核对结果').fill('已核实新牌保留原车位、授权和有效期');
  await submit.click();
  await f.page.getByText('需核对 · 需现场核实车位').waitFor({state:'detached'});
  assert.equal(await f.page.evaluate(()=>window.__plateApproved),true);
  const selected=f.page.locator('#tab-manual');
  assert.equal(await selected.getAttribute('aria-selected',{timeout:1500}),'true');
  assert.equal(await selected.locator('.v').textContent(),'0');
  assert.ok(await f.page.getByText('当前分类暂无待处理事项',{exact:true}).isVisible());
  await f.page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await f.page.locator('#tab-manual[aria-selected=true]').waitFor({timeout:2000});
  await f.page.reload();
  await f.page.locator('#tab-office[aria-selected=true]').waitFor({timeout:5000});
 }finally{await f.close();}
});

test('待处理自动弹出收费类别，暂缓可重开并按原单继续',async()=>{
 const f=await fixture('?billingChoice=1');
 try{
   const dialog=f.page.getByRole('dialog');
   await dialog.waitFor();
   assert.ok(await dialog.getByText(/租户车.*新牌收费类别/).isVisible());
   assert.ok(await dialog.getByRole('button',{name:'确认并继续换牌'}).isDisabled());
   await dialog.getByRole('button',{name:'稍后处理'}).click();
   await f.page.setViewportSize({width:375,height:600});
   await f.page.locator('#tab-running').click();
   await f.page.getByRole('button',{name:'选择收费类别'}).click();
   await dialog.getByRole('combobox').selectOption('租户车');
   await dialog.getByRole('button',{name:'确认并继续换牌'}).click();
   await f.page.getByRole('button',{name:'选择收费类别'}).waitFor({state:'detached'});
   assert.deepEqual(await f.page.evaluate(()=>window.__calls.filter(x=>x.method==='POST').map(x=>[x.url,x.data])),
     [['/access-card-issuance/plate-reviews/987/billing-choice',{vehicleClass:'租户车',revision:'rev'}]]);
 }finally{await f.close();}
});

test('待审单可修改，执行中的原单能逐库核对及定位车辆',async()=>{
 const f=await fixture('?plateReview=1');
 try{
   await f.page.locator('#tab-manager').click();
   await f.page.getByRole('button',{name:'修改 / 处理'}).click();
   const dialog=f.page.getByRole('dialog');
   await dialog.getByLabel('更正新车牌').fill('沪A12345');
   await dialog.getByRole('button',{name:'保存新车牌'}).click();
   await f.page.getByText('变更车牌 鲁P1750F → 沪A12345').waitFor();
   await f.page.goto(new URL('/pending?readback=1',f.page.url()).href);
   await f.page.setViewportSize({width:375,height:600});
   await f.page.locator('#tab-running').click();
   await f.page.getByRole('button',{name:'修改 / 处理'}).click();
   await dialog.getByText('一期旧库 #73').waitFor();
   assert.match(await dialog.innerText(),/已收到换牌成功回执/);
   assert.match(await dialog.innerText(),/二期旧库 #74.*尚未收到成功回执/);
   assert.equal(await dialog.getByRole('link',{name:'新牌车辆档案'}).getAttribute('href'),'/vehicles?plate='+encodeURIComponent('示例新牌'));
   assert.equal(await dialog.getByLabel('更正新车牌').count(),0);
 }finally{await f.close();}
});

test('授权原单显示两套回执，宽屏和窄屏均可核对人防并修改车位', async()=>{
  const f=await fixture('?garage=1');
  try {
    for(const size of [{width:1440,height:900},{width:390,height:640}]){
      await f.page.setViewportSize(size);
   await f.page.locator('#tab-garage').click();
      const section=f.page.getByRole('region',{name:'车库授权待办'});
      await section.getByText(/旧库 #93/).waitFor();
      await section.getByRole('button',{name:'查看 / 继续授权'}).click();
      const dialog=f.page.getByRole('dialog');
      await dialog.getByText(/2027-01-31/).waitFor();
      await dialog.getByLabel('人防车位号').fill('MF13');
      assert.equal(await dialog.getByRole('button',{name:'仅继续人防步骤'}).isEnabled(),true);
      assert.equal(await dialog.getByRole('button',{name:'继续原旧库任务'}).count(),0);
      await f.page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
    }
    await f.page.getByRole('button',{name:'查看 / 继续授权'}).click();
    await f.page.getByRole('dialog').getByLabel('人防车位号').fill('MF13');
    await f.page.getByRole('button',{name:'仅继续人防步骤'}).click();
    await f.page.getByText('原人防步骤已核对').waitFor();
    assert.equal(await f.page.getByRole('button',{name:'查看 / 继续授权'}).count(),0);
    assert.deepEqual(f.errors,[]);
  } finally {await f.close();}
});

test('重复续期说明实际日期、免收费和操作，隐藏原始报错',async()=>{
 const f=await fixture('?ambiguous');try{
  await f.page.locator('#tab-manual').click();
  for(const width of [1440,375]){
   await f.page.setViewportSize({width,height:640});
   const rows=f.page.locator('.pendRow').filter({hasText:'示例退权车'});
   assert.equal(await rows.count(),2);
   const text=(await rows.allInnerTexts()).join(' ');
   assert.doesNotMatch(text,/Ambiguous|PKEXAMPLE|原流水|原任务|原单到期日/);
   for(const expected of ['无需缴费','2026-12-31','2027-12-31','只选一笔','无需撤销现有权限'])assert.ok(text.includes(expected),expected);
   assert.ok(await rows.evaluateAll(items=>items.every(i=>i.scrollWidth<=i.clientWidth+1)));
  }
 }finally{await f.close();}
});

test('续费已生效的设备待确认单按车库集中展示，不要求收费员重办',async()=>{
 const f=await fixture('?autoDevice');try{
  for(const size of [{width:1440,height:900},{width:375,height:610},{width:900,height:440}]){
   await f.page.setViewportSize(size);
   await f.page.locator('#tab-running').click();
   await f.page.getByText('二期大车库 · 2 笔续费等待设备确认').waitFor();
   const rows=f.page.locator('.pendRow').filter({hasText:'无需重复续费'});
   assert.equal(await rows.count(),2);
   const labels=(await rows.allInnerTexts()).join(' ');
   for(const name of ['大车库3号入口','二期大门入口临时车通道','二期大门入口月租车通道','二期大门出口'])assert.ok(labels.includes(name),name);
   assert.doesNotMatch(labels,/号机/);
   const warning=f.page.getByRole('status').filter({hasText:'车库管理电脑'});
   assert.equal(await warning.count(),1);
   assert.equal(await warning.locator('strong').innerText(),'下载超时，请确认车库管理软件是否已开启');
   assert.match(await warning.innerText(),/断电.*管理软件.*自动下载/);
   assert.equal(await rows.getByText('设备确认超时',{exact:true}).count(),1);
   assert.equal(await rows.getByText('等待设备确认',{exact:true}).count(),1);
   assert.match(await rows.first().innerText(),/上次超时 12-21 16:50:00.*下次复查 12-21 17:50:00/s);
   assert.ok(await warning.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
   await rows.last().scrollIntoViewIfNeeded();
   assert.equal(await rows.getByText('已人工办好').count(),0);
   assert.ok(await rows.last().evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  }
  assert.deepEqual(f.errors,[]);
 }finally{await f.close()}
});

test('离线门禁显示服务端下发时间，重新排队后显示等待回执', async()=>{
 const f=await fixture('?offlineCard=1');
 try{
   await f.page.locator('#tab-access-cards').click();
   const region=f.page.getByRole('region',{name:'门禁发卡待处理'});
   await region.getByText(/下次自动重试 12-21 10:34:57/).waitFor();
   await region.getByText(/下发已重新排队，等待助手回执/).waitFor();
   assert.equal(await region.getByText(/下次自动重试/).count(),1);
 }finally{await f.close();}
});

test('分类角标、操作人及标签键盘切换',async()=>{
 const f=await fixture('?cashier=1&garage=1');
 try{
  for(const size of [{width:1440,height:900},{width:375,height:600},{width:900,height:440}]){
   await f.page.setViewportSize(size);
   const tab=f.page.getByRole('tab',{name:/停车收费.*1/});
   await tab.waitFor();
   assert.equal(await f.page.getByRole('tab').first().getAttribute('id'),'tab-office');
   await tab.click();
   await f.page.getByText('收款人 示例收银员',{exact:false}).first().waitFor();
   await f.page.getByText('申请人 示例申请人').waitFor();
   assert.equal(await f.page.getByRole('tabpanel').count(),1);
   await tab.press('ArrowRight');
   await f.page.getByRole('region',{name:'车库授权待办'}).waitFor();
   assert.equal(await f.page.getByRole('tabpanel').count(),1);
   assert.equal(await f.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
  }
 }finally{await f.close()}
});

test('待审车牌排首位，指定车库授权仍直达',async()=>{
 const f=await fixture('?cashier=1&garage=1#pending-garage');
 try{
  await f.page.locator('#tab-garage[aria-selected=true]').waitFor({timeout:5000});
  assert.equal(await f.page.getByRole('tab').first().getAttribute('id'),'tab-office');
 }finally{await f.close()}
});

test('待审车牌零条时打开和刷新仍选中，有其他待办也不跳转',async()=>{
 const f=await fixture('?cashier=1&garage=1&emptyOffice=1');
 const {page}=f;
 try{
  for(const size of [{width:1440,height:900},{width:375,height:600},{width:900,height:440}]){
   await page.setViewportSize(size);
   await page.reload();
   await page.getByRole('tab',{name:/停车收费.*1/}).waitFor();
   await page.getByRole('tab',{name:/待审车牌.*0/}).waitFor({timeout:5000});
   assert.equal(await page.locator('#tab-office').getAttribute('aria-selected'),'true');
   assert.ok(await page.getByText('暂无待审核的车牌资料',{exact:true}).isVisible());
   await page.locator('#tab-mis').click();
   await page.locator('#queue-mis').waitFor();
  }
 }finally{await f.close()}
});

test('手动切到停车收费，连续办两笔直到归零仍停留，重新进入恢复待审车牌',async()=>{
 const f=await fixture('?twoRequests=1');
 const {page}=f;
 try{
  page.setDefaultTimeout(5000);
  await page.setViewportSize({width:375,height:600});
  const tab=page.locator('#tab-mis');
  await tab.click();
  for(const [id,count] of [['12','1'],['13','0']]){
   await page.locator('#queue-mis').getByText('沪TEST'+id,{exact:false}).first().click();
   await page.getByRole('button',{name:'审批通过并生成应收'}).click();
   await tab.locator('.v').filter({hasText:count}).waitFor();
   assert.equal(await tab.getAttribute('aria-selected'),'true');
  }
  await page.getByText('当前分类暂无待处理事项',{exact:true}).waitFor();
  await page.goto(new URL('/plates',page.url()).href);
  await page.getByText('返回待处理').click();
  await page.locator('#tab-office[aria-selected=true]').waitFor();
 }finally{await f.close()}
});
