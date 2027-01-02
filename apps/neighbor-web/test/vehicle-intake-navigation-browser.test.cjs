const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { createRequire } = require('node:module');
const { chromium } = require('playwright-core');
const app = path.resolve(__dirname, '..');
const evidence = path.resolve(app, '../../outputs/vehicle-intake-navigation-20261111');
const esbuild = createRequire(require.resolve('vite'))('esbuild');
let built;
async function fixture(width = 1440) {
  built ||= await esbuild.build({ entryPoints: [path.join(__dirname, 'vehicle-intake-navigation-fixture.tsx')], bundle: true, write: false, format: 'iife', jsx: 'automatic', outfile: 'fixture.js', alias: { '@': path.join(app, 'src'), '@pms/api-client': path.join(__dirname, 'vehicle-intake-navigation-transport.ts'), '@pms/shared-types': path.resolve(app, '../../packages/shared-types/src/index.ts') }, define: { 'import.meta.env.VITE_API_BASE_URL': '"/api/v1"', 'import.meta.env.BASE_URL': '"/"', 'import.meta.env.VITE_LEGACY_BASE': '""', 'process.env.NODE_ENV': '"development"' }, plugins: [{ name: 'only-auth-and-permission', setup(build) {
    build.onResolve({ filter: /^@\/lib\/(auth|perm)$/ }, a => ({ path: a.path, namespace: 'auth-fixture' }));
    build.onLoad({ filter: /.*/, namespace: 'auth-fixture' }, a => ({ contents: a.path.endsWith('/perm') ? 'export const can=()=>true;' : `import {session} from '${path.join(__dirname, 'vehicle-intake-navigation-transport.ts').replace(/\\/g, '/')}';export const useSession=()=>session;export const auth={captureIdentity:()=>session,isCurrent:v=>v===session};`, loader: 'js', resolveDir: app }));
  } }] });
  fs.mkdirSync(evidence, { recursive: true });
  const server = http.createServer((req, res) => {
    const ext = req.url === '/fixture.js' ? 'js' : req.url === '/fixture.css' ? 'css' : 'html';
    res.setHeader('Content-Type', { js: 'text/javascript', css: 'text/css', html: 'text/html; charset=utf-8' }[ext]);
    res.end(ext === 'html' ? '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script src="/fixture.js"></script>' : built.outputFiles.find(f => f.path.endsWith('.' + ext)).contents);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: process.env.PMS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
  const page = await browser.newPage({ viewport: { width, height: 1000 }, timezoneId: 'Asia/Shanghai' });
  page.setDefaultTimeout(4000);
  const origin = `http://127.0.0.1:${server.address().port}`;
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', r => r.request().url().startsWith(origin + '/') ? r.continue() : r.abort());
  return { page, origin, errors, close: async () => { await browser.close(); await new Promise(resolve => server.close(resolve)); } };
}
const calls = page => page.evaluate(() => window.__calls);
const navigate = (page, url) => page.evaluate(url => window.__navigate(url), url);
async function shot(page, name) { await page.screenshot({ path: path.join(evidence, name + '.png'), fullPage: true, animations: 'disabled' }); }
async function noOverflow(page) { assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, 'page must not overflow at narrow width'); }
async function openCreation(page, kind = 'paid') {
  await page.getByRole('button', { name: '新车登记', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新车登记', exact: true });
  await dialog.locator('.ant-select-selector').click();
  await page.locator('.ant-cascader-menu-item[data-path-key="1"]').click();
  await page.locator('.ant-cascader-menu-item[data-path-key="1__RC_CASCADER_SPLIT__11"]').click();
  await page.locator('.ant-cascader-menu-item').filter({ hasText: '901' }).click();
  if (kind === 'family') await dialog.getByRole('button', { name: '亲情车（免费）', exact: true }).click();
  return dialog;
}
async function create(page, kind = 'paid') {
  const dialog = await openCreation(page, kind);
  await dialog.getByRole('button', { name: '工作人员直接登记', exact: true }).click();
  await dialog.getByLabel('车牌号码（必填）').waitFor();
  return dialog;
}

test('车辆管理离开未完成登记后同房重入，另办一辆须单独点击', async () => {
  const f = await fixture(1440), { page } = f;
  try {
    await page.goto(f.origin + '/vehicles');
    await create(page);
    await navigate(page, '/plates');
    await navigate(page, '/vehicles');
    const dialog = await create(page);
    const creates = async () => (await calls(page)).filter(c => c.method === 'POST' && c.url === '/vehicle-intakes');
    const requests = await creates();
    assert.deepEqual(requests.map(c => [c.data.houseId, c.data.anotherVehicle]), [[501, false], [501, false]]);
    await dialog.getByRole('button', { name: '为同户另办一辆车', exact: true }).click();
    await page.waitForFunction(() => window.__calls.some(c => c.url === '/vehicle-intakes' && c.data?.anotherVehicle === true));
    assert.equal((await creates())[2].data.houseId, 501);
  } finally { await f.close(); }
});

for (const width of [1440, 390]) test(`商铺在车辆管理和收银台直达登记并按商铺收款 (${width})`, { timeout: 60000 }, async () => {
  const f = await fixture(width); const { page, origin } = f;
  try {
    await page.goto(origin + '/vehicles');
    await page.getByRole('button', { name: '新车登记', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '新车登记', exact: true });
    await dialog.locator('.ant-select-selection-search-input').fill('S-08');
    await page.locator('.ant-cascader-menu-item').filter({ hasText: '建行' }).first().waitFor();
    await dialog.locator('.ant-select-selection-search-input').press('Enter');
    assert.match(await dialog.locator('.ant-select-selector').innerText(), /建行/);
    assert.doesNotMatch(await dialog.locator('.ant-select-selector').innerText(), /号楼/);
    assert.equal(await dialog.getByRole('button', { name: '亲情车（免费）', exact: true }).count(), 0);
    await shot(page, `shop-vehicle-address-${width}`);
    await dialog.getByRole('button', { name: '工作人员直接登记', exact: true }).click();
    await dialog.getByLabel('车牌号码（必填）').waitFor();
    const vehicleCreate = (await calls(page)).find(call => call.url === '/vehicle-intakes' && call.method === 'POST');
    assert.equal(vehicleCreate.data.shopBuildingId, 34);
    assert.equal(vehicleCreate.data.houseId, undefined);

    await page.goto(origin + '/cashier');
    await page.locator('.ant-select-selection-search-input').fill('建行');
    await page.locator('.ant-cascader-menu-item').filter({ hasText: '建行' }).first().click();
    await page.getByRole('button', { name: '新办车牌（付费）', exact: true }).click();
    await page.getByRole('button', { name: '工作人员直接登记', exact: true }).click();
    await page.getByLabel('车牌号码（必填）').fill('沪A12345');
    await page.getByLabel('联系手机（必填）').fill('13900000000');
    await page.getByRole('button', { name: '保存资料，进入预览', exact: true }).click();
    await page.getByRole('button', { name: '资料无误，通过', exact: true }).click();
    await page.getByRole('button', { name: '现金', exact: true }).click();
    if(await page.getByLabel('收款（元）').count())await page.getByLabel('收款（元）').fill('1800.00');
    await page.getByRole('button', { name: /收费并办理 ·|确认实收 ·/ }).click();
    await page.getByText('收款已登记', { exact: true }).waitFor();
    const actions = await calls(page);
    for (const endpoint of ['/vehicle-intakes', '/business/complete']) {
      const posted = actions.find(call => call.method === 'POST' && call.url === endpoint);
      assert.equal(posted.data.shopBuildingId, 34);
      assert.equal(posted.data.houseId, undefined);
    }
    assert.equal(actions.some(call => call.url === '/business/household-parking'), false);
    await shot(page, `shop-cashier-paid-${width}`); await noOverflow(page);
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

test('门禁卡按商铺选择，绑定后刷新仍可查看', { timeout: 20000 }, async () => {
  const f = await fixture(390); const { page, origin } = f;
  try {
    await page.goto(origin + '/access-cards');
    await page.locator('.ant-select-selector').click();
    await page.locator('.ant-cascader-menu-item[data-path-key="1"]').click();
    await page.locator('.ant-cascader-menu-item[data-path-key="1__RC_CASCADER_SPLIT__34"]').click();
    await page.getByText('商铺门禁卡', { exact: true }).waitFor();
    assert.match(await page.locator('.ant-select-selector').innerText(), /建行/);
    await page.getByLabel('已发门禁卡').selectOption('98');
    await page.getByRole('button', { name: '关联门禁卡', exact: true }).click();
    await page.getByText('AB123456 · 在用', { exact: true }).waitFor();
    await page.getByRole('button', { name: '刷新发卡记录', exact: true }).click();
    await page.getByText('AB123456 · 在用', { exact: true }).waitFor();
    const actions = await calls(page);
    assert.equal(actions.filter(call => call.method === 'POST' && call.url === '/access-card-issuance/shops/34/cards/98').length, 1);
    assert.equal(actions.some(call => call.url === '/access-card-issuance/cards/history'), false);
    await shot(page, 'shop-card-linked-390'); await noOverflow(page);
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

for (const width of [1440, 390]) test(`Vehicles unique query household prefills registration with stable ID (${width})`, async () => {
  const f = await fixture(width); const { page, origin } = f;
  try {
    await page.goto(origin + '/vehicles');
    await page.evaluate(() => { window.__queryResults = { '198/8/901': { rows: ['parking1', 'parking2'].map(database => ({ database, fields: { CarNo: '浙ADD422' }, pmsMatch: { houseId: 501, userId: 701, name: '合成住户', matchedBy: 'room' } })) } }; });
    const search = page.locator('.hsearch input');
    await search.fill('198/8/901'); await search.press('Enter');
    await page.getByText(/查询「198\/8\/901」/).waitFor();
    await page.getByRole('button', { name: '新车登记', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '新车登记', exact: true });
    assert.match(await dialog.locator('.ant-select-selector').innerText(), /901/);
    assert.equal(await dialog.getByRole('button', { name: '工作人员直接登记', exact: true }).isDisabled(), false);
    await shot(page, `vehicles-prefilled-${width}`); await noOverflow(page);
    await dialog.getByRole('button', { name: '工作人员直接登记', exact: true }).click();
    await dialog.getByLabel('车牌号码（必填）').waitFor();
    assert.equal((await calls(page)).find(c => c.url === '/vehicle-intakes' && c.method === 'POST').data.houseId, 501);
    assert.equal(f.errors.length, 0, f.errors.join('\n'));
  } finally { await f.close(); }
});

test('Vehicles ambiguous, unmatched, stale, failed and out-of-scope queries never preselect a household', { timeout: 30000 }, async () => {
  const f = await fixture(); const { page, origin } = f;
  try {
    await page.goto(origin + '/vehicles');
    for (const scenario of ['multiple', 'missing', 'outside', 'mismatch', 'disabled', 'failed', 'edited']) {
      await page.evaluate(scenario => {
        const ids = scenario === 'multiple' ? [501, 502] : [scenario === 'outside' ? 999 : 501];
        window.__queryResults = { [scenario]: { status: scenario === 'failed' ? 'failed' : 'completed', rows: ids.map((houseId, i) => ({ database: 'parking1', fields: { CarNo: '浙ADD42' + i }, pmsMatch: scenario === 'missing' ? null : { houseId, userId: 701, name: '合成住户', matchedBy: 'room', ...(scenario === 'disabled' ? { status: 'disabled' } : {}), ...(scenario === 'mismatch' ? { house: { id: 502 } } : {}) } })) } };
      }, scenario);
      const search = page.locator('.hsearch input');
      await search.fill(scenario); await search.press('Enter');
      await page.getByText(`查询「${scenario}」`, { exact: false }).waitFor();
      if (scenario === 'edited') await search.fill('尚未查询的其他住户');
      await page.getByRole('button', { name: '新车登记', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '新车登记', exact: true });
      assert.equal(await dialog.getByRole('button', { name: '工作人员直接登记', exact: true }).isDisabled(), true, scenario);
      await dialog.getByRole('button', { name: /关闭/ }).click();
    }
    assert.equal((await calls(page)).filter(c => c.url === '/vehicle-intakes' && c.method === 'POST').length, 0);
    assert.equal(f.errors.length, 0, f.errors.join('\n'));
  } finally { await f.close(); }
});

test('Vehicles pending result does not overwrite manual household selection', async () => {
  const f = await fixture(); const { page, origin } = f;
  try {
    await page.goto(origin + '/vehicles');
    await page.evaluate(() => { window.__queryResults = { '198/8/902': { rows: [{ database: 'parking1', fields: { CarNo: '浙ADD422' }, pmsMatch: { houseId: 502, userId: 702, matchedBy: 'room' } }] } }; window.__waitFor = ['GET /mock/parking-query/198/8/902']; });
    await page.locator('.hsearch input').fill('198/8/902'); await page.locator('.hsearch input').press('Enter');
    await page.waitForFunction(() => !!window.__holds['GET /mock/parking-query/198/8/902']);
    const dialog = await openCreation(page);
    await page.evaluate(() => { window.__waitFor = []; window.__release('GET /mock/parking-query/198/8/902'); });
    await page.getByText(/查询「198\/8\/902」/).waitFor();
    assert.match(await dialog.locator('.ant-select-selector').innerText(), /901/);
    await dialog.getByRole('button', { name: /关闭/ }).click();
    await page.getByRole('button', { name: '新车登记', exact: true }).click();
    assert.match(await dialog.locator('.ant-select-selector').innerText(), /902/);
    await dialog.locator('.ant-select-selector').click();
    await page.locator('.ant-cascader-menu-item').filter({ hasText: '901' }).click();
    assert.match(await dialog.locator('.ant-select-selector').innerText(), /901/);
    assert.equal(f.errors.length, 0, f.errors.join('\n'));
  } finally { await f.close(); }
});

test('precise intake links open waiting registration instead of hiding it behind submitted filter', async () => {
  const f = await fixture(); const { page, origin } = f;
  try {
    await page.goto(origin + '/plates?intakeId=61');
    await page.getByRole('heading', { name: '车牌登记审核', exact: true }).waitFor();
    assert.equal(f.errors.length, 0, f.errors.join('\n'));
    await page.getByRole('region', { name: '本次登记 #61' }).waitFor();
    assert.ok((await calls(page)).some(c => c.url === '/vehicle-intakes/61'));
    assert.equal(f.errors.length, 0, f.errors.join('\n'));
  } finally { await f.close(); }
});

test('creation in flight locks household and type and collapses double-clicks', { timeout: 12000 }, async () => {
  const f = await fixture(390); const { page, origin } = f;
  try {
    await page.goto(origin + '/vehicles');
    const dialog = await openCreation(page);
    await page.evaluate(() => { window.__waitFor = ['POST /vehicle-intakes']; });
    await dialog.getByRole('button', { name: '工作人员直接登记', exact: true }).evaluate(b => { b.click(); b.click(); });
    await page.waitForFunction(() => !!window.__holds['POST /vehicle-intakes']);
    assert.equal(await dialog.getByRole('button', { name: '亲情车（免费）', exact: true }).isDisabled(), true);
    assert.ok(await dialog.locator('.ant-select-disabled').count());
    assert.equal((await calls(page)).filter(c => c.url === '/vehicle-intakes' && c.method === 'POST').length, 1);
    await page.evaluate(() => { window.__waitFor = []; window.__release('POST /vehicle-intakes'); });
    await dialog.getByLabel('车牌号码（必填）').waitFor();
    assert.equal((await calls(page)).find(c => c.url === '/vehicle-intakes' && c.method === 'POST').data.kind, 'paid');
    assert.equal(f.errors.length, 0, f.errors.join('\n'));
  } finally { await f.close(); }
});

test('payment preflight rejects a registration changed to paid or family after navigation; transport failure retains cart', { timeout: 30000 }, async () => {
  const f = await fixture(); const { page, origin } = f;
  try {
    await page.goto(origin + '/vehicles');
    await page.evaluate(() => { Object.assign(window.__intakes[61], { status: 'approved', plate: '沪A12345', submittedAt: '2026-11-17T09:00:00Z', reviewedAt: '2026-11-17T09:01:00Z' }); });
    await navigate(page, '/cashier?intakeId=61');
    await page.getByRole('button', { name: '现金', exact: true }).click();
    if(await page.getByLabel('收款（元）').count())await page.getByLabel('收款（元）').fill('1800.00');
    await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(b => /收费并办理 ·|确认实收 ·/.test(b.textContent) && !b.disabled));
    await page.evaluate(() => { window.__failures['POST /business/complete'] = '合成网络失败，保留原登记和收费选择'; });
    await page.getByRole('button', { name: /收费并办理 ·|确认实收 ·/ }).click();
    await page.getByText('合成网络失败，保留原登记和收费选择', { exact: false }).waitFor();
    assert.equal(await page.getByRole('button', { name: /收费并办理 ·|确认实收 ·/ }).isDisabled(), false);
    assert.ok((await page.locator('.cartFoot').innerText()).includes('现金'));
    await page.evaluate(() => { delete window.__failures['POST /business/complete']; window.__intakes[61].transaction = { ...window.__intakes[65].transaction }; });
    await page.getByRole('button', { name: /收费并办理 ·|确认实收 ·/ }).click();
    await page.getByRole('region', { name: '本次登记 #61' }).getByText('已收款 ·', { exact: false }).waitFor();
    assert.equal(await page.getByRole('button', { name: /收费并办理 ·|确认实收 ·/ }).isDisabled(), true);
    assert.equal((await calls(page)).filter(c => c.url === '/business/complete').length, 1, 'preflight must stop a second payment attempt');
    await navigate(page, '/cashier');
    await page.evaluate(() => { window.__intakes[61].transaction = null; });
    await page.evaluate(() => { Object.assign(window.__intakes[61], { status: 'approved', plate: '沪A12345', submittedAt: '2026-11-17T09:00:00Z', reviewedAt: '2026-11-17T09:01:00Z' }); });
    await navigate(page, '/cashier?intakeId=61');
    await page.getByRole('button', { name: '现金', exact: true }).click();
    if(await page.getByLabel('收款（元）').count())await page.getByLabel('收款（元）').fill('1800.00');
    await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(b => /收费并办理 ·|确认实收 ·/.test(b.textContent) && !b.disabled));
    await page.evaluate(() => { window.__intakes[61].kind = 'family'; });
    await page.getByRole('button', { name: /收费并办理 ·|确认实收 ·/ }).click();
    await page.getByText('本次为免费亲情车，无需收费', { exact: false }).waitFor();
    assert.equal((await calls(page)).filter(c => c.url === '/business/complete').length, 1, 'converted family is never submitted to payment');
    assert.equal(f.errors.length, 0, f.errors.join('\n'));
  } finally { await f.close(); }
});

for (const width of [1440, 390]) {
  test(`real creation -> original intake cart -> explicit payment (${width})`, { timeout: 30000 }, async () => {
    const f = await fixture(width); const { page, origin } = f;
    try {
      await page.goto(origin + '/vehicles');
      const dialog = await create(page);
      assert.equal(await dialog.getByRole('button', { name: '新办车牌（按月收费）', exact: true }).count(), 0, 'type locked after create');
      await shot(page, `vehicles-created-${width}`); await noOverflow(page);
      assert.ok(page.url().endsWith('/vehicles'), 'registration and payment stay inside Vehicles');
      assert.equal(await dialog.getByRole('button', { name: '去收银台收费', exact: true }).count(), 0);
      assert.equal((await calls(page)).filter(c => c.url === '/business/complete').length, 0);
      assert.equal(await dialog.locator('.cart2 .cartItem').count(), 0, '收费区在资料提交前没有收费项目');
      await dialog.getByRole('button', { name: '保存资料，进入预览', exact: true }).click();
      assert.equal(await dialog.getByLabel('车牌号码（必填）',{exact:false}).getAttribute('aria-invalid'),'true');
      await dialog.getByLabel('车牌号码（必填）',{exact:false}).fill('沪A12345');
      await page.getByLabel('联系手机（必填）').fill('13900000000');
      await page.getByRole('button', { name: '保存资料，进入预览', exact: true }).click();
      await page.getByRole('button', { name: '资料无误，通过', exact: true }).click();
      await page.waitForFunction(() => window.__calls.some(c => c.url === '/business/estimate'));
      const payButton = page.getByRole('button', { name: /收费并办理 ·|确认实收 ·/ });
      await page.getByRole('button', { name: '现金', exact: true }).click();
    if(await page.getByLabel('收款（元）').count())await page.getByLabel('收款（元）').fill('1800.00');
      await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(b => /收费并办理 ·|确认实收 ·/.test(b.textContent) && !b.disabled));
      await shot(page, `cashier-ready-${width}`); await noOverflow(page);
      assert.equal((await calls(page)).filter(c => c.url === '/business/complete').length, 0, 'never auto-pay');
      await page.evaluate(() => { window.__waitFor = ['POST /business/complete']; });
      await payButton.click();
      await page.waitForFunction(() => !!window.__holds['POST /business/complete']);
      await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(b => b.textContent === '为同户另办一辆车' && b.disabled));
      assert.equal(await dialog.getByRole('button', { name: '为同户另办一辆车', exact: true }).isDisabled(), true);
      await page.keyboard.press('Escape');
      assert.equal(await dialog.isVisible(), true, 'cannot close and lose payment result while submitting');
      await page.evaluate(() => { window.__waitFor = []; window.__release('POST /business/complete'); });
      await page.getByText('收款已登记', { exact: true }).waitFor();
      assert.ok(page.url().endsWith('/vehicles'), 'payment result remains in original Vehicles sheet');
      assert.equal(await dialog.getByRole('button', { name: '换一户', exact: true }).count(), 0);
      await shot(page, `cashier-success-${width}`); await noOverflow(page);
      const log = await calls(page);
      const payload = log.find(c => c.url === '/business/complete');
      assert.equal(payload.data.intakeId, 71, 'cart preserves the exact create intake ID');
      assert.equal(payload.data.houseId, 501); assert.equal(payload.data.ownerId, 701);
      assert.equal(log.filter(c => c.url === '/vehicle-intakes' && c.method === 'POST').length, 1, 'no second create');
      assert.equal(log.some(c => c.url === '/business/search'), false, 'no label parsing / guessed-owner search');
      assert.equal(f.errors.length, 0, f.errors.join('\n'));
      fs.writeFileSync(path.join(evidence, `payment-calls-${width}.json`), JSON.stringify(log, null, 2));
    } finally { await f.close(); }
  });

  test(`inline family cancellation retains QR and reason on failure and never navigates (${width})`, { timeout: 25000 }, async () => {
    const f = await fixture(width); const { page, origin } = f;
    try {
      await page.goto(origin + '/vehicles');
      const dialog = await create(page, 'family');
      assert.equal(await dialog.getByRole('button', { name: '去收银台收费', exact: true }).count(), 0);
      assert.equal(await dialog.locator('.cart2').count(),0);
      await shot(page, `family-registration-${width}`);
      const plate = dialog.locator('.registration-plate .in');
      assert.equal(await dialog.locator('.registration-house').evaluate(header => {
        const probe = document.createElement('span');
        probe.style.backgroundColor = 'var(--acc)';
        header.append(probe);
        const matches = getComputedStyle(header).backgroundColor === getComputedStyle(probe).backgroundColor;
        probe.remove();
        return matches;
      }), true, 'registration header follows the active PMS theme');
      const toggle = dialog.getByRole('button', { name:'点选车牌', exact:true });
      await toggle.click();
      assert.equal(await dialog.locator('.intake-plate-slots, .intake-plate-actions output').count(), 0);
      await dialog.locator('.intake-plate-keys').getByRole('button',{name:'沪',exact:true}).click();
      assert.equal(await plate.inputValue(),'沪');
      await plate.press('End');
      await plate.pressSequentially('ad1234');
      await dialog.locator('.intake-plate-keys').getByRole('button',{name:'5',exact:true}).click();
      assert.equal(await plate.inputValue(),'沪AD12345');
      await dialog.getByRole('button',{name:'退一位',exact:true}).click();
      assert.equal(await plate.inputValue(),'沪AD1234');
      await plate.fill('沪A·12345');
      assert.equal(await plate.inputValue(),'沪A12345');
      await plate.focus();
      for (const key of ['Home','ArrowRight','ArrowRight','Shift+ArrowRight','Shift+ArrowRight']) await plate.press(key);
      await dialog.locator('.intake-plate-keys').getByRole('button',{name:'9',exact:true}).click();
      assert.equal(await plate.inputValue(),'沪A9345');
      await plate.fill('沪A12345');
      const bounds = await dialog.locator('.registration-plate').evaluate(el => {
        const layout = [];
        for (let node = el; node; node = node.parentElement) {
          const rect = node.getBoundingClientRect();
          layout.push([node.className, Math.round(rect.x), Math.round(rect.width)]);
        }
        return layout;
      });
      assert.ok(bounds[0][1] >= 0 && bounds[0][1]+bounds[0][2] <= width+1, JSON.stringify(bounds));
      await dialog.locator('.registration-plate').screenshot({path:path.join(evidence,'single-plate-'+width+'.png')});

      await toggle.click();
      const plateBox = await plate.boundingBox();
      assert.ok(plateBox && plateBox.x >= 0 && plateBox.x + plateBox.width <= width + 1);
      await dialog.screenshot({path:path.join(evidence,`parking-permit-${width}.png`),animations:'disabled'});
      await dialog.getByRole('button',{name:'改由住户扫码'}).click();
      await dialog.getByRole('img',{name:'扫码填写',exact:true}).waitFor();
      await dialog.getByRole('button', { name: '撤销 / 作废登记', exact: true }).click();
      const cancel = dialog.getByRole('button', { name: '确认作废', exact: true });
      assert.equal(await cancel.isDisabled(), true);
      await dialog.getByLabel('作废原因', { exact: true }).fill('合成撤销原因：登记重复，保留审计');
      page.on('dialog', d => d.accept());
      await page.evaluate(() => { window.__failures['POST /vehicle-intakes/71/review'] = '合成服务端拒绝：原状态已变化'; });
      await cancel.click();
      await dialog.getByText('合成服务端拒绝：原状态已变化', { exact: true }).waitFor();
      assert.equal(await dialog.getByLabel('作废原因', { exact: true }).inputValue(), '合成撤销原因：登记重复，保留审计');
      assert.equal(await dialog.getByRole('img', { name: '扫码填写' }).count(), 1);
      assert.equal(await dialog.getByRole('button', { name: /确认实收 ·/ }).count(), 0, 'family intake cannot charge');
      await shot(page, `vehicles-void-error-${width}`); await noOverflow(page);
      await page.evaluate(() => { delete window.__failures['POST /vehicle-intakes/71/review']; });
      await cancel.click();
      await dialog.getByText('已作废', { exact: true }).first().waitFor();
      assert.equal(await dialog.getByRole('img', { name: '扫码填写' }).count(), 0);
      const voidCalls = (await calls(page)).filter(c => c.url === '/vehicle-intakes/71/review');
      assert.equal(voidCalls.length, 2); assert.deepEqual(voidCalls[1].data, { decision: 'void', note: '合成撤销原因：登记重复，保留审计' });
      assert.equal((await calls(page)).some(c => c.method === 'DELETE'), false);
      await shot(page, `vehicles-void-success-${width}`);
      const region = page.getByRole('region', { name: '本次登记 #71', exact: true });
      await region.getByText('已作废', { exact: true }).first().waitFor();
      assert.ok(page.url().endsWith('/vehicles'), 'family cancellation stays in original dialog');
      assert.equal(f.errors.length, 0, f.errors.join('\n'));
    } finally { await f.close(); }
  });

  test(`scoped deep links, visible errors, actual lifecycle and stale query results (${width})`, { timeout: 45000 }, async () => {
    const f = await fixture(width); const { page, origin } = f;
    try {
      await page.goto(origin + '/vehicles');
      await page.evaluate(() => { window.__waitFor = ['GET /vehicle-intakes/61']; });
      await navigate(page, '/plates?id=61');
      await page.waitForFunction(() => !!window.__holds['GET /vehicle-intakes/61']);
      await shot(page, `plates-waiting-${width}`); await noOverflow(page);
      await navigate(page, '/plates?intakeId=62');
      const focused = page.getByRole('region', { name: '本次登记 #62', exact: true });
      await focused.getByText('浙ADD422', { exact: false }).first().waitFor();
      await page.evaluate(() => { window.__waitFor = []; window.__release('GET /vehicle-intakes/61'); });
      assert.equal(await page.getByRole('region', { name: '本次登记 #61', exact: true }).count(), 0);
      await shot(page, `plates-approved-${width}`); await noOverflow(page);
      assert.ok((await page.getByRole('heading', { name: '车牌登记审核', exact: true }).boundingBox()).height < 60, 'search form must wrap below heading, not squeeze it into a vertical column');
      await page.evaluate(() => { window.__failures['GET /vehicle-intakes'] = '合成列表网络错误，不能当作空列表'; window.__failures['GET /vehicle-intakes/70'] = '合成租户拒绝访问'; });
      await page.getByRole('button', { name: '等业主填写', exact: true }).click();
      await page.getByText('登记列表：合成列表网络错误，不能当作空列表', { exact: true }).waitFor();
      await focused.getByText('浙ADD422', { exact: false }).first().waitFor();
      await navigate(page, '/plates?intakeId=70');
      await page.getByText('合成租户拒绝访问', { exact: true }).waitFor();
      await shot(page, `plates-error-${width}`); await noOverflow(page);
      await page.evaluate(() => { window.__failures = {}; window.__waitFor = ['GET /vehicle-intakes/61']; });
      await navigate(page, '/cashier?intakeId=61');
      await page.waitForFunction(() => !!window.__holds['GET /vehicle-intakes/61']);
      await navigate(page, '/cashier?intakeId=62');
      await page.getByRole('region', { name: '本次登记 #62' }).getByText('浙ADD422', { exact: true }).waitFor();
      await page.evaluate(() => { window.__waitFor = []; window.__release('GET /vehicle-intakes/61'); });
      assert.equal(await page.getByRole('region', { name: '本次登记 #61' }).count(), 0);
      assert.equal((await calls(page)).some(c => c.url === '/vehicle-intakes' && c.query?.houseId === 501), false, 'late query cannot mount wrong household');
      const cases = [
        ['0', '登记编号必须是正整数'], ['-1', '登记编号必须是正整数'], ['1.5', '登记编号必须是正整数'], ['9007199254740992', '登记编号必须是正整数'],
        ['70', '登记不存在或不在当前租户授权范围'], ['66', '本次登记所属房屋不在当前授权地址范围，无法收费'], ['69', '登记返回的编号或房屋编号无效'],
        ['63', '本次为免费亲情车，无需收费'], ['64', '本次登记已撤销，不能收费。'], ['65', '已收款 ·'], ['68', '已转亲情车办理，不再按付费新车收款。'], ['67', '原二维码已失效；']
      ];
      for (const [id, text] of cases) {
        await navigate(page, '/cashier?intakeId=' + id + '&houseId=999');
        await page.getByRole('region', { name: '本次登记 #' + id, exact: true }).getByText(text, { exact: false }).first().waitFor();
        if (['63','64','65','68'].includes(id)) {
          assert.equal(await page.getByRole('button', { name: /确认实收 ·/ }).isDisabled(), true);
          assert.equal(await page.getByRole('button', { name: '新办车牌（按月收费）', exact: true }).count(), 0);
        }
        await noOverflow(page);
      }
      await navigate(page, '/cashier?intakeId=66');
      await page.getByText('本次登记所属房屋不在当前授权地址范围，无法收费', { exact: true }).waitFor();
      await shot(page, `cashier-error-${width}`);
      const log = await calls(page);
      assert.equal(log.filter(c => c.url === '/business/complete').length, 0);
      assert.equal(log.some(c => c.url === '/business/search' || /^\/houses\//.test(c.url)), false);
      assert.equal(log.some(c => /vehicle-intakes\/(0|-1|1.5|9007199254740992)$/.test(c.url)), false, 'invalid IDs rejected before transport');
      assert.equal(f.errors.length, 0, f.errors.join('\n'));
    } finally { await f.close(); }
  });
}

test('登记审核读取经理退回，列表和详情随办公室重新提交更新', async () => {
  const f = await fixture();
  try {
    await f.page.goto(f.origin + '/vehicles');
    await f.page.evaluate(() => {
      window.__listIds = [68];
      window.__intakes[68].familyReview = { status: 'returned', managerNote: '请补行驶证', managerReviewedAt: null };
    });
    await navigate(f.page, '/plates?intakeId=68');
    const detail = f.page.getByRole('region', { name: '本次登记 #68' });
    await detail.getByText('经理已退回办公室', { exact: true }).first().waitFor();
    await detail.getByText(/请补行驶证/).waitFor();
    const list = f.page.getByRole('region', { name: '登记列表，可左右滚动查看' });
    await list.getByText('经理已退回办公室', { exact: true }).first().waitFor();
    assert.doesNotMatch(await detail.innerText(), /资料已通过|待经理审核/);
    await f.page.evaluate(() => { window.__intakes[68].familyReview.status = 'manager'; });
    await detail.getByText('待物业经理审核', { exact: true }).first().waitFor({ timeout: 9000 });
    assert.doesNotMatch(await detail.innerText(), /请补行驶证/);
  } finally { await f.close(); }
});

test('审核页重新启用超时原单，可再次显示同一单的二维码', async () => {
  const f = await fixture(390);
  try {
    await f.page.goto(f.origin + '/plates?intakeId=67');
    const detail = f.page.getByRole('region', { name: '本次登记 #67' });
    await detail.getByText('超时关闭', { exact: true }).waitFor();
    await detail.getByRole('button', { name: '重新启用本单二维码' }).click();
    await detail.getByRole('button', { name: '放大扫码登记二维码' }).waitFor();
    assert.equal(await detail.getByText('超时关闭', { exact: true }).count(), 0);
    const writes = (await calls(f.page)).filter(c => c.method === 'POST');
    assert.ok(writes.some(c => c.url === '/vehicle-intakes/67/qr' && c.data.resume));
    assert.ok(!writes.some(c => c.url === '/vehicle-intakes'));
  } finally { await f.close(); }
});
for (const width of [1440,390]) test('office plate legibility '+width, async () => {
  const f=await fixture(width);
  try {
    await f.page.goto(f.origin+'/vehicles');
    const dialog=await create(f.page);
    const plate=dialog.getByLabel('车牌号码（必填）');
    await plate.fill('沪AD12345');
    await f.page.addStyleTag({ content: '#web .in { font-size: 16px; }' });
    await plate.evaluate(el => { document.body.id = 'web'; });
    const metrics=await plate.evaluate(el=>({
      font:parseFloat(getComputedStyle(el).fontSize),width:el.clientWidth,content:el.scrollWidth,
      box:el.getBoundingClientRect().height,
    }));
    console.log('office plate',width,metrics);
    assert.ok(metrics.font >= (width===1440 ? 36 : 24), JSON.stringify(metrics));
    assert.ok(metrics.content <= metrics.width+1 && metrics.box>=64,JSON.stringify(metrics));
    await dialog.locator('.registration-plate').screenshot({path:path.join(evidence,'office-plate-'+width+'.png')});
    await plate.evaluate(el => { document.body.removeAttribute('id'); });
    const data = await f.page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 80;
      return canvas.toDataURL('image/png').split(',')[1];
    });
    await f.page.route('**/synthetic-upload/*', route => route.fulfill({body: Buffer.from(data, 'base64'), contentType: 'image/png'}));
    await dialog.locator('input[type="file"]').first().setInputFiles({
      name: '合成登记附件.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64')
    });
    const thumb = dialog.getByRole('button', { name: '预览图片：合成登记附件.png' });
    await thumb.click();
    await f.page.locator('.ant-image-preview-img').waitFor();
    await f.page.keyboard.press('Escape');
    await f.page.locator('.ant-image-preview-img').waitFor({ state: 'hidden' });
    assert.ok(await plate.isVisible(), '关闭灯箱应返回登记抽屉');
    await noOverflow(f.page);
  } finally { await f.close(); }
});

for (const width of [1920, 390]) test('亲情车查询直接显示两期日期 '+width, async () => {
  const f=await fixture(width), {page}=f;
  try {
    await page.goto(f.origin+'/vehicles');
    await page.evaluate(()=>{window.__queryResults={'6157':{rows:['parking1','parking2'].map((database,i)=>({
      database, fields:{P_plate:'沪TEST6157', Car_Brand:'亲情车',End_Time:'2027-12-'+(30+i)+' 23:59:59',Car_Zt:1,P_Effective:'0000000010101'}
    }))}}});
    const search=page.locator('.hsearch input');
    await search.fill('6157');await search.press('Enter');
    for(const day of [30,31]) await page.locator('.veh-head').getByText('授权至 2027-12-'+day).waitFor({timeout:5000});
    await page.getByText('展开',{exact:true}).first().click();
    assert.equal(await page.getByText('只查回执',{exact:true}).isVisible(),false);
    await noOverflow(page);
  } finally {await f.close()}
});

for (const width of [1920, 390]) test('旧库下载状态与注销操作位置 ' + width, async () => {
  const f = await fixture(width), { page } = f;
  try {
    await page.goto(f.origin + '/vehicles');
    const search = page.locator('.hsearch input');
    for (const [term, state, expected] of [['6407', 0, '旧库下载正常'], ['6408', '1', '旧库待下载'], ['6409', null, '旧库下载状态未知'], ['6410', 1, '通道已标记下载']]) {
      await page.evaluate(([term, state]) => {
        window.__queryResults = { [term]: { rows: [{ database: 'parking2', fields: { P_plate: '沪AEH' + term, Car_Zt: state, P_Effective: '000000001010101010101', P_Download: term === '6410' ? '000000001010101010101' : '0'.repeat(21) } }] } };
      }, [term, state]);
      await search.fill(term); await search.press('Enter');
      await page.getByText('展开', {exact:true}).first().click();
      await page.locator('.veh-garages').getByText('已授权 · ' + expected, {exact:true}).first().waitFor();
      assert.equal(await page.locator('.veh-garages').getByText('已授权 · ' + expected, {exact:true}).count(), 2);
    }
    const actions = page.locator('.veh-ops');
    assert.equal(await actions.getByRole('button').last().innerText(), '注销车辆');
    assert.ok(await actions.getByRole('button').last().evaluate(el => Math.abs(el.getBoundingClientRect().right - el.parentElement.getBoundingClientRect().right) < 2));
  } finally { await f.close(); }
});

for (const width of [1440,390]) test('二期通道回执只读刷新 '+width, async()=>{
 const f=await fixture(width), {page}=f;
 try{
  await page.goto(f.origin+'/vehicles');
  await page.evaluate(()=>{
   const fields={P_id:42,P_plate:'沪ATEST01',P_Effective:'000000001010101010101',P_Download:'000000001010101010101',End_Time:'2027-12-31'};
   window.__queryResults={'TEST01':{rows:[{database:'parking2',fields}]},'沪ATEST01':{rows:[{database:'parking2',fields:{...fields,
    PmsMeta__DeviceRead:'v1',PmsMeta__Device9:'pending',PmsMeta__Device11:'confirmed',PmsMeta__Device13:'unknown',PmsMeta__Device15:'unreachable',PmsMeta__Device17:'failed',PmsMeta__Device19:'cameraMismatch',PmsMeta__Device21:'mismatch'}}]}};
  });
  const search=page.locator('.hsearch input');await search.fill('TEST01');await search.press('Enter');
  await page.getByText('展开',{exact:true}).first().click();
  const panel=page.getByRole('region',{name:'二期设备下发回执'});
  await panel.getByText(/未取得各通道回执/).waitFor();
  await panel.getByRole('button',{name:'只查回执'}).click();
  await panel.getByText('下载失败',{exact:true}).waitFor();
  const expected = [
   ['二期大门入口临时车通道','处理中'],['二期大门入口月租车通道','已确认'],['二期大门出口','回执不明'],
   ['大车库3号入口','相机连接失败'],['大车库3号出口','下载失败'],['大车库10号入口','未查到匹配有效期'],['大车库10号出口','档案或授权不符']
  ];
  assert.doesNotMatch(await panel.innerText(), /号机/);
  assert.deepEqual(await panel.locator('li').evaluateAll(items=>items.map(li=>Array.from(li.children,s=>s.textContent))),expected);
  assert.ok(await panel.locator('li > span:first-child').evaluateAll(names=>names.every(el=>{
   const range=document.createRange();range.selectNodeContents(el);
   return range.getClientRects().length===1 && el.scrollWidth<=el.clientWidth+1;
  })));
  assert.equal(await page.evaluate(()=>window.__calls.filter(c=>c.url==='/mock/parking-query/沪ATEST01').length),1);
  assert.equal(await page.evaluate(()=>window.__calls.some(c=>c.url.includes('parking-operations'))),false);
  await noOverflow(page);assert.deepEqual(f.errors,[]);
 }finally{await f.close()}
});

for(const width of [1440,375])test('部分离线时另一库照常下发，恢复仅重试未完成项 '+width,async()=>{
 const f=await fixture(width),{page}=f;
 try{
  await page.goto(f.origin+'/vehicles');
  await page.evaluate(()=>{
   const fields={P_plate:'沪ATEST01',End_Time:'2027-12-31 23:59:59',Car_Brand:'住户车',PmsMeta__DeviceRead:'v1'};
   const a='0000101'.padEnd(256,'0'),b='0000000010101'.padEnd(256,'0');
   window.__offline=true;
   window.__queryResults={'沪ATEST01':{rows:[
    {database:'parking1',fields:{...fields,P_id:11,P_Effective:a,P_Download:a,PmsMeta__Device5:'unreachable',PmsMeta__Device7:'confirmed'}},
    {database:'parking2',fields:{...fields,P_id:12,P_Effective:b,P_Download:b,PmsMeta__Device9:'confirmed',PmsMeta__Device11:'confirmed',PmsMeta__Device13:'confirmed'}}]}};
  });
  const search=page.locator('.hsearch input');await search.fill('沪ATEST01');await search.press('Enter');
  await page.getByText('展开',{exact:true}).first().click();
  await page.getByRole('button',{name:'下发设备',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByRole('button',{name:'下发设备',exact:true}).click();
  const sent=()=>page.evaluate(()=>window.__calls.filter(x=>x.url==='/mock/parking-operations').map(x=>x.data));
  await dialog.getByText(/需要人工检查/).first().waitFor({timeout:3500});
  assert.deepEqual((await sent()).map(x=>x.database),['parking1','parking2']);
  assert.ok((await sent()).every(x=>x.payload.selectiveDownload && x.payload.endDate==='2027-12-31' && x.sourceRecordId));
  assert.match(await dialog.innerText(),/已完成 4/);
  await noOverflow(page);
  await page.evaluate(()=>{window.__offline=false;window.__queryResults['沪ATEST01'].rows[0].fields.PmsMeta__Device5='confirmed'});
  await dialog.getByRole('button',{name:'重试未完成通道'}).click();
  await dialog.getByText(/已完成 5/).waitFor({timeout:3500});
  assert.deepEqual((await sent()).map(x=>x.database),['parking1','parking2','parking1']);
  assert.equal(await dialog.getByRole('button',{name:'重试未完成通道'}).count(),0);
  await noOverflow(page);assert.deepEqual(f.errors,[]);
 }finally{await f.close()}
});
