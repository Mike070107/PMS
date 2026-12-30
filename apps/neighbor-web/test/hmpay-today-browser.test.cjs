const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');
const esbuild = require('node:module').createRequire(require.resolve('vite'))('esbuild');

test('账号配置与今日到账清单：登录、汇总、分页、失败重试及窄屏', { timeout: 90000 }, async () => {
  const app = path.resolve(__dirname, '..');
  const build = await esbuild.build({
    stdin: {
      resolveDir: app,
      loader: 'tsx',
      contents: `
      import {createRoot} from 'react-dom/client';
      import {IconSprite} from './src/components/Icon';
      import './src/styles/design.css'; import './src/styles/app.css'; import './src/styles/guards.css';
      import Account from './src/pages/HmpayAccount';
      createRoot(document.getElementById('root')).render(<><IconSprite/><Account/></>);
    `,
    },
    bundle: true,
    write: false,
    outfile: 'fixture.js',
    jsx: 'automatic',
    alias: { '@': path.join(app, 'src') },
    plugins: [
      {
        name: 'isolated-api',
        setup(b) {
          b.onResolve({ filter: /^(sm-crypto|@pms\/api-client|@\/lib\/(auth|perm))$/ }, (args) => ({
            path: args.path,
            namespace: 'isolated',
          }));
          b.onLoad({ filter: /.*/, namespace: 'isolated' }, () => ({
            contents: `
        export const useSession=()=>({user:{tenantId:1}});
        export const sm2={doEncrypt:()=>'mock'};
        export const can=()=>true;
        export const request=async ({url,data})=>{
          if(data?.action==='login'){
            if(!data.smsCode)return {sms:true,tail:'1234'};
            window.expired=false;
            return {verified:Date.now()};
          }
          if(data?.action==='send'){window.sent=true;return {}}
          if(data?.action==='start')return {id:'sample',image:'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="42"><text x="4" y="30">模拟验证</text></svg>')};
          if(url==='/fees/hmpay/account')return {merchantTail:'1234',account:{role:'operator',tail:'8765'},server:true,state:'ok',checked:Date.now()};
          if(url!=='/fees/hmpay/account/today')throw Error('意外调用');
          if(window.expired)throw Error('河马付登录已过期，请重新登录');
          if(window.failure)throw Error('清单查询失败');
          const checked=Date.now();
          return {checked, rows:Array.from({length:window.empty?0:101},(_,i)=>({amount:10000,paid:checked-i*2000,method:i%2?'alipay':'wechat',tail:String(100000+i)}))};
        };
      `,
          }));
        },
      },
    ],
  });
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 820 } });
    page.setDefaultTimeout(6000);
    await page.route('**/*', (route) => route.abort());
    await page.setContent(
      '<!DOCTYPE html><html lang="zh"><body style="margin:0;padding:12px;overflow:auto;height:auto"><div id="root"></div></body></html>',
    );
    await page.addStyleTag({ content: build.outputFiles.find((f) => f.path.endsWith('.css')).text });
    await page.addScriptTag({ content: build.outputFiles.find((f) => f.path.endsWith('.js')).text });
    const rows = page.locator('.hm-daily tbody tr');
    await rows.first().waitFor();
    assert.equal(await rows.count(), 10);
    assert.match(await page.locator('.hm-totals').innerText(), /10,100.00/);
    const layout = async () => {
      assert.ok(
        await page.evaluate(() => {
          const b = document.querySelector('.hm-daily').getBoundingClientRect();
          return (
            document.querySelectorAll('.hm-panel').length === 1 &&
            b.right <= innerWidth + 1 &&
            Array.from(
              document.querySelectorAll('.hm-config,.hm-panel,.hm-body,.hm-top,fieldset,table'),
            ).every((el) => !el.getClientRects().length || el.scrollWidth <= el.clientWidth + 1)
          );
        }),
      );
    };
    await layout();
    if (process.env.HM_PREVIEW)
      await page.screenshot({ path: path.join(process.env.HM_PREVIEW, 'hm-daily.png'), fullPage: true });
    await page.getByText('下一页', { exact: true }).click();
    assert.match(await rows.first().innerText(), /100010/);
    for (const n of ['50', '100', '10']) {
      await page.locator('.hm-pages select').selectOption(n);
      assert.equal(await rows.count(), Number(n));
      assert.match(await rows.first().innerText(), /100000/);
    }
    for (const [width, height] of [
      [1200, 820],
      [1024, 550],
      [390, 740],
      [320, 480],
    ]) {
      await page.setViewportSize({ width, height });
      await layout();
      await page.getByText('下一页', { exact: true }).scrollIntoViewIfNeeded();
      assert.equal(await page.locator('dialog').isVisible(), false);
      await page.getByRole('button', { name: '账号配置', exact: true }).click();
      if (width === 1200 && process.env.HM_PREVIEW)
        await page.screenshot({ path: path.join(process.env.HM_PREVIEW, 'hm-config.png') });
      await page.getByText('重新登录', { exact: true }).click();
      await page.locator('#hm-password').waitFor();
      await layout();
      await page.getByText('更换账号', { exact: true }).click();
      await layout();
      await page.getByText('取消', { exact: true }).click();
      await page.keyboard.press('Escape');
      await page.locator('dialog').waitFor({ state: 'hidden' });
    }
    await page.evaluate(() => (window.failure = true));
    await page.getByText('刷新清单').click();
    await page.getByText('清单查询失败').waitFor();
    assert.equal(await rows.count(), 0);
    await page.evaluate(() => {
      window.failure = false;
      window.empty = true;
    });
    await page.getByText('刷新清单').click();
    await page.getByText('今日暂无到账记录').waitFor();
    await page.evaluate(() => {
      window.empty = false;
      window.expired = true;
    });
    await page.getByText('刷新清单').click();
    await page.getByText('登录已失效', { exact: true }).waitFor();
    await page.getByRole('button', { name: '账号配置', exact: true }).click();
    await page.getByText('登录并验证账号').click();
    assert.equal(await page.locator('#hm-password').getAttribute('aria-invalid'), 'true');
    await page.locator('#hm-password').fill('sample');
    await page.locator('#hm-code').fill('12');
    await page.getByText('登录并验证账号').click();
    await page.getByText('发送短信', { exact: true }).click();
    await page.waitForFunction(() => window.sent);
    await page.locator('#hm-code').fill('123456');
    await page.getByText('确认短信验证码').click();
    await page.getByText(/已核对 .*成功流水/).waitFor();
    await page.getByRole('button', { name: '关闭账号配置' }).click();
    await rows.first().waitFor();
  } finally {
    await browser.close();
  }
});
