const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const {createRequire} = require('node:module'), {chromium} = require('playwright-core');
const app=path.resolve(__dirname,'..'), root=path.resolve(app,'../..'), out=path.join(root,'outputs/garage-selection-20261118');
const esbuild=createRequire(require.resolve('vite'))('esbuild');
test('real authorization entry and registration share mandatory isolated parking-space dialog', {timeout:180000}, async()=>{
 fs.mkdirSync(out,{recursive:true});
 const built=await esbuild.build({stdin:{contents:`import React,{useState} from 'react'; import {createRoot} from 'react-dom/client'; import {BrowserRouter} from 'react-router-dom'; import {App,ConfigProvider} from 'antd'; import Vehicles from '@/pages/Vehicles'; import NewPlateCard from '@/components/cashier/NewPlateCard'; import {intake,parkingTargets} from '@pms/api-client'; import '@/styles/design.css'; import '@/styles/app.css'; function Entry(){const [it,setIt]=useState(intake); return new URLSearchParams(location.search).get('entry')==='intake'?<NewPlateCard intake={it} house={{id:8,communityId:8,communityName:'枫桦景苑二期',label:'228/3/501'}} rules={[{communityId:8,serviceType:'parking_monthly',enabled:true,config:{vehicleClass:'置业泊位'}}]} targets={parkingTargets} onChange={setIt} onDrop={()=>{}} onCart={()=>{}} renewal={()=>null} manage/>:<Vehicles/>}; createRoot(document.getElementById('root')).render(<ConfigProvider><App><BrowserRouter><Entry/></BrowserRouter></App></ConfigProvider>);`,loader:'tsx',resolveDir:app},bundle:true,write:false,outfile:'entry.js',format:'iife',jsx:'automatic',alias:{'@':path.join(app,'src'),'@pms/shared-types':path.join(root,'packages/shared-types/src/index.ts')},define:{'process.env.NODE_ENV':'"development"','import.meta.env.BASE_URL':'"/"','import.meta.env.VITE_LEGACY_BASE':'""','import.meta.env.VITE_API_BASE_URL':'""'},plugins:[{name:'fixture',setup(b){b.onResolve({filter:/^@pms\/api-client$/},()=>({path:path.join(__dirname,'garage-selection-browser-api.ts')})); b.onResolve({filter:/(?:^@\/lib\/(?:auth|perm)$|\/lib\/auth$)/},a=>({path:a.path,namespace:'auth'})); b.onLoad({filter:/.*/,namespace:'auth'},()=>({loader:'js',contents:`const session={user:{id:1,tenantId:12,name:'验收员'},access:{isTenantAdmin:true,scopeAll:true},actingTenant:null}; export const can=()=>true;export const useSession=()=>session; export const useAuth=()=>session; export const usePagePerm=()=>({canView:true,canEdit:true,canDelete:false});export const auth={getUser:()=>session.user,getAccess:()=>session.access};`}));}}]});
 const js=built.outputFiles.find(f=>f.path.endsWith('.js')).contents,css=built.outputFiles.find(f=>f.path.endsWith('.css'))?.contents||'';
 const server=http.createServer((req,res)=>{if(req.url==='/entry.js'){res.setHeader('content-type','text/javascript; charset=utf-8');res.end(js)}else if(req.url==='/entry.css'){res.setHeader('content-type','text/css');res.end(css)}else{res.setHeader('content-type','text/html');res.end('<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/entry.css"></head><body style="margin:0;padding:12px"><div id="root"></div><script src="/entry.js"></script></body></html>')}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;const errors=[],results=[];
 try{
 browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});const page=await browser.newPage({viewport:{width:1440,height:1000}});page.setDefaultTimeout(10000);page.on('pageerror',e=>errors.push(e.message));const origin=`http://127.0.0.1:${server.address().port}`;await page.route('**/*',r=>r.request().url().startsWith(origin)?r.continue():r.abort());
 const state=()=>page.evaluate(()=>structuredClone(window.__garage));const shot=async name=>{await page.waitForFunction(()=>[...document.querySelectorAll('.ant-modal')].filter(e=>e.offsetParent!==null).every(e=>!/zoom-(appear|enter)/.test(e.className)));return page.screenshot({path:path.join(out,`${name}.png`),fullPage:true,animations:'disabled'});};
 async function open(entry='adjust',scenario='success',width=1440){await page.setViewportSize({width,height:1000});await page.goto(`${origin}/?entry=${entry}&scenario=${scenario}`);if(entry==='adjust'){await page.locator('.hsearch input').first().fill('沪ATEST01');await page.getByRole('button',{name:'查询',exact:true}).click();await page.getByText('展开',{exact:true}).first().click();await page.locator('.veh-card').first().getByRole('button',{name:'调整车库授权',exact:true}).click();await page.getByRole('button',{name:'保存车库授权',exact:true}).waitFor();}else await page.locator('.np-garage-option').first().waitFor();}

 await page.goto(origin + '/vehicles?plate=' + encodeURIComponent('沪ATEST01'));
 await page.locator('.veh-card').first().waitFor();
 assert.equal(await page.locator('.hsearch input').first().inputValue(),'沪ATEST01');
 for (const [field,width] of [['Owner__owner_Name',1440],['Owner__owner_Add',375]]) {
   await page.setViewportSize({width,height:800}); await page.goto(origin);
   await page.evaluate(field => {
     const rows = window.__preserveFixture.rows;
     rows.splice(0,1);
     Object.assign(rows[0].fields,{Owner__owner_Name:'合成住户', [field]:'永德路234商铺'});
     rows[0].matchedShop={houseId:234,address:'永德路234号商铺'};
   },field);
   await page.locator('.hsearch input').first().fill('沪ATEST01');
   await page.getByRole('button',{name:'查询',exact:true}).click();
   await page.getByText('展开',{exact:true}).first().click();
   await page.getByText('永德路234商铺',{exact:true}).first().waitFor();
   await page.getByText('永德路234号商铺',{exact:true}).waitFor();
   await page.getByText('该商铺尚未关联业主档案').waitFor();
 }
 const box=label=>page.getByRole('checkbox',{name:new RegExp(label)}).last();
 async function pick(label,no){await box(label).click();const modal=page.locator('.ant-modal-content');await modal.waitFor();assert.equal(await modal.getByRole('button',{name:'确认车位'}).isDisabled(),true);if(no.startsWith('A')){assert.equal(await modal.getByRole('radio',{name:'R-012',exact:true}).count(),0);assert.equal(await modal.getByRole('radio',{name:/A-099/}).isDisabled(),true);}else assert.equal(await modal.getByRole('radio',{name:'A-021',exact:true}).count(),0);await modal.getByRole('radio',{name:no,exact:true}).check();await modal.getByRole('button',{name:'确认车位'}).click();await modal.waitFor({state:'hidden'});assert.equal(await box(label).isChecked(),true);assert.equal(await box('二期地面').isChecked(),true);}
 await open('adjust','differentRooms',375);
 await page.getByRole('button',{name:'保存车库授权'}).click();
 await page.getByText('请选择要统一使用的房号',{exact:true}).waitFor();
 assert.equal((await state()).tasks.length,0);
 await page.getByLabel('勾选车库统一使用的房号').selectOption('parking1');
 await page.getByRole('button',{name:'保存车库授权'}).click();
 await page.waitForFunction(()=>window.__garage.tasks.some(t=>t.kind==='update_garages'));
 const selectedTask=(await state()).tasks.find(t=>t.kind==='update_garages');
 assert.equal(selectedTask.database,'parking1');
 assert.equal(selectedTask.payload.ownerRoom,'198/27/201');
 assert.equal(selectedTask.payload.ownerAddress,'198/27/201');
 for (const scenario of ['keepCivil','removeAll']) {
   await open('adjust',scenario);
   await box('一期地面').uncheck();
   await box('二期地面').uncheck();
   assert.equal(await box('二期人防车库').isChecked(), true);
   if (scenario === 'removeAll') await box('二期人防车库').uncheck();
   await page.getByRole('button',{name:scenario === 'removeAll' ? '注销所有车库登记' : '保存车库授权',exact:true}).click();
   await page.getByRole('button',{name:'现场执行中…',exact:true}).waitFor({state:'hidden'});
   await page.waitForFunction(()=>window.__garage.tasks.filter(t=>t.kind==='delete_vehicle').length===2);
   await box('二期地面').waitFor({state:'hidden'});
   const done = await state();
   assert.deepEqual(done.tasks.map(t=>[t.kind,t.database]),[['delete_vehicle','parking1'],['delete_vehicle','parking2']]);
   assert.deepEqual(done.calls.filter(c=>c.name==='setDeliyunCivilDefenseAuthorization').map(c=>c.data.authorized), scenario==='removeAll'?[false]:[]);
   if (scenario === 'keepCivil') {
     await page.getByText('展开',{exact:true}).first().click();
     await page.locator('.veh-card').getByRole('button',{name:'调整车库授权'}).click();
     await box('二期人防车库').uncheck();
     await page.getByRole('button',{name:'注销所有车库登记'}).click();
   }
   await page.getByText('停车库里没有查到「沪ATEST01」的记录',{exact:true}).waitFor();
   assert.equal((await state()).tasks.length,2);
   assert.equal((await state()).calls.filter(call=>call.url?.endsWith('/parking/deregistrations')).length,1);
 }
 await open('adjust','existingProfile');
 await page.getByRole('button',{name:'保存车库授权',exact:true}).click();
 await page.waitForFunction(()=>window.__garage.calls.some(c=>c.name==='setDeliyunCivilDefenseAuthorization'));
 const existingProfile=(await state()).calls.find(c=>c.name==='setDeliyunCivilDefenseAuthorization').data;
 assert.equal(existingProfile.vehicleId,'cloud1');
 assert.equal(existingProfile.endDate,'2027-01-31');
 // Cancel and Escape must not close the parent drawer or accidentally authorize.
 await open();await box('二期大车库').click();await page.locator('.ant-modal-content').waitFor();await page.getByRole('textbox',{name:'搜索车位号'}).press('Escape');await page.locator('.ant-modal-content').waitFor({state:'hidden'});assert.equal(await box('二期大车库').isChecked(),false);assert.equal(await page.getByRole('button',{name:'保存车库授权',exact:true}).count(),1);assert.equal((await state()).tasks.length,0);results.push('cancel/Escape do not authorize or close drawer');
 for(const entry of ['adjust','intake'])for(const width of [1440,375]){
 await open(entry,'success',width);await pick('二期大车库','A-021');await pick('二期人防车库','R-012');assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);await shot(`${entry}-selected-${width}`);
 if(entry==='adjust'){await page.getByRole('button',{name:'保存车库授权',exact:true}).click();await page.getByRole('button',{name:'保存车库授权',exact:true}).waitFor({state:'hidden'});await page.waitForFunction(()=>window.__garage.tasks.some(task=>task.kind==='update_vehicle_type'&&task.payload.billingClass==='产权车位'&&task.status==='completed'));await page.getByText('本次收费档位：产权车',{exact:true}).waitFor({state:'hidden'});const s=await state();assert.ok(s.tasks.filter(t=>t.kind==='update_vehicle_type').every(t=>t.payload.identity==='住户车'));assert.equal(s.tasks.filter(t=>t.payload.billingClass).length,1);assert.deepEqual(s.tasks[0].payload.garageNumbers,{main:'A-021',civil:'R-012'});assert.equal(s.tasks[0].payload.spaceSelection,1);assert.equal(s.calls.find(c=>c.name==='setDeliyunCivilDefenseAuthorization').data.parkingSpace,'R-012');}else{const calls=(await state()).calls.filter(c=>c.url?.endsWith('/garages'));assert.equal(calls.at(-1).data.garageNumbers.civil,'R-012');await box('二期地面').uncheck();assert.equal(await box('二期大车库').isChecked(),false);assert.equal(await box('二期人防车库').isChecked(),false);}
 results.push(`${entry} ${width}: isolated choices, required confirmation, payload, no overflow`);
 }
 await open('adjust','loadError');await page.getByRole('button',{name:'重试读取车位',exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'保存车库授权',exact:true}).isEnabled(),true);await page.getByRole('button',{name:'保存车库授权',exact:true}).click();await page.getByRole('button',{name:'保存车库授权',exact:true}).waitFor({state:'hidden'});results.push('ground-only authorization does not depend on archive availability');
 await open('intake','berth',375);
 await page.getByRole('radio',{name:'置业泊位'}).check();
 const berthModal=page.locator('.ant-modal-content');
 await berthModal.getByRole('radio',{name:'R-012',exact:true}).check();
 await berthModal.getByRole('button',{name:'确认车位'}).click();
 await berthModal.waitFor({state:'hidden'});
 assert.ok(await box('二期地面').isChecked() && await box('二期人防车库').isChecked());
 assert.equal(await box('二期大车库').isChecked(),false);
 assert.deepEqual((await state()).calls.filter(c=>c.url?.endsWith('/garages')).at(-1).data.garageNumbers,{civil:'R-012'});
 await shot('berth-375');
 await open('intake','family',375);await pick('二期大车库','A-021');await pick('二期人防车库','R-012');assert.deepEqual((await state()).calls.filter(c=>c.url?.endsWith('/garages')).at(-1).data.garages,['phase1','main','phase2','civil']);results.push('family registration uses same isolated picker and dependencies');
 await open('intake','saveError',375);await pick('二期大车库','A-021');await page.getByText('受控登记保存失败',{exact:true}).waitFor();await page.getByRole('button',{name:'重试保存授权',exact:true}).click();await page.getByText('受控登记保存失败',{exact:true}).waitFor();assert.equal((await state()).calls.filter(c=>c.url?.endsWith('/garages')).at(-1).data.garageNumbers.main,'A-021');results.push('registration failure retains selected number and original retry payload');
 await open('adjust','empty',375);await box('二期大车库').click();await page.getByText('该车库暂无可选车位，请先完善对应车库档案。',{exact:true}).waitFor();assert.equal(await page.locator('.ant-modal-content').getByRole('button',{name:'确认车位'}).isDisabled(),true);await shot('empty-375');results.push('empty archive blocks confirmation');
 for (const entry of ['adjust','intake']) {
   await open(entry,'malformed',375);
   await box('二期大车库').click();
   const modal=page.locator('.ant-modal-content');
   await modal.getByText('车位列表格式异常，请重试').waitFor();
   assert.ok(await modal.getByRole('button',{name:'确认车位'}).isDisabled());
   await modal.getByRole('button',{name:'重试读取车位'}).click();
   await modal.getByRole('radio',{name:'A-021',exact:true}).waitFor();
 }
 await open('adjust','loadError',375);await box('二期大车库').click();await page.locator('.ant-modal-content').getByRole('alert').waitFor();await shot('read-error-375');await page.locator('.ant-modal-content').getByRole('button',{name:'重试读取车位'}).click();await page.getByRole('radio',{name:'A-021',exact:true}).check();await page.locator('.ant-modal-content').getByRole('button',{name:'确认车位'}).click();results.push('archive load failure and retry');
 await open('adjust','loading',375);await box('二期大车库').click();await page.getByText('正在读取车位…',{exact:true}).waitFor();assert.equal(await page.locator('.ant-modal-content').getByRole('button',{name:'确认车位'}).isDisabled(),true);await shot('loading-375');await page.evaluate(()=>window.__garage.choicesReleased=true);await page.getByRole('radio',{name:'A-021',exact:true}).check();await page.locator('.ant-modal-content').getByRole('button',{name:'确认车位'}).click();results.push('loading cannot confirm');
 for(const scenario of ['failed','waiting']){await open('adjust',scenario,375);await pick('二期大车库','A-021');await page.getByRole('button',{name:'保存车库授权',exact:true}).click();if(scenario==='waiting'){await page.getByRole('button',{name:'现场执行中…',exact:true}).waitFor();assert.equal(await box('二期大车库').isDisabled(),true);await shot('waiting-375');await page.evaluate(()=>window.__garage.released=true);await page.getByRole('button',{name:'现场执行中…',exact:true}).waitFor({state:'hidden'});}else{await page.getByText(/受控写入失败/).waitFor();assert.equal(await box('二期大车库').isDisabled(),true);await shot('failed-375');await page.getByRole('button',{name:'核对原任务（不重复办理）',exact:true}).click();await page.getByText(/受控写入失败/).waitFor();assert.equal((await state()).tasks.length,1);}results.push(`${scenario}: values retained, locked, original task reused`);}
 await open('adjust','typeFailed',375);
 await pick('二期大车库','A-021');await page.getByRole('button',{name:'保存车库授权',exact:true}).click();
 await page.getByText(/车库授权已办理，产权车收费档位待核对/).waitFor();
 assert.equal((await state()).tasks.filter(t=>t.status==='completed'&&t.payload.billingClass).length,0);
 await open('adjust','civilExisting');await page.getByRole('button',{name:'R-OLD · 更换车位',exact:true}).click();await page.getByRole('radio',{name:'R-012',exact:true}).check();await page.locator('.ant-modal-content').getByRole('button',{name:'确认车位'}).click();await page.getByRole('button',{name:'保存车库授权',exact:true}).click();await page.getByRole('button',{name:'保存车库授权',exact:true}).waitFor({state:'hidden'});assert.equal((await state()).calls.find(c=>c.name==='setDeliyunCivilDefenseAuthorization').data.parkingSpace,'R-012');results.push('already authorized civil space change is synchronized');
 assert.deepEqual(errors,[]);fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({fixtureOnly:true,productionSqlDevicesTested:false,results,errors},null,2));
 }catch(e){fs.writeFileSync(path.join(out,'failure.json'),JSON.stringify({message:e.message,stack:e.stack,errors,results},null,2));if(browser)for(const c of browser.contexts())for(const p of c.pages())await p.screenshot({path:path.join(out,'failure.png'),fullPage:true}).catch(()=>{});throw e;}finally{await browser?.close();await new Promise(r=>server.close(r));}
});
