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
    createRoot(document.body.appendChild(document.createElement('main'))).render(<Panel houseId={1}
      feeCode={window.fee} vehicles={[{plateNo:'示例A',validUntil:'2026-12-31'}]}/>);`;
  const mock = `export async function request({url,query,data}) {
    if (url.endsWith('/bindings/1') && data.feeCode===window.fee && data.registrationId==='1') return {plate:data.plate};
    if (query.feeCode!==window.fee) throw Error('费项错误');
    if (url.endsWith('/registrations/1')) return {registrations:[{registrationId:'1',spaceNo:'018',garageCode:'001',officeCode:'01'}]};
    if (url.endsWith('/months/1') && query.registrationId==='1') return {inventory:[{period:query.first,action:'reuse',collectCents:window.fee==='04'?15000:6750}]};
    throw Error('意外请求');
  }`;
  const build = await esbuild.build({stdin:{contents:fixture,resolveDir:app,loader:'tsx'},bundle:true,
    write:false,jsx:'automatic',alias:{'@':path.join(app,'src')},define:{'process.env.NODE_ENV':'"production"'},
    plugins:[{name:'mock',setup(b){b.onResolve({filter:/^@pms\/api-client$/},()=>({path:'api',namespace:'mock'}));
      b.onLoad({filter:/.*/,namespace:'mock'},()=>({contents:mock}));}}]});
  const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
  try {
    for (const fee of ['04','14']) {
      const page=await browser.newPage({viewport:{width:390,height:680}});
      await page.evaluate(f=>window.fee=f,fee);
      await page.addScriptTag({content:build.outputFiles[0].text});
      await page.getByRole('button',{name:'查询车位及续费月份'}).click();
      await page.getByLabel('本户车牌').selectOption('示例A');
      await page.getByLabel('开始月份').fill('202612');
      await page.getByLabel('增加一个月').click();
      assert.equal(await page.getByLabel('结束月份').inputValue(),'202701');
      await page.getByText('已有应收',{exact:true}).waitFor();
      assert.match(await page.locator('tbody').innerText(),fee==='04'?/150.00/:/67.50/);
      await page.close();
    }
  } finally { await browser.close(); }
});
