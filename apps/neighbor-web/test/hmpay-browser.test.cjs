const test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs'),
  path = require('node:path'),
  http = require('node:http'),
  { chromium } = require('playwright-core'),
  { createRequire } = require('node:module');
const app = path.resolve(__dirname, '..'),
  esbuild = createRequire(require.resolve('vite/package.json'))('esbuild'),
  pause = (ms) => new Promise((r) => setTimeout(r, ms));
test('Hmpay MIS cashier integration', { timeout: 90000 }, async () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'hmpay-fixture-'));
  fs.mkdirSync(dir, { recursive: true });
  const build = esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'mis-browser.tsx')],
    bundle: true,
    format: 'iife',
    jsx: 'automatic',
    write: false,
    outfile: path.join(dir, 'fixture.js'),
    alias: {
      '@/lib/auth': path.join(__dirname, 'mis-browser-auth.ts'),
      '@/lib/perm': path.join(__dirname, 'mis-browser-auth.ts'),
      '@': path.join(app, 'src'),
      '@pms/api-client': path.join(__dirname, 'mis-browser-api.ts'),
      '@pms/shared-types': path.join(app, '../../packages/shared-types/src/index.ts'),
    },
    define: { 'process.env.NODE_ENV': '"development"', 'import.meta.env.BASE_URL': '"/"' },
  });
  for (const f of build.outputFiles) fs.writeFileSync(f.path, f.contents);
  fs.writeFileSync(
    path.join(dir, 'fixture.html'),
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="fixture.css"><div id="root"></div><script src="fixture.js"></script>',
  );
  const server = http.createServer((req, res) => {
    const name = req.url.split('?')[0].slice(1);
    if (!['fixture.html', 'fixture.css', 'fixture.js'].includes(name)) {
      res.writeHead(404);
      return res.end();
    }
    res.setHeader(
      'Content-Type',
      name.endsWith('js') ? 'text/javascript' : name.endsWith('css') ? 'text/css' : 'text/html;charset=utf-8',
    );
    res.end(fs.readFileSync(path.join(dir, name)));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/fixture.html`;
  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const unlinked = await browser.newPage();
    await unlinked.addInitScript(() => {
      window.__mode = 'off';
      window.__hmpay = { state: 'latest', amount: 8888, paid: Date.now(), method: 'wechat' };
    });
    await unlinked.goto(url);
    const reference = unlinked.locator('[data-hmpay]');
    await reference.getByText(/88\.88 元/).waitFor({ timeout: 4000 });
    assert.match(await reference.innerText(), /微信支付/);
    assert.ok(await reference.evaluate(el => {
      const panel = el.previousElementSibling;
      if (!panel?.matches('.mis-collection-panel')) return false;
      const card = el.getBoundingClientRect(), above = panel.getBoundingClientRect();
      return card.top > above.bottom && Math.abs(card.left-above.left)<1 && Math.abs(card.right-above.right)<1;
    }));
    assert.equal(await unlinked.getByRole('button', { name: /确认收款/ }).isDisabled(), true);
    await unlinked.locator('#toggle-bill').click();
    await reference.getByText(/尚未选择账单/).waitFor({timeout:1000});
    assert.match(await reference.innerText(), /88.88 元/);
    await unlinked.evaluate(() => {
      const value = window.__hmpay;
      window.reads = 0;
      Object.defineProperty(window, '__hmpay', {
        configurable: true,
        get() { window.reads++; return value; },
      });
    });
    await pause(3300);
    assert.equal(await unlinked.evaluate(() => window.reads), 0, '无待收金额时不轮询');
    await unlinked.locator('#toggle-bill').click();
    await unlinked.waitForFunction(() => window.reads >= 2, null, {timeout: 6000});
    const count = await unlinked.evaluate(() => {
      Object.defineProperty(document, 'hidden', {configurable:true, value:true});
      document.dispatchEvent(new Event('visibilitychange'));
      return window.reads;
    });
    await pause(3300);
    assert.equal(await unlinked.evaluate(() => window.reads), count, '后台标签暂停查询');
    await unlinked.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await unlinked.waitForFunction(n => window.reads > n, count);
    await unlinked.evaluate(() => { delete window.__hmpay; });
    await reference.getByText(/金额不一致/).waitFor({timeout:1000});
    await unlinked.evaluate(() => (window.__hmpay = { state: 'waiting' }));
    await reference.getByRole('button', { name: /刷新/ }).click();
    await reference.getByText(/暂无到账记录/).waitFor({ timeout: 1500 });
    assert.equal(
      await unlinked.evaluate(() => window.__calls.filter((c) => c.url === '/fees/mis/postings').length),
      0,
    );
    await unlinked.close();
    const page = await browser.newPage();
    await page.addInitScript(() => (window.__hmpay = { state: 'waiting' }));
    await page.goto(url);
    await page.getByText(/暂无到账记录/).waitFor({ timeout: 4000 });
    assert.deepEqual(
      await page.evaluate(() => window.__calls.find((o) => o.url === '/fees/hmpay/check').data),
      { houseId: 11 },
    );
    const card = page.locator('[data-hmpay]');
    const update = async (method, age, amount = 12345) => {
      await page.evaluate(
        ({ method, age, amount }) =>
          (window.__hmpay = { state: 'latest', amount, paid: Date.now() - age, method }),
        { method, age, amount },
      );
      await card.getByRole('button', { name: /刷新/ }).click();
      await page.waitForTimeout(250);
    };
    const matched = card.getByText('当前待收河马付已到账');
    const selected = page.locator('.pm-opt[aria-pressed=true]');
    await update('wechat', 301000);
    assert.equal(await matched.count(), 0);
    assert.match(await card.innerText(), /到账已超过 5 分钟/);
    await update('alipay', 2000, 12344);
    assert.match(await card.innerText(), /金额不一致.*123.45/);
    assert.equal(await matched.count(), 0);
    assert.match(await selected.innerText(), /现金/);
    for (const method of ['wechat', 'alipay']) {
      await update(method, 4000);
      await matched.waitFor({ timeout: 1500 });
      assert.match(await selected.innerText(), method === 'wechat' ? /微信/ : /支付宝/);
    }
    await page.locator('.pm-opt').filter({ hasText: '现金' }).click();
    await update('wechat', 3000);
    assert.match(await selected.innerText(), /现金/);
    await page.locator('.pm-opt').filter({ hasText: '微信' }).click();
    await update('alipay', 2000);
    assert.match(await selected.innerText(), /微信/);
    assert.equal(
      await page.evaluate(() => window.__calls.filter((c) => c.url === '/fees/mis/postings').length),
      0,
    );
    await page.evaluate(
      () =>
        (window.__hmpay = { state: 'latest', amount: 12000, method: 'alipay', paid: Date.now() - 600000 }),
    );
    await page.getByText(/120.00 元/).waitFor({ timeout: 6000 });
    assert.match(await page.locator('[data-hmpay]').innerText(), /支付宝/);
    for (const [width, height] of [
      [1440, 900],
      [390, 740],
      [320, 480],
    ]) {
      await page.setViewportSize({ width, height });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      const card = page.locator('[data-hmpay]');
      await card.scrollIntoViewIfNeeded();
      const box = await card.boundingBox();
      const confirm = await page.getByRole('button', { name: /确认收款/ }).boundingBox();
      const above=await page.locator('.mis-collection-panel').boundingBox();
      assert.ok(box.y > above.y + above.height && box.y >= confirm.y + confirm.height && box.x >= 0 && box.x + box.width <= width + 1 && Math.abs(box.width-above.width)<1,JSON.stringify({width,box,above,confirm}));
      assert.ok(await card.getByRole('button', { name: /刷新/ }).isVisible());
    }
    await page.getByRole('button', { name: /确认收款/ }).click();
    await page.waitForFunction(() => window.__calls.some((o) => o.url === '/fees/mis/postings'));
    const sent = await page.evaluate(() => window.__calls.filter((o) => o.url === '/fees/mis/postings'));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].data.paymentMethod, 'wechat');
    assert.equal('hmpayId' in sent[0].data, false);
  } finally {
    await browser?.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
