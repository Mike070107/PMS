const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http'),{createRequire}=require('node:module');
const app=path.resolve(__dirname,'..'),esbuild=createRequire(require.resolve('vite/package.json'))('esbuild'),{chromium}=require('playwright-core');
test('真实MIS收款组件：提示/金额/按钮不被商品区裁切，账单独立滚动且不影响停车卡片',{timeout:90000},async()=>{
 const base='C:/Users/Administrator/AppData/Local/hermes/cache/scratch/pms-mis-card-evidence';fs.mkdirSync(base,{recursive:true});const dir=fs.mkdtempSync(path.join(base,'run-'));
 const fixture=`import React from 'react';import{createRoot}from'react-dom/client';import Panel from './src/components/cashier/MisCollectionPanel';${['design','app','large','guards','calendar','erp-reference'].map(n=>`import './src/styles/${n}.css';`).join('')}
 document.documentElement.style.setProperty('--f','"Microsoft YaHei",sans-serif');const scenario=window.__scenario;const count=scenario==='blocked'?0:scenario==='many'?30:1;const bills=Array.from({length:count},(_,i)=>({id:String(i+1),amountCents:10000,feeName:'合成物业费账单',period:'合成测试期间'}));const root=createRoot(document.getElementById('root'));const render=()=>root.render(<main style={{padding:12}}><div style={{maxWidth:390,margin:'0 auto'}} data-panel><Panel houseId={1} label="物业费" bills={bills} onSaved={()=>{throw Error('不应产生真实收款')}}/></div><div className="card cart2" style={{maxWidth:390,margin:'24px auto'}} data-parking><div className="cartHd">停车组件隔离检查（合成夹具）</div><div className="cartBody">{Array.from({length:30},(_,i)=><p key={i}>停车条目 {i+1}</p>)}</div></div></main>);render();window.updateBill=amount=>{bills[0]={...bills[0],amountCents:amount};render()};`;
 const api=`export function request(c){window.__requests.push({method:c.method||'GET',url:c.url});if(c.url==='/fees/mis/postings/readiness')return Promise.resolve({enabled:window.__scenario!=='blocked',methods:['cash','wechat','alipay'],reason:window.__scenario==='blocked'?'当前员工的MIS收款人/收款方式映射尚未核实，不可收款':'已核实（合成测试）'});if(c.url==='/fees/mis/postings/preflight'&&window.__rejectOnce){window.__rejectOnce=false;return Promise.reject({httpStatus:409,message:'合成核验异常'})}if(c.url==='/fees/mis/postings/preflight')return Promise.resolve({ok:true,collectorName:'合成工作人员',collectorPrefilled:true,collectorChanged:true});throw Error('夹具禁止其他业务调用')}`;
 const mocks={'@pms/api-client':api,'@/lib/auth':`export function useSession(){return {user:{id:1,name:'合成工作人员'},actingTenant:{id:1},generation:1,access:{scopeAll:true,communityIds:[]}}}`,'@/lib/perm':`export function can(){return window.__scenario!=='readonly'}`};
 const build=await esbuild.build({stdin:{contents:fixture,resolveDir:app,loader:'tsx'},bundle:true,format:'iife',jsx:'automatic',outdir:dir,entryNames:'fixture',write:false,alias:{'@':path.join(app,'src')},define:{'process.env.NODE_ENV':'"development"','import.meta.env.BASE_URL':'"/"'},plugins:[{name:'synthetic-readonly-transport',setup(b){b.onResolve({filter:/@pms\/api-client|[\\/]lib[\\/](auth|perm)$/},a=>({path:a.path.includes('api-client')?'@pms/api-client':a.path.endsWith('auth')?'@/lib/auth':'@/lib/perm',namespace:'mock'}));b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path],loader:'js'}))}}]});for(const f of build.outputFiles)fs.writeFileSync(f.path,f.contents);
 // stdin output is named stdin unless explicitly supplied via sourcefile.
 const js=fs.readdirSync(dir).find(n=>n.endsWith('.js')),css=fs.readdirSync(dir).find(n=>n.endsWith('.css'));
 fs.writeFileSync(path.join(dir,'index.html'),`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="${css}"><div id="root"></div><script src="${js}"></script>`);
 const files=new Set(['index.html',js,css]);const server=http.createServer((req,res)=>{const name=req.url.split('?')[0].slice(1);if(!files.has(name)){res.writeHead(404);return res.end()}res.setHeader('Content-Type',name.endsWith('.js')?'text/javascript':name.endsWith('.css')?'text/css':'text/html;charset=utf-8');res.end(fs.readFileSync(path.join(dir,name)))});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});const evidence=[];
 try{for(const width of [1440,390,320])for(const scenario of ['blocked','enabled','many','readonly']){
  const page=await browser.newPage({viewport:{width,height:width<=390?640:1000},hasTouch:width<=390,isMobile:width<=390});const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.addInitScript(s=>{window.__scenario=s;window.__requests=[]},scenario);await page.goto(`http://127.0.0.1:${server.address().port}/index.html`);await page.waitForFunction(()=>document.querySelector('[data-panel]')?.innerText.includes('合成工作人员')&&!document.body.innerText.includes('正在核对当前员工'));
  if(['enabled','many'].includes(scenario))await page.getByText(/将使用当前登录账号/).waitFor();
  if(width===390&&scenario==='blocked')await page.locator('[data-panel]').screenshot({path:path.join(dir,'mis-blocked-390.png')});
  const g=await page.evaluate(()=>{const body=document.querySelector('[data-panel] .cartBody'),style=getComputedStyle(body),p=body.querySelector('p'),r=body.getBoundingClientRect(),footer=body.lastElementChild.getBoundingClientRect(),billList=body.querySelector('.mis-collection-bills'),parking=getComputedStyle(document.querySelector('[data-parking] .cartBody'));return{width:innerWidth,pageWidth:document.documentElement.scrollWidth,paddingLeft:parseFloat(style.paddingLeft),paddingRight:parseFloat(style.paddingRight),maxHeight:style.maxHeight,overflowY:style.overflowY,bodyClient:body.clientHeight,bodyScroll:body.scrollHeight,pLeft:p.getBoundingClientRect().left-r.left,footerBottom:footer.bottom,bodyBottom:r.bottom,billClient:billList?.clientHeight,billScroll:billList?.scrollHeight,parkingMaxHeight:parking.maxHeight}});evidence.push({scenario,...g});
  assert.ok(g.paddingLeft>=16&&g.paddingRight>=16,'MIS办理区必须有独立水平内边距：'+JSON.stringify(g));assert.equal(g.maxHeight,'none','收款提示和确认按钮不能沿用商品区280px上限');assert.ok(g.bodyScroll<=g.bodyClient+1,'整个办理区不应内部滚动/裁切');assert.ok(g.footerBottom<=g.bodyBottom+1,'底部业务提示必须在办理区内完整可达');assert.ok(g.pageWidth<=width+1,'不能撑宽页面');assert.equal(g.parkingMaxHeight,'280px','不得修改停车卡片的共用样式');
  const confirm=page.getByRole('button',{name:/确认(?:实收|收款)/});assert.equal(await confirm.isEnabled(),['enabled','many'].includes(scenario),'足额现金默认就绪，员工映射和只读权限仍须满足');
  if(scenario==='enabled'){
    assert.equal(await page.getByRole('button',{name:'现金',exact:true}).locator('svg ellipse').count(),1);
    const cash=page.getByLabel('收款（元）');
    assert.equal(await cash.inputValue(),'100.00');
    await cash.fill('99.99');
    assert.equal(await confirm.isEnabled(),false);
    await page.getByRole('button',{name:/微信/}).click();
    assert.equal(await cash.count(),0);
    await page.getByText(/将使用当前登录账号/).waitFor();assert.equal(await page.getByRole('button',{name:/确认收款.*100\.00/}).isEnabled(),true);
    await page.evaluate(()=>{window.__rejectOnce=true});
    const alipay=page.getByRole('button',{name:/支付宝/});
    if(width<=390) await alipay.tap(); else await alipay.click();
    await page.getByText(/支付宝核验未通过/).waitFor();
    assert.equal(await confirm.isEnabled(),false);
    if(width<=390) await alipay.tap(); else await alipay.click();
    assert.equal(await cash.count(),0);
    await page.getByText(/将使用当前登录账号/).waitFor();
    assert.equal(await confirm.isEnabled(),true);
    await page.getByRole('button',{name:/现金/}).click();
    assert.equal(await cash.inputValue(),'100.00');
    await cash.fill('150.00');
    await page.evaluate(()=>window.updateBill(12000));
    await page.waitForFunction(()=>document.querySelector('input[inputmode=decimal]')?.value==='120.00');
    assert.equal(await page.getByRole('button',{name:/确认实收.*120\.00/}).isEnabled(),true);
  }
  if(['enabled','many'].includes(scenario)){await page.getByLabel('收款（元）').fill('3000.00');assert.equal(await confirm.isEnabled(),true);if(scenario==='many'){assert.ok(g.billScroll>g.billClient,'多账单必须仅列表滚动');await page.locator('.mis-collection-bills').evaluate(e=>{e.scrollTop=e.scrollHeight});await page.getByText('本次应收',{exact:true}).scrollIntoViewIfNeeded();assert.equal(await confirm.isEnabled(),true)}}
  assert.ok((await page.evaluate(()=>window.__requests)).every(r=>r.method==='GET'||r.url==='/fees/mis/postings/preflight'),'测试不能创建收款或业务写请求');assert.deepEqual(errors,[]);await page.close();
 }}finally{await browser.close();await new Promise(r=>server.close(r));fs.writeFileSync(path.join(dir,'geometry.json'),JSON.stringify(evidence,null,2));console.log('evidence',dir)}
});
