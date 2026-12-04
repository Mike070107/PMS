const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { chromium } = require('playwright-core');
const origin = 'http://127.0.0.1:' + (process.env.CASHIER_SANDBOX_PORT || 18758);

test('收费确认后能独立展码，手机匿名领取相同原票', {timeout:120000}, async () => {
  const browser = await chromium.launch({channel:'chrome'});
  try {
    for (const print of [false,true]) {
      const page = await browser.newPage({viewport:print?{width:390,height:570}:{width:1440,height:900}});
      let jobs=0, confirms=0;
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.href === 'http://127.0.0.1:18759/invoice') {
          jobs++;
          return route.fulfill({status:503,json:{message:'隔离打印机离线'}});
        }
        if (url.pathname.endsWith('/confirm')) confirms++;
        return url.origin === origin ? route.continue() : route.abort();
      });
      await page.goto(origin);
      await page.locator('.projTab').filter({hasText:'物业费'}).click();
      await page.locator('input[inputmode="decimal"]:visible').fill('37.60');
      await page.getByRole('button',{name:/^确认实收/}).click();
      await page.getByRole('button',{name:'是，开发票'}).click();
      await page.getByLabel('打印',{exact:true}).setChecked(print);
      await page.getByRole('button',{name:'确认开票'}).click();
      const originalLink=page.getByRole('link',{name:'查看原票 PDF'});
      await originalLink.waitFor({timeout:45000});
      const original=await originalLink.evaluate(async el=>Array.from(new Uint8Array(await (await fetch(el.href)).arrayBuffer())));
      const offer=page.waitForResponse(r=>r.url().endsWith('/pickup')&&r.request().method()==='POST');
      await page.getByRole('button',{name:'展示下载二维码'}).click();
      const dialog=page.getByRole('dialog',{name:'发票下载二维码'});
      const data=await (await offer).json();
      await dialog.getByText(data.number,{exact:true}).waitFor();
      assert.equal(await dialog.getByText('¥ 37.60').count(),1);
      const code=dialog.locator('canvas');
      assert.ok((await code.boundingBox()).width >= (print?175:290));
      if(process.env.QR_EVIDENCE_DIR){
        const path=require('node:path');
        const dir=process.env.QR_EVIDENCE_DIR;
        await fs.mkdir(dir,{recursive:true});
        await page.screenshot({path:path.join(dir,print?'narrow.png':'desktop.png')});
        const fingerprint=require('node:crypto').createHash('sha256').update(origin+'/api/v1/fees/baiwang/pickup#'+data.token).digest('hex');
        await fs.writeFile(path.join(dir,print?'narrow.sha256':'desktop.sha256'),fingerprint);
      }
      const save=page.waitForEvent('download');
      await dialog.getByRole('button',{name:'保存二维码'}).click();
      assert.equal((await save).suggestedFilename(),data.number+'-领取码.png');
      const recipient=await browser.newContext({viewport:{width:375,height:667}});
      const mobile=await recipient.newPage();
      await mobile.goto(origin+'/api/v1/fees/baiwang/pickup#'+data.token);
      const response=mobile.waitForResponse(r=>r.url().endsWith('/pickup/pdf'));
      const download=mobile.waitForEvent('download');
      await mobile.getByRole('button',{name:'下载原票 PDF'}).click();
      assert.equal((await response).status(),200);
      const pdf=await download;
      assert.equal(pdf.suggestedFilename(),data.number+'.pdf');
      assert.deepEqual(await fs.readFile(await pdf.path()),Buffer.from(original));
      await recipient.close();
      assert.equal(confirms,1); assert.equal(jobs,print?1:0);
      await page.keyboard.press('Escape');
      assert.ok(await originalLink.isVisible());
      await page.close();
    }
  } finally {await browser.close()}
});
