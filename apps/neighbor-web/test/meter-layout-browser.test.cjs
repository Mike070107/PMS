const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const dist = path.resolve(__dirname, '../dist');
const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

test('抄表表单保留保存入口并聚焦错误，窄屏下长表号和名称不撑宽纠错抽屉', async t => {
  const browser = await chromium.launch({ headless: true, executablePath: fs.existsSync(chrome) ? chrome : undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const access = { isTenantAdmin: true, pages: { meters: { view: true, edit: true } } };
  await page.addInitScript(access => {
    sessionStorage.setItem('pms.admin.token','fixture.'+btoa(JSON.stringify({exp:Date.now()/1000+3600}))+'.signature');
    sessionStorage.setItem('pms.admin.user', JSON.stringify({id:7,tenantId:8,name:'测试'}));
    sessionStorage.setItem('pms.admin.access',JSON.stringify(access));
  }, access);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://localhost') return route.abort();
    const file = path.join(dist, url.pathname);
    if (url.pathname === '/meters') return route.fulfill({ path: path.join(dist,'index.html') });
    if (file.startsWith(dist + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({ path:file });
    let data = { rows:[],total:0,totals:{receivable:0,paid:0,outstanding:0} };
    if (url.pathname.endsWith('/auth/me')) data = { access };
    if (url.pathname.endsWith('/communities')) data = [];
    if (url.pathname.endsWith('/summary')) data = {meters:{active:0,due:0,total:0},readings:{meters_read:0},charges:data.totals};
    if (url.pathname.endsWith('/ocr-samples')) {
      data = { total:1, rows:[{
        id:1, meterNo:'201306075915'.repeat(5), meterName:'东区配电间26/301电表'.repeat(8),
        meterType:'electricity', status:'candidate', confidence:80, integerDigits:6, decimalDigits:2,
        predictedValue:325, correctedValue:326, orientation:0, correctedAt:'2026-12-01T08:00:00Z',
      }] };
    }
    return route.fulfill({ json:{code:0,data} });
  });
  await page.goto('http://localhost/meters');
  await page.getByRole('button',{name:'新增仪表'}).click({timeout:6000});
  const modal = page.locator('.ant-modal-content:visible');
  await modal.waitFor();
  await modal.evaluate(el => Promise.all(el.getAnimations({subtree:true}).filter(a=>a.effect.getTiming().iterations===1).map(a=>a.finished.catch(()=>{}))));
  for (const [width,height] of [[375,667],[320,480],[844,390],[1366,768]]) {
    await page.setViewportSize({width,height});
    const dims = await modal.evaluate(el => ['header','body','footer'].map(part => {
      const node = el.querySelector('.ant-modal-'+part);
      const css = getComputedStyle(node);
      return [node.getBoundingClientRect().bottom,node.scrollWidth-node.clientWidth,css.paddingLeft,css.paddingRight];
    }));
    assert.ok(dims[2][0] <= height, JSON.stringify(dims));
    assert.ok(dims.every(d=>d[1]<=1 && d[2]===dims[0][2] && d[3]===dims[0][3]));
  }
  await modal.locator('.ant-modal-body').evaluate(el=>el.scrollTop=el.scrollHeight);
  await modal.locator('.ant-modal-footer .ant-btn-primary').click();
  await page.waitForFunction(()=>document.activeElement?.id === 'meterNo' && document.activeElement.getAttribute('aria-invalid')==='true',null,{timeout:2500});
  await page.keyboard.press('Escape');
  await modal.waitFor({state:'hidden'});
  await page.setViewportSize({width:320,height:480});
  await page.getByRole('tab', {name:/识别自学习/}).click();
  await page.locator('.ant-table-row:visible').getByRole('button',{name:/查\s*看/}).click({timeout:5000});
  const body = page.locator('.meter-sample .ant-drawer-body');
  await body.getByText('人工纠正', {exact:false}).waitFor();
  assert.ok(await body.evaluate(el=>el.scrollWidth === el.clientWidth));
  assert.ok(await body.locator('.meter-id').evaluateAll(nodes=>nodes.length>=2 && nodes.every(el=>{
    el.scrollLeft=el.scrollWidth;
    return getComputedStyle(el).whiteSpace==='nowrap' && el.scrollLeft>0;
  })));
  await page.locator('.meter-sample .ant-drawer-footer button').click();
  await body.waitFor({state:'hidden'});
});
