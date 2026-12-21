const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {chromium} = require('playwright-core');
const esbuild = require('node:module').createRequire(require.resolve('vite'))('esbuild');
const app = path.resolve(__dirname,'..');
const out = path.resolve(app,'../../outputs/repair-drawer');
test('工单与收银台共用报修抽屉，预填、选址、改判、核对、失败重试与返回', {timeout:120000}, async()=>{
  const fixture = `
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {BrowserRouter} from 'react-router-dom';
    import WorkOrders from '@/pages/WorkOrders';
    import Cashier from '@/pages/Cashier';
    import {IconSprite} from '@/components/Icon';
    import {auth} from '@/lib/auth';
    import {configure} from '@pms/api-client';
    import '@/styles/design.css';
    import '@/styles/app.css';
    import '@/styles/large.css';
    import '@/styles/guards.css';
    import '@/styles/calendar.css';
    import '@/styles/erp-reference.css';
    auth.setLogin({accessToken:'test.'+btoa(JSON.stringify({exp:Math.floor(Date.now()/1000)+7200}))+'.local',user:{id:1,tenantId:1,name:'测试登记员'}});
    auth.setAccess({scopeAll:true,communityIds:[1],pages:{fees:{view:true,edit:true},business:{view:true,edit:true},repairs:{view:true,edit:true}}},auth.captureIdentity());
    configure({baseURL:'/api/v1',getToken:()=>undefined});
    createRoot(document.getElementById('root')).render(<BrowserRouter><IconSprite/><div id="web"><aside className="side"><div className="brand">邻修 · 隔离验收</div></aside><section className="main"><div className="content">{location.pathname==='/cashier'?<Cashier/>:<WorkOrders/>}</div></section></div></BrowserRouter>);
  `;
  const bundle = await esbuild.build({stdin:{contents:fixture,loader:'tsx',resolveDir:app},bundle:true,format:'esm',minify:true,write:false,jsx:'automatic',outfile:'test.js',
    loader:{'.woff2':'dataurl','.png':'dataurl','.svg':'dataurl'},alias:{'@':path.join(app,'src'),'@pms/api-client':path.join(app,'../../packages/api-client/src/index.ts'),'@pms/shared-types':path.join(app,'../../packages/shared-types/src/index.ts')},
    define:{'process.env.NODE_ENV':'"production"','import.meta.env':'{}','import.meta.env.BASE_URL':'"/"','import.meta.env.VITE_API_BASE_URL':'"/api/v1"'}});
  const assets=Object.fromEntries(bundle.outputFiles.map(f=>['/'+path.basename(f.path),f.contents]));
  const server=require('node:http').createServer((req,res)=>{
    res.setHeader('content-type',req.url.endsWith('.js')?'text/javascript':'text/css');
    res.end(assets[req.url]);
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin='http://127.0.0.1:'+server.address().port;
  const browser=await chromium.launch({channel:'chrome',headless:true});
  fs.mkdirSync(out,{recursive:true});
  try {
    const page=await browser.newPage();
    const errors=[],payloads=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(10000);
    await page.route('**/*',async route=>{
      const req=route.request(),url=new URL(req.url());
      if(url.origin!==origin)return route.abort();
      if(assets[url.pathname])return route.continue();
      if(req.resourceType()==='document')return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/test.css"><div id="root"></div><script type="module" src="/test.js"></script>'});
      const api=url.pathname.replace('/api/v1','');
      const data={
        '/address-tree':[{id:1,name:'测试小区',buildings:[{id:1,lane:'88',buildingNo:'6',houses:[{id:1,roomNo:'301',ownerName:'测试住户',ownerPhone:'13800000000'}]}]}],
        '/repair-types':[{repairType:'menjing',label:'智能化相关',keywords:['闭门器','门禁']},{repairType:'lock',label:'门窗相关',keywords:['锁芯']}],
        '/repair-location-suggestions':{items:[]},
        '/fees/mis/parking/requests':[{id:'1',house_id:1,plate:'演示',state:'ready',fee_code:'14',bills:[]}],
        '/fees/mis/bills':{rows:[],total:0},'/fees/mis/postings/readiness':{enabled:false,methods:[]},
        '/business/household-parking':{deliyun:[],targets:[],localDatabases:[],propertySpaces:[],boundPlates:[],supersededPlates:[]},
        '/access-card-issuance/readiness':{agents:[]},
      };
      if(api==='/repair-requests'){
        payloads.push(req.postDataJSON());
        return payloads.length===1?route.fulfill({status:503,json:{message:'隔离环境模拟失败'}}):route.fulfill({json:{workOrder:{id:7}}});
      }
      return route.fulfill({json:data[api]??[]});
    });
    const click=name=> page.getByRole('button',{name,exact:true}).click();
    const drawer=page.locator('.sheet:has(.new-order-form)');
    const text=drawer.locator('textarea');
    try {
      for(const [width,height] of [[1440,1000],[1024,580],[390,700],[320,500]]){
        await page.setViewportSize({width,height});
        await page.goto(origin+'/work-orders?new=1');
        await click('核对并提交');
        assert.equal(await drawer.locator('[aria-invalid=true]').count(),2);
        await drawer.locator('.ant-select-selector').click();
        await page.getByText('测试小区',{exact:true}).first().click();
        await page.getByText('本小区公共区域',{exact:true}).click();
        await text.fill('闭门器坏');
        await drawer.locator('.order-type.matched').waitFor();
        assert.match(await drawer.locator('.order-type').innerText(),/智能化相关/);
        await drawer.locator('.order-type').click();
        await drawer.locator('.order-choice').last().click();
        assert.match(await drawer.locator('.order-type').innerText(),/门窗相关/);
        await drawer.locator('.order-type').click();await click('恢复自动识别');
        await drawer.getByLabel('手机号').fill('13800000000');
        await page.waitForTimeout(300);
        assert.ok(await drawer.evaluate(el=>{const f=el.querySelector('footer').getBoundingClientRect();return f.bottom<=innerHeight+1&&f.top>0&&el.scrollWidth<=el.clientWidth+1&&el.querySelector('.order-scroll').scrollWidth<=el.querySelector('.order-scroll').clientWidth+1}));
        await drawer.locator('.order-scroll').evaluate(el=>el.scrollTop=0);
        await page.screenshot({path:path.join(out,'web-'+width+'.png')});
        await click('核对并提交');await page.keyboard.press('Escape');assert.equal(await text.inputValue(),'闭门器坏');
        assert.equal(payloads.length,0);
      }
      await page.setViewportSize({width:1440,height:950});
      await page.goto(origin+'/cashier?parkingRequest=1');
      await click('报修');await drawer.locator('.fixed-addr').waitFor();
      await text.fill('闭门器坏');await page.keyboard.press('Escape');await click('报修');
      assert.equal(await text.inputValue(),'闭门器坏');
      await page.waitForTimeout(300);await page.screenshot({path:path.join(out,'cashier.png')});
      await click('核对并提交');await click('提交报修');await drawer.getByText(/隔离环境模拟失败/).waitFor();
      await click('返回修改');assert.equal(await text.inputValue(),'闭门器坏');await click('核对并提交');await click('提交报修');
      await drawer.waitFor({state:'hidden'});
      assert.equal(payloads.length,2);assert.deepEqual(payloads[0],payloads[1]);assert.equal(payloads[1].communityId,1);
      assert.equal(new URL(page.url()).pathname,'/cashier');assert.deepEqual(errors,[]);
    } catch(e) {console.log(e.message,errors);await page.screenshot({path:path.join(out,'failure.png'),timeout:6000}).catch(()=>{});throw e;}
  } finally {await browser.close();server.close();}
});
