const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const esbuild = createRequire(require.resolve('vite/package.json'))('esbuild');
const { chromium } = require('playwright-core');

test('车位及车牌选择后按跨年月份核账，两个费项独立', async () => {
  const app = path.resolve(__dirname, '..');
  const fixture = `import {createRoot} from 'react-dom/client';
    import Panel from './src/components/cashier/ParkingMonthInventory';
    createRoot(document.body.appendChild(document.createElement('main'))).render(<Panel onGenerated={(ids,plate)=>window.generated={ids,plate}} houseId={1}
      feeCode={window.fee} vehicles={[{plateNo:'示例A',validUntil:'2026-12-31'}]}/>);`;
  const mock = `export async function request({url,query,data}) {
    if (url.endsWith('/bindings/1') && data.feeCode===window.fee && data.registrationId==='1') return {plate:data.plate};
    if(url==='/fees/mis/parking/requests'){window.submitted=data;if(window.changed){window.changed=false;window.expiredKey=data.requestKey;return {id:'10',state:'quote_changed',last_error:'首月在预览后已缴费，请重新核对剩余月份和金额'}}return {id:'1',state:'ready',bills:[{action:'reuse',billId:'35'}]};}
    if (query.feeCode!==window.fee) throw Error('费项错误');
    if (url.endsWith('/registrations/1')) return {registrations:[{registrationId:'1',spaceNo:'018',garageCode:'001',officeCode:'01'}]};
    if (url.endsWith('/months/1') && query.registrationId==='1') return {inventory:Array.from({length:Number(query.months)||1},(_,i)=>({period:i?String(203000+i):query.first,action:'reuse',collectCents:window.fee==='04'?15000:6750}))};
    throw Error('意外请求');
  }`;
  const build = await esbuild.build({stdin:{contents:fixture,resolveDir:app,loader:'tsx'},bundle:true,
    write:false,outfile:'fixture.js',jsx:'automatic',alias:{'@':path.join(app,'src')},define:{'process.env.NODE_ENV':'"production"'},
    plugins:[{name:'mock',setup(b){b.onResolve({filter:/^@pms\/api-client$/},()=>({path:'api',namespace:'mock'}));
      b.onLoad({filter:/.*/,namespace:'mock'},()=>({contents:mock}));}}]});
  const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
  try {
    for (const fee of ['04','14']) {
      const page=await browser.newPage({viewport:{width:390,height:680}});
      await page.route('http://localhost/',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><body></body>'}));
      await page.goto('http://localhost/');
      await page.evaluate(f=>window.fee=f,fee);
      await page.addStyleTag({content:build.outputFiles.find(f=>f.path.endsWith('.css')).text});
      await page.addScriptTag({content:build.outputFiles.find(f=>f.path.endsWith('.js')).text});
      await page.getByRole('button',{name:'生成应收'}).click();
      assert.ok(await page.getByLabel('调整实收月数').isVisible());
      if(fee==='14')await page.getByLabel('调整实收月数').check();
      await page.getByLabel('本户车牌').selectOption('示例A');
      if(fee==='14'){
        await page.getByLabel('实收月数',{exact:true}).fill('1');
      }
      await page.getByLabel('开始月份').fill('202612');
      await page.getByRole('button',{name:'12个月',exact:true}).click();
      await page.getByRole('button',{name:'下一页'}).click();assert.equal(await page.locator('tbody tr').count(),2);
      await page.getByLabel('每页').selectOption('50');assert.equal(await page.locator('tbody tr').count(),12);
      await page.getByRole('button',{name:'1个月',exact:true}).click();
      await page.getByLabel('增加一个月').click();
      assert.equal(await page.getByLabel('结束月份').inputValue(),'202701');
      await page.getByText('已有应收',{exact:true}).first().waitFor();
      assert.match(await page.locator('tbody').innerText(),fee==='04'?/150.00/:/67.50/);
      await page.addStyleTag({path:path.join(app,'src/styles/erp-reference.css')});
      for(const width of [320,390,1100]){await page.setViewportSize({width,height:600});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));}
      if(fee==='14'){
        assert.ok(await page.getByLabel('调整实收月数').isChecked());
        assert.equal(await page.getByText('提交特批审批').count(),0);
        await page.getByLabel('实收月数',{exact:true}).fill('1');
        await page.getByRole('button',{name:'生成应收'}).click();
        await page.getByText(/应收已生成/).waitFor();assert.equal(await page.evaluate(()=>window.submitted.paidMonths),1);
      }else{
        await page.evaluate(()=>window.changed=true);
        await page.getByRole('button',{name:'生成应收',exact:true}).click();
        await page.getByText(/预览后已缴费/).waitFor({timeout:5000});
        await page.getByRole('button',{name:'生成应收',exact:true}).click();
        assert.ok(await page.evaluate(()=>window.expiredKey!==window.submitted.requestKey));
        await page.getByText(/应收已生成，尚未收款/).waitFor();
      }
      assert.deepEqual(await page.evaluate(()=>window.generated),{ids:['35'],plate:'示例A'});
      const submitted=await page.evaluate(()=>window.submitted);
      assert.equal(submitted.feeCode,fee);assert.equal(submitted.plate,'示例A');assert.equal(submitted.registrationId,'1');
      await page.close();
    }
  } finally { await browser.close(); }
});
