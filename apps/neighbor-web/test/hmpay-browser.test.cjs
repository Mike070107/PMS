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
    const page = await browser.newPage();
    await page.addInitScript(() => (window.__hmpay = { state: 'waiting' }));
    await page.goto(url);
    await page.getByText(/暂无到账记录/).waitFor({ timeout: 4000 });
    assert.deepEqual(
      await page.evaluate(() => window.__calls.find((o) => o.url === '/fees/hmpay/check').data),
      { houseId: 11 },
    );
    await page.getByText('微信', { exact: true }).first().click();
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
      await page.getByRole('button', { name: /确认收款/ }).scrollIntoViewIfNeeded();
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
