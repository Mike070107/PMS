const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const http=require('node:http');
const fs=require('node:fs');
const {createRequire}=require('node:module');
const {chromium}=require('playwright-core');
const app=path.resolve(__dirname,'..');
const esbuild=createRequire(require.resolve('vite'))('esbuild');
// Production entry components and shared contact component; deterministic API/auth adapters only.
// This verifies entry wiring and interactions, not a running API, real auth, persistence or payments.
for (const duplicateOnly of ['property', true, false]) test(duplicateOnly==='property'?'物业费跨年生成、失败恢复与开票备注及手机号':duplicateOnly ? '已有旧库车牌从收银台和车辆管理分别转入本页续期，不自动收款或下发' : '新车登记业主信息只读；正式收银/公寓/已存车牌/续费可逐号确认，加载不写且不触发收费/设备动作',async()=>{
 const built=await esbuild.build({stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';import {BrowserRouter} from 'react-router-dom';import {App} from 'antd';import UiPreferencesProvider from '@/components/UiPreferencesProvider';import Cashier from '@/pages/Cashier';import ApartmentCashier from '@/pages/ApartmentCashier';import Owners from '@/pages/Owners';import Maintenance from '@/pages/Maintenance';import WorkOrders from '@/pages/WorkOrders';import Fees from '@/pages/Fees';import Vehicles from '@/pages/Vehicles';import RenewSheet,{RenewalCheckout} from '@/components/vehicle-ops/RenewSheet';import {fixtureRow} from '@pms/api-client';import '@/styles/design.css';import '@/styles/app.css';import '@/styles/large.css';import '@/styles/guards.css';import '@/styles/erp-reference.css';
 import CashierInvoice from '@/components/cashier/CashierInvoice';
 const route=location.pathname;createRoot(document.getElementById('root')).render(<BrowserRouter><UiPreferencesProvider><App>{route==='/property-invoice'?<CashierInvoice resume id={1} scope="fixture" onClose={()=>{}}/>:(route==='/cashier'||route==='/plate-only')?<Cashier/>:route==='/apartment'?<ApartmentCashier/>:route==='/owners'?<Owners/>:route==='/maintenance'?<Maintenance/>:route==='/work-orders'?<WorkOrders/>:route==='/fees'?<Fees/>:route==='/vehicles'?<Vehicles/>:route==='/inline-renew'?<RenewalCheckout plate="沪A00001" rows={[fixtureRow]} cloud={null} onClose={()=>{}} onDone={()=>{}}/>:<RenewSheet plate="沪A00001" rows={[fixtureRow]} cloud={null} onClose={()=>{}} onDone={()=>{}}/>}</App></UiPreferencesProvider></BrowserRouter>);`,loader:'tsx',resolveDir:app},bundle:true,loader:{'.woff2':'empty'},write:false,outfile:'entry.js',format:'iife',jsx:'automatic',alias:{'@':path.join(app,'src')},define:{'process.env.NODE_ENV':'"development"','import.meta.env.BASE_URL':'"/"','import.meta.env.VITE_LEGACY_BASE':'""','import.meta.env.VITE_API_BASE_URL':'"/api/v1"'},plugins:[{name:'entry-fixtures',setup(b){b.onLoad({filter:/maintenance-sheet\.css$/},args=>args.suffix==='?inline'?{contents:'export default '+JSON.stringify(fs.readFileSync(args.path,'utf8')),loader:'js'}:undefined);b.onResolve({filter:/^(@pms\/api-client|@\/lib\/auth|@\/lib\/perm)$/},a=>({path:a.path,namespace:'entry-fixture'}));b.onLoad({filter:/.*/,namespace:'entry-fixture'},a=>{
 if(a.path.endsWith('/perm'))return {contents:`export const can=()=>true;`,loader:'js'};
 if(a.path.endsWith('/auth'))return {resolveDir:app,contents:`import {useSyncExternalStore} from 'react';let session={user:{id:1,name:'测试收费员'},access:{isTenantAdmin:true,scopeAll:true,communityIds:[1]}};export const auth={getUser:()=>session.user,captureIdentity:()=>1,isCurrent:()=>true};const listeners=new Set();window.switchOffice=id=>{session={...session,actingOffice:{id}};listeners.forEach(fn=>fn());};export const useSession=()=>useSyncExternalStore(fn=>{listeners.add(fn);return ()=>listeners.delete(fn)},()=>session);`,loader:'js'};
 return {resolveDir:app,loader:'js',contents:`
 const owner={id:1,name:'入口测试业主',phone:'13800000001',contactPhones:['13800000001','021-12345678']};
 const house={id:1,buildingId:1,communityId:1,communityName:'测试小区',buildingNo:'3',roomNo:'101',lane:'198弄',owner,owners:[owner],ownerId:1,ownerName:owner.name,ownerPhone:owner.phone};
 const tree=[{id:1,name:'测试小区',buildings:[{id:1,buildingNo:'3',lane:'198弄',houses:[house]}]}];
 export const maintenance={list:async()=>[]};export const fixtureRow={database:'parking2',recordId:'1',fields:{P_plate:'沪A00001',P_owner:'101',P_end:'2026-12-31',P_Effective:'000000000000001',P_Download:'000000000000001'},pmsMatch:{userId:1,houseId:1,name:owner.name,phone:owner.phone,roomLabel:'3号101'}};
 window.__entryCalls=[];
 export const uploadBlobTo=async()=>{throw Error('禁止在联系人只读入口测试上传附件');};
 const duplicate=location.search.includes('duplicate=1');
 const inlineRenewal=location.pathname==='/inline-renew'||location.search==='?verifyRenewal=1';
 const plateMode=location.pathname==='/plate-only';export const address={tree:async()=>window.newOfficeTree?[{...tree[0],name:'另一个管理处'}]:plateMode?[{...tree[0],id:2,name:'枫桦景苑二期'}]:tree};export const repairs=new Proxy({}, {get:(_,name)=>async()=>{if(name==='list')return [];throw Error('不应调用报修写入 '+String(name));}});
 export const accessCardIssuance=new Proxy({}, {get:(_,name)=>async(...args)=>{window.__entryCalls.push({methodName:String(name),args});if(plateMode&&name==='createParkingQuery')return {id:704,status:'completed',rows:[{database:'parking2',fields:{P_id:19,P_plate:'沪AAV7788',P_Effective:'0000000000100',Owner__owner_Name:'198/23/102测试姓名',End_Time:'2026-12-31'}}]};if(name==='deliyunVehiclesByPlate')return {rows:location.pathname==='/vehicles'&&!inlineRenewal?[{id:'example-cloud',plate:'沪A00001',ownerName:'德立云示例车主',ownerPhone:'13800001234',address:'德立云示例住址',beginDate:'2024-12-18',endDate:'2026-12-31',garageNames:[],poolPeriods:[]}]:[]};if(location.pathname==='/vehicles' && name==='createParkingQuery')return {id:1,status:'pending',term:args[0],rows:[]};if(name==='parkingQuery'&&window.holdVehiclePoll)await new Promise(resolve=>window.releaseVehiclePoll=resolve);if(name==='createParkingQuery'||name==='parkingQuery')return {id:1,status:'completed',term:'沪A00001',rows:[fixtureRow]};return {rows:[],status:'completed'};}});
 export async function request({url,method='GET',query={},data={}}){window.__entryCalls.push({url,method,query,data});
 if(url==='/fees/mis/property/months'){
   window.range=query;
   return {token:'server-quote',inventory:Array.from({length:query.months},(_,i)=>({
     period:String(Number(query.first)+i),action:i===0?'paid':i===1?'reuse':'create',billId:i===1?'101':null,collectCents:i?9900:0
   }))};
 }
 if(url==='/fees/mis/property/generate'){
   if(!window.failed){window.failed=true;throw Error('收费标准已变化');}
   window.created=Array.from({length:11},(_,i)=>({id:String(i+101),feeCode:'01',feeName:'管理费',amountCents:9900,period:String(Number(data.first)+i+1),status:'unpaid'}));
   return {created:10,inventory:window.created.map(r=>({action:'reuse',billId:r.id}))};
 }
 if(window.created&&url==='/fees/mis/bills')return {rows:window.created,total:11};
 if(url==='/fees/baiwang/cashier/1')return {personTitle:'测试业主',note:'原始月份',phone:'13800000000',amountCents:9900,project:'物业费'};
 if(url==='/fees/baiwang/cashier/1/preview'){window.draft=data;return {hash:'preview',invoice:{detailParam:[],hjje:'99',hjse:'0'}};}
 if(url==='/owners-mgmt')return [{...owner,status:'active',house:null}];
 if(url==='/owners-mgmt/business-contacts')return [structuredClone(owner)];
 if(url==='/owners-mgmt/1/business-contact'&&method==='PATCH'){Object.assign(owner,data);owner.phoneActivity=data.confirmedPhones.map(phone=>({phone,last_confirmed_at:'2026-11-12T00:00:00Z',confirmation_source:data.source}));return structuredClone(owner);}
 if((plateMode||inlineRenewal)&&url==='/business/estimate')return {quantity:12,amountCents:150000,startDate:'2027-01-01',endDate:'2027-12-31'};
 if(inlineRenewal&&url==='/business/complete'&&window.loseNextReceipt){window.loseNextReceipt=false;throw Error('模拟响应中断');}
 if((plateMode||inlineRenewal)&&url==='/business/complete')return {id:99,txnNo:'TEST-INLINE',externalSyncStatus:'queued'};
 if(method==='POST'&&url==='/fees/hmpay/check')return {state:'disabled'};
 if(method==='POST'&&url==='/fees/mis/postings/preflight')return {ok:true,collectorName:'模拟收款员'};
 if(duplicate&&url==='/vehicle-intakes'&&method==='POST')return {id:1};
 if(method!=='GET')throw Error('禁止非联系人业务写入：'+url);
 if(url==='/fees/bills'){if(query.page===2)await new Promise(resolve=>window.finishOldPage=resolve);return {rows:[{id:1,receiptNo:'PAGE-'+query.page,amountCents:100,status:'paid'}],total:120};}
 if(url==='/communities')return [{id:1,name:'测试小区'}];
 if(url==='/buildings')return [{id:1,communityId:1,buildingNo:'3',lane:'198弄'}];
 if(url==='/houses')return [house];
 if(url==='/vehicle-intakes/1')return {id:1,houseId:1,houseLabel:'测试小区/198弄3号/101',ownerName:owner.name,ownerPhone:owner.phone,kind:'paid',status:'submitted',plate:'沪A00001',contactName:owner.name,contactPhone:owner.phone,relation:'本人',vehicleClass:'small',garages:[],garageNumbers:{},expiresAt:'2026-12-01T00:00:00Z',qrValid:true,openedAt:null,submittedAt:'2026-11-12T00:00:00Z',reviewedAt:null,reviewNote:'',files:[],transaction:null,familyCarId:null,createdAt:'2026-11-12T00:00:00Z'};
 if(url==='/fees/mis/postings/readiness')return {enabled:location.pathname==='/cashier',methods:['wechat','alipay','cash'],reason:'演练'};
 if(url==='/fees/mis/bills')return {rows:[{id:'101',feeCode:'01',feeName:'物业费',amountCents:9900},{id:'102',feeCode:'14',feeName:'停车管理费',amountCents:6750},{id:'103',feeCode:'04',feeName:'泊位费',amountCents:8000}].map(r=>({...r,period:'202611',remark:'',status:query.status})),total:3};
 if(url==='/access-card-issuance/cards/history')return {status:'completed',rows:[{id:17,sequence:1,icCardNo:'00007777',roomLabel:'3/101',source:'legacy',communityId:1}],refreshedAt:'2026-11-20T02:00:00Z'};
 if(plateMode&&url==='/business/search')return {houses:[],vehicles:[],accessCards:[]};if(url==='/business/search')return {houses:[house],vehicles:inlineRenewal?[{id:7,plateNo:'沪A00001',houseId:1}]:[],accessCards:[]};
 if(url==='/business/parking-spaces'||/^\\/vehicle-intakes\\/\\d+\\/parking-spaces$/.test(url))return {rows:[]};
 if(plateMode&&url==='/business/rules')return [{id:4,serviceType:'parking_monthly',enabled:true,communityId:2,unitPriceCents:15000,name:'住户车1',config:{}}];if(url==='/business/rules')return inlineRenewal?[{id:4,serviceType:'parking_monthly',enabled:true,communityId:1,unitPriceCents:15000,name:'住户车1',config:{vehicleClass:'住户车1'}}]:[];if(plateMode&&url==='/business/household-parking')throw Error('无房号不能按虚构房屋查询');if(inlineRenewal&&url==='/business/household-parking')await new Promise(ok=>{window.releaseHouseholdLookup=ok});if(url==='/business/household-parking')return {room:'3/101',roomTerm:'3/101',targets:duplicate?[{system:'local',key:'local:phase2_parking',database:'parking2',label:'二期地面'}]:[],localDatabases:inlineRenewal||duplicate?['parking2']:[],boundPlates:['沪T99999'],deliyun:[]};
 if(url==='/fees/cashier/payment-methods')return ['cash'];
 if(url==='/fees/houses/1')return {standards:[]};
 if(url.includes('/today')||url.includes('/history')||url.includes('/bills'))return {rows:[],total:0,totalCents:0};
 return [];
 }`};});}}]});
 const js=built.outputFiles.find(f=>f.path.endsWith('.js')).contents,css=built.outputFiles.find(f=>f.path.endsWith('.css'))?.contents||'';
 const server=http.createServer((req,res)=>{if(req.url==='/entry.js'){res.setHeader('content-type','text/javascript');res.end(js);}else if(req.url==='/entry.css'){res.setHeader('content-type','text/css');res.end(css);}else{res.setHeader('content-type','text/html');res.end('<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/entry.css"></head><body><div id="root"></div><script src="/entry.js"></script></body></html>');}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 let browser;const errors=[];const evidence=path.resolve(app,'../../outputs/business-owner-entry-implemented');fs.mkdirSync(evidence,{recursive:true});
 try{
 browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
 const page=await browser.newPage({viewport:{width:1440,height:1080},timezoneId:'Asia/Shanghai'});page.setDefaultTimeout(8000);page.on('pageerror',e=>{errors.push(e.message);console.error('Entry browser runtime:',e.stack);});
 const origin=`http://127.0.0.1:${server.address().port}`;await page.route('**/*',r=>r.request().url().startsWith(origin)?r.continue():r.abort());
 if(duplicateOnly==='property'){
   page.setDefaultTimeout(20000);
   for(const [width,height] of [[1440,900],[390,700],[1024,530]]){
     await page.setViewportSize({width,height});
     await page.goto(origin+'/cashier?intakeId=1');
     await page.locator('.cashier-projects').getByRole('button',{name:/物业费/}).click();
     const panel=page.getByRole('region',{name:'物业费预缴'});
     await panel.getByRole('button',{name:'生成应收'}).click();
     await panel.getByText('下一自然年').click();
     await panel.getByText('下一页').click();
     await page.waitForFunction(()=>document.querySelectorAll('.parking-ledger tbody tr').length===2);
     assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
     await panel.getByText('确认生成应收').click();
     await panel.getByText(/收费标准已变化/).waitFor();
     await panel.getByText('重新核对').click();
     await panel.getByText('确认生成应收').click();
     await panel.getByText(/已生成 10/).waitFor();
     await page.waitForFunction(()=>document.querySelectorAll('button.cashier-bill[aria-pressed=true]').length===11);
     assert.equal(await page.evaluate(()=>window.__entryCalls.filter(x=>x.url==='/fees/mis/property/generate').length),2);
     await page.goto(origin+'/property-invoice');
     const note=page.locator('#ci-note');
     await note.waitFor();assert.equal(await note.inputValue(),'原始月份');
     assert.equal(await page.locator('#ci-phone').inputValue(),'13800000000');
     await page.waitForFunction(()=>window.draft?.phone==='');
     await page.getByRole('checkbox',{name:/短信推送发票/}).check();
     await page.waitForFunction(()=>window.draft?.phone==='13800000000');
     await note.fill('用户填写');await page.waitForFunction(()=>window.draft?.note==='用户填写');
     await note.fill('');await page.locator('#ci-phone').fill('');
     await page.waitForFunction(()=>window.draft?.note===''&&window.draft?.phone==='');
     assert.equal(await page.evaluate(()=>window.__entryCalls.some(x=>x.url?.endsWith('/confirm'))),false);
   }
   assert.deepEqual(errors,[]);return;
 }
 if(duplicateOnly) {
 for(const entry of ['cashier','vehicles']){
   await page.setViewportSize(entry==='cashier'?{width:1440,height:850}:{width:390,height:720});
   await page.goto(origin+'/'+entry+'?duplicate=1'+(entry==='cashier'?'&intakeId=1':''));
   if(entry==='vehicles'){
     await page.getByRole('button',{name:'新车登记',exact:true}).click();
     const picker=page.locator('.hp').getByRole('combobox');
     await picker.fill('101');await picker.press('Enter');
     await page.getByRole('button',{name:'工作人员直接登记',exact:true}).click();
   }
   await page.getByText(/沪A00001 已存在，已转到停车续期收费/).waitFor();
   await page.locator('tr').filter({hasText:'沪A00001'}).locator('input:checked').first().waitFor();
   assert.equal(new URL(page.url()).pathname,'/'+entry);
   assert.equal(await page.evaluate(()=>window.__entryCalls.some(c=>c.url==='/business/complete'||c.methodName==='createParkingOperation')),false);
 }
 assert.deepEqual(errors,[]);return;
 }
 const results=[];
 for(const entry of ['cashier','apartment','vehicles','vehicle-existing','renew']){
 await page.goto(origin+'/'+(entry==='vehicle-existing'?'vehicles':entry)+(entry==='cashier'?'?intakeId=1':''));
 if(entry==='apartment'){await page.locator('.ant-select').filter({has:page.getByText('选择房号',{exact:true})}).getByRole('combobox').click();await page.locator('.ant-select-dropdown:visible .ant-select-item-option-content').filter({hasText:/^101室?$/}).click();}
 if(entry==='vehicles'){await page.getByRole('button',{name:'新车登记',exact:true}).click();const picker=page.locator('.hp').getByRole('combobox');await picker.fill('101');await picker.press('Enter');}
  if(entry==='vehicle-existing'){const search=page.locator('.addr-search').getByRole('combobox');
    await page.evaluate(()=>window.holdVehiclePoll=true);
    await search.fill('0001');
    await page.getByRole('button',{name:'查询',exact:true}).click();
    await search.evaluate(el=>{if(el.getAttribute('aria-expanded')==='true')throw Error('点击查询后候选层仍展开');});
    await page.locator('.house-address-picker-popup:visible').waitFor({state:'hidden'});
    await search.press('Enter');
    await search.press('Enter');
    await page.waitForFunction(()=>typeof window.releaseVehiclePoll==='function');
    await page.evaluate(()=>{window.holdVehiclePoll=false;window.releaseVehiclePoll();});
    const card=page.locator('.veh-card .veh-head[aria-expanded="false"]').first();
    await card.waitFor();
    assert.equal(await page.evaluate(()=>window.__entryCalls.filter(c=>c.methodName==='createParkingQuery').length),1,'尾号查询中重复提交只建一个任务');
    assert.equal(await page.evaluate(()=>window.__entryCalls.filter(call=>call.methodName==='deliyunVehiclesByPlate').length),0);
    await card.click();
    await page.waitForFunction(()=>window.__entryCalls.some(call=>call.methodName==='deliyunVehiclesByPlate'));
    const cloudPanel=page.getByRole('region',{name:'德立云系统信息'});
    for(const value of ['德立云示例车主','13800001234','德立云示例住址','2024-12-18 ~ 2026-12-31']) await cloudPanel.getByText(value,{exact:true}).waitFor({timeout:4500});
  }
 if(entry==='vehicles'){
   await page.getByRole('dialog').getByText('业主：入口测试业主', { exact: true }).waitFor();
   assert.equal(await page.getByRole('region',{name:'业务联系人'}).count(),0,'new registration cannot edit owner master contacts');
   const calls=await page.evaluate(()=>window.__entryCalls);
   assert.equal(calls.filter(c=>c.method&&c.method!=='GET').length,0);
   assert.equal(calls.filter(c=>/execute|complete|issue|renew|addVehicle/i.test(c.methodName||'')).length,0);
   await page.getByRole('dialog').screenshot({path:path.join(evidence,entry+'-contacts.png')});
   results.push({entry,ownerContactsReadOnly:true,contactWrites:0,businessWrites:0});continue;
  }
  if(entry==='cashier'){
   const tabs=page.locator('.cashier-projects');
   for(const name of ['微信','支付宝','现金']){
     const button=page.locator('.pm-grid').getByRole('button',{name,exact:true});
     const tile=button.locator('.pm-tile');
     if(name==='现金') assert.equal(await tile.locator('svg ellipse').count(),1,'纸币中央圆章');
     else assert.equal(await tile.locator('svg path').getAttribute('fill'),'white');
     assert.notEqual(await tile.evaluate(el=>getComputedStyle(el).boxShadow),'none');
     await button.click();
     assert.equal(await button.getAttribute('aria-pressed'),'true');
   }
   await tabs.getByRole('button',{name:/物业费/}).click();
   await page.waitForFunction(()=>window.__entryCalls.some(c=>c.method==='POST'&&c.url==='/fees/mis/postings/preflight'));
   for(const name of ['物业费','泊位费','停车管理费','物业费','停车管理费','泊位费','物业费']){
     await tabs.getByRole('button',{name:new RegExp(name)}).click();
     const form=page.locator('.parking-ledger');
     assert.equal(await form.count(),1);
     if(name==='物业费')assert.equal(await form.getByRole('button',{name:'生成应收'}).count(),1);
     if(name!=='物业费'){await form.getByRole('button',{name:'生成应收'}).click();await form.getByRole('heading',{name:name+'续费'}).waitFor();}
     assert.equal(await page.getByRole('button',{name:'收起车位账单'}).count(),name==='物业费'?0:1);
   }
 }
 const contact=page.getByRole('region',{name:'业务联系人'});await contact.getByRole('button',{name:/业务联系人/}).waitFor();
 assert.equal((await page.evaluate(()=>window.__entryCalls)).filter(c=>c.method==='PATCH').length,0,entry+' does not write on opening');
 await contact.getByRole('button',{name:/业务联系人/}).click();await contact.getByLabel('业主姓名',{exact:true}).waitFor();
 assert.equal(await contact.getByLabel('业主姓名',{exact:true}).inputValue(),'入口测试业主');
 await contact.getByLabel('本次已核实 021-12345678',{exact:true}).check();await contact.getByRole('button',{name:'保存联系人与本次确认',exact:true}).click();await page.waitForFunction(()=>window.__entryCalls.some(c=>c.method==='PATCH'&&c.url==='/owners-mgmt/1/business-contact'));if(entry==='vehicle-existing'){await page.locator('.veh-card .veh-head[aria-expanded="false"]').first().click();await contact.getByRole('button',{name:/业务联系人/}).click();await contact.getByLabel('业主姓名',{exact:true}).waitFor();}else{await contact.getByText('联系人已保存，只有本次勾选的号码记录为已确认',{exact:true}).waitFor();}
 const calls=await page.evaluate(()=>window.__entryCalls),writes=calls.filter(c=>c.method==='PATCH');assert.equal(writes.length,1);assert.deepEqual(writes[0].data.confirmedPhones,['021-12345678']);assert.equal(writes[0].data.source,entry==='cashier'||entry==='apartment'?'cashier':'parking');
 // Allow only checkout verification and bill preflight. No receipt or device command.
 const posts=calls.filter(c=>c.method&&c.method!=='GET'&&c.method!=='PATCH');
 if(entry==='cashier')assert.ok(posts.some(p=>p.url==='/fees/mis/postings/preflight'),'收银台必须核验选中账单');
 else assert.equal(posts.length,0,entry);
 for(const call of posts){
  assert.equal(call.method,'POST');
  if(call.url==='/fees/hmpay/check'){
   assert.deepEqual(Object.keys(call.data).sort(),['amount','id','target']);
   assert.match(call.data.id,/^[a-f0-9-]{36}$/);
   const [kind,house,bills]=JSON.parse(call.data.target);
   assert.equal(kind,'mis');assert.equal(house,1);
   // Method preflight is debounced when switching tabs. Compare every scan to the source bills.
   assert.equal(bills.length,1);
   assert.equal(call.data.amount,({'101':9900,'102':6750,'103':8000})[bills[0]]);
   continue;
  }
  assert.equal(call.url,'/fees/mis/postings/preflight');
  assert.deepEqual(Object.keys(call.data).sort(),['amountCents','billIds','houseId','paymentMethod']);
  assert.ok(call.data.billIds.length>0);assert.equal(call.data.houseId,1);
 }
 assert.equal(calls.filter(c=>/execute|complete|issue|renew|addVehicle/i.test(c.methodName||'')).length,0);
 await contact.screenshot({path:path.join(evidence,entry+'-contacts.png')});results.push({entry,contactWrites:1,confirmationSource:writes[0].data.source,businessWrites:0});
 }
 for(const [route,reducedMotion,width,height] of [['vehicles','reduce',1044,600],['vehicles','no-preference',1440,900],['work-orders','reduce',390,640],['maintenance','reduce',1044,600],['owners','reduce',390,640]]){
   await page.setViewportSize({width,height});
   await page.emulateMedia({reducedMotion});
   await page.goto(origin+'/'+route);
   if(route==='owners'){
     await page.getByRole('button',{name:'业主档案'}).click();
     await page.getByRole('button',{name:'详情',exact:true}).click();
     await page.getByRole('button',{name:'绑定房产',exact:true}).click();
   }
   const search=page.locator(route==='owners'?'.hp':'.addr-search').getByRole('combobox');
   await search.click();
   const menus=page.locator('.house-address-picker-popup:visible .ant-cascader-menu');
   await menus.first().getByText('测试小区').click({timeout:4000});
   await menus.nth(1).locator('.ant-cascader-menu-item').first().click();
   if(route==='vehicles'&&reducedMotion==='reduce')await page.screenshot({path:path.join(evidence,'vehicle-address-expanded.png')});
   await menus.nth(2).getByText(/101/).click();
   await page.locator('.house-address-picker-popup:visible').waitFor({state:'hidden',timeout:3000});
 }
 await page.goto(origin+'/vehicles');
 const officeSearch=page.locator('.addr-search').getByRole('combobox');
 await officeSearch.click();
 await page.getByText('测试小区',{exact:true}).waitFor();
 await page.evaluate(()=>{window.newOfficeTree=true;window.switchOffice(2);});
 await page.getByText('另一个管理处',{exact:true}).waitFor({timeout:3000});
 assert.equal(await page.locator('.house-address-picker-popup:visible').getByText('测试小区',{exact:true}).count(),0);
 await page.goto(origin+'/fees');
 await page.getByRole('button',{name:'本系统公寓流水'}).click();
 await page.getByText('PAGE-1',{exact:true}).waitFor();
 await page.getByRole('button',{name:'下一页'}).click();
 await page.waitForFunction(()=>typeof window.finishOldPage==='function');
 const keyword=page.getByPlaceholder('房号 / 业主 / 收据号，回车');
 await keyword.fill('101');
 await page.getByRole('button',{name:'查询',exact:true}).click();
 await page.getByText('PAGE-1',{exact:true}).waitFor();
 assert.deepEqual(await page.evaluate(()=>window.__entryCalls.filter(c=>c.url==='/fees/bills').map(c=>[c.query.q||'',c.query.page])),[['',1],['',2],['101',1]]);
 await page.evaluate(()=>window.finishOldPage());
 await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
 assert.equal(await page.getByText('PAGE-2',{exact:true}).count(),0);
 await keyword.press('Enter');
 await page.waitForFunction(()=>window.__entryCalls.filter(c=>c.url==='/fees/bills').length===4);
 await page.getByLabel('每页条数').selectOption('50');
 await page.waitForFunction(()=>window.__entryCalls.some(c=>c.url==='/fees/bills'&&c.query.pageSize===50&&c.query.page===1));
 await page.setViewportSize({width:390,height:760});
 await page.goto(origin+'/vehicles?verifyRenewal=1');
 const vehicleSearch=page.locator('.addr-search').getByRole('combobox');
 await vehicleSearch.fill('0001');
 await page.getByRole('button',{name:'查询',exact:true}).click();
 await page.locator('.veh-card .veh-head').first().click();
 await page.getByRole('button',{name:'续期收费',exact:true}).click();
 const renewal=page.getByRole('dialog',{name:'续期收费 · 沪A00001'});
 await page.waitForFunction(()=>typeof window.releaseHouseholdLookup==='function');
 await page.waitForFunction(()=>Array.from(document.querySelectorAll('[role=dialog] tr')).some(r=>r.textContent.includes('沪A00001') && r.querySelector('input[type=checkbox]')?.checked),{},{timeout:4000});
 await page.evaluate(()=>window.releaseHouseholdLookup());
 await renewal.getByRole('button',{name:/^确认(?:实收|收款).*1,?500\.00/}).waitFor();
 await renewal.getByRole('combobox').first().evaluate(el=>{if(el.getAttribute('aria-expanded')==='true')throw Error('续期车牌已确定后候选层仍展开');});
 for(const method of ['微信','支付宝','现金']){
   const button=renewal.getByRole('button',{name:method,exact:true});
   await button.click();
   assert.equal(await button.getAttribute('aria-pressed'),'true');
   assert.equal(await button.locator('.pm-tile svg').getAttribute('viewBox'),'64 64 896 896');
   const cashField=renewal.getByLabel('收款（元）');
   if(method==='现金'){
     assert.equal(await cashField.inputValue(),'1500.00');
     await cashField.fill('1499.99');
     assert.ok(await renewal.getByRole('button',{name:/^确认实收/}).isDisabled());
     await cashField.fill('1600.00');
     assert.match(await renewal.getByText('找零（元）').innerText(),/100\.00/);
     assert.match(await renewal.getByRole('button',{name:/^确认实收/}).innerText(),/1,?500\.00/);
   } else {
     assert.equal(await cashField.count(),0);
     assert.equal(await renewal.getByText('找零（元）').count(),0);
     assert.match(await renewal.getByRole('button',{name:/^确认收款/}).innerText(),/1,?500\.00/);
   }
 }
 await page.emulateMedia({reducedMotion:'reduce'});
 const keyboardMethod=renewal.getByRole('button',{name:'微信',exact:true});
 await keyboardMethod.focus();
 await keyboardMethod.press('Space');
 assert.equal(await keyboardMethod.getAttribute('aria-pressed'),'true');
 assert.equal(await keyboardMethod.locator('.pm-tile').evaluate(el=>el.getAnimations().length),0);
 await renewal.getByRole('button',{name:'现金',exact:true}).click();
 await page.emulateMedia({reducedMotion:'no-preference'});
 await renewal.screenshot({path:path.join(evidence,'vehicle-renewal-payment-icons.png')});
 const renewalCalls=await page.evaluate(()=>window.__entryCalls);
 assert.deepEqual(renewalCalls.filter(c=>c.methodName==='createParkingQuery').map(c=>c.args[0]),['0001','沪A00001']);
 assert.equal(renewalCalls.filter(c=>c.url==='/business/search' && c.query?.serviceType==='access_card').length,0);
 const dateInput=renewal.getByLabel('收费日期',{exact:true});
 const shanghaiDay=await page.evaluate(()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()));
 assert.equal(await dateInput.inputValue(),shanghaiDay);
 await dateInput.click();
 const yesterday=await page.evaluate((day)=>{
   const date=new Date(day+'T00:00:00Z');date.setUTCDate(date.getUTCDate()-1);return date.toISOString().slice(0,10);
 },shanghaiDay);
 await page.locator(`.ant-picker-dropdown:visible td[title="${yesterday}"]:not(.ant-picker-cell-disabled)`).click();
 await page.waitForFunction(day=>window.__entryCalls.some(c=>c.url==='/business/estimate'&&c.data.collectionDate===day),yesterday);
 await renewal.getByLabel('收款（元）').fill('1800.00');
 await page.evaluate(()=>window.loseNextReceipt=true);
 await renewal.getByRole('button',{name:/^确认实收/}).click();
 await page.getByText(/收款未取得成功回执/).first().waitFor();
 await renewal.getByRole('button',{name:/^确认实收/}).click();
 {
   const proof=page.getByRole('dialog',{name:'办理回执',exact:true});
   await proof.getByRole('heading',{name:'停车收款已登记',exact:true}).waitFor();
   await proof.getByRole('button',{name:'关闭，继续办理其他业务'}).click();
   await proof.waitFor({state:'detached'});
 }
 await renewal.getByRole('heading',{name:'收款已登记',exact:true}).waitFor();
 assert.equal(new URL(page.url()).pathname,'/vehicles');
 const posted=(await page.evaluate(()=>window.__entryCalls)).filter(c=>c.url==='/business/complete');
 assert.equal(posted.length,2);assert.ok(posted[0].data.parkingPaymentKey);assert.equal(posted[0].data.parkingPaymentKey,posted[1].data.parkingPaymentKey);assert.equal(posted[0].data.expectedAmountCents,150000);assert.equal(posted[0].data.plateNo,'沪A00001');
 assert.equal(posted[0].data.collectionDate,yesterday);
 assert.equal(posted[0].data.months,12);
 assert.equal(await renewal.getByText('TEST-INLINE',{exact:false}).count(),1);
 await page.goto(origin+'/plate-only');
 await page.getByRole('combobox').first().fill('7788');
 await page.getByRole('button',{name:/沪AAV7788.*房号待核对/s}).click();
 await page.getByText('按车牌续费 · 沪AAV7788',{exact:true}).waitFor();
 await page.goto(origin+`/plate-only?renewPlate=${encodeURIComponent('沪AAV7788')}`);
 await page.getByText('按车牌续费 · 沪AAV7788',{exact:true}).waitFor();
 await page.getByText('现场查询完成',{exact:true}).waitFor();
 await page.getByText('旧库房号 198/23/102测试姓名 · 按现场车牌续费',{exact:true}).waitFor();
 const unlinked = page.getByRole('row',{name:/沪AAV7788/});
 await unlinked.getByRole('checkbox').check();
 await page.getByText('车辆管理 · 沪AAV7788',{exact:true}).click();
 await page.getByRole('button',{name:'注销车辆',exact:true}).click();
 const cancellation=page.getByRole('dialog',{name:'注销车辆 · 沪AAV7788'});
 assert.equal(await cancellation.getByRole('button',{name:'确认注销'}).isDisabled(),true);
 await cancellation.getByRole('checkbox').check();
 assert.equal(await cancellation.getByRole('button',{name:'确认注销'}).isEnabled(),true);
 await cancellation.getByRole('button',{name:'取消'}).click();
 assert.equal((await page.evaluate(()=>window.__entryCalls)).filter(call=>call.methodName==='createParkingOperation').length,0);
 assert.equal(await page.getByRole('button',{name:/^确认实收/}).isEnabled(),true);
 await page.getByLabel('收款（元）').fill('1800.00');
 await page.locator('.pm-grid').getByRole('button',{name:'支付宝',exact:true}).click();
 assert.equal(await page.getByLabel('收款（元）').count(),0);
 await page.getByRole('button',{name:/^确认收款.*1,?500\.00/}).click();
 {
   const proof=page.getByRole('dialog',{name:'办理回执',exact:true});
   await proof.getByRole('heading',{name:'停车收款已登记',exact:true}).waitFor();
   await proof.getByRole('button',{name:'关闭，继续办理其他业务'}).click();
   await proof.waitFor({state:'detached'});
 }
 await page.getByRole('heading',{name:'收款已登记',exact:true}).waitFor();
 const plateOnlyCalls=await page.evaluate(()=>window.__entryCalls);
 const receiptCalls=plateOnlyCalls.filter(call=>call.url==='/business/complete');
 assert.equal(plateOnlyCalls.filter(call=>call.url==='/business/household-parking').length,0);
 assert.equal(receiptCalls.length,1);
 assert.equal(receiptCalls[0].data.plateNo,'沪AAV7788');
 assert.equal(receiptCalls[0].data.paymentMethod,'alipay');
 assert.equal(receiptCalls[0].data.expectedAmountCents,150000);
 assert.equal(receiptCalls[0].data.houseId,undefined);
 assert.equal(receiptCalls[0].data.collectionDate,shanghaiDay);
 assert.equal(receiptCalls[0].data.parkingSystems[0].sourceRecordId,'19');
 assert.equal(receiptCalls[0].data.parkingSystems[0].queryId,704);
 await page.screenshot({path:path.join(evidence,'plate-only-receipt-390.png')});
 await page.setViewportSize({width:1440,height:1080});
 await page.goto(origin+'/cashier?intakeId=1');
 const tabs=page.locator('.cashier-projects');
 for (const [label,amount] of [['物业费','99.00'],['泊位费','80.00'],['停车管理费','67.50']]) {
   await tabs.getByRole('button',{name:new RegExp(label)}).click();
   const row=page.locator('button.cashier-bill');
   await row.filter({hasText:amount}).waitFor();
   assert.equal(await row.count(),1);
   assert.ok((await row.boundingBox()).height<60,'普通待缴项应在一行内');
   await row.click(); assert.equal(await row.getAttribute('aria-pressed'),'false');
   await row.click(); assert.equal(await row.getAttribute('aria-pressed'),'true');
 }
 await page.screenshot({path:path.join(evidence,'cashier-garage-desktop.png')});
 await page.setViewportSize({width:390,height:680});
 assert.ok(await page.locator('button.cashier-bill').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
 await tabs.getByRole('button',{name:/门禁卡/}).click();
 await page.getByTestId('history-block').getByText('00007777',{exact:true}).first().waitFor();
 assert.equal(await page.getByTestId('recent-block').count(),0);
 await page.getByTestId('history-block').scrollIntoViewIfNeeded();
 await page.screenshot({path:path.join(evidence,'cashier-card-mobile.png')});
 const query=await page.evaluate(()=>window.__entryCalls.find(x=>x.url==='/access-card-issuance/cards/history')?.query);
 assert.deepEqual(query,{communityId:1,address:'198弄/3/101'});
 assert.deepEqual(errors,[]);fs.writeFileSync(path.join(evidence,'verification.json'),JSON.stringify({fixtureOnly:true,realEntryComponents:true,realApiOrAuthOrDatabase:false,results,errors},null,2));
 }catch(e){fs.writeFileSync(path.join(evidence,'failure.json'),JSON.stringify({errors,message:e.message},null,2));if(browser){for(const context of browser.contexts())for(const page of context.pages())await page.screenshot({path:path.join(evidence,'failure.png'),fullPage:true}).catch(()=>{});}throw e;}
 finally{await browser?.close();await new Promise(r=>server.close(r));}
});
