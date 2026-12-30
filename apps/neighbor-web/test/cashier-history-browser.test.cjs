const test=require('node:test'),assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const origin='http://127.0.0.1:'+(Number(process.env.CASHIER_SANDBOX_PORT)||18758);
test('历史欠费默认不选，跨年取消不提交，重新确认后仅发送选中账单',{timeout:120000},async()=>{
 const browser=await chromium.launch({channel:'chrome'});
 try{
  for(const [label,code,width,height] of [['泊位费','04',320,500],['物业费','01',1440,900],['停车管理费','14',390,650]]){
   const page=await browser.newPage({viewport:{width,height},timezoneId:'America/New_York'});
   page.setDefaultTimeout(9000);
   await page.clock.setFixedTime(new Date('2026-11-30T16:01:00Z'));
   const saves=[];
   await page.route('**/*',route=>{
    const req=route.request(),u=new URL(req.url());
    if(u.origin!==origin)return route.abort();
    if(u.pathname.endsWith('/postings/preflight'))return route.fulfill({json:{ok:true,collectorName:'隔离收款员'}});
    if(u.pathname.endsWith('/postings/readiness'))return route.fulfill({json:{enabled:true,methods:['cash','alipay']}});
    if(u.pathname.endsWith('/mis/bills')&&u.searchParams.get('status')==='unpaid')
     return route.fulfill({json:{rows:['201805','201806','202611','202612','202701'].map((period,i)=>({
      id:String(101+i),period,feeName:label,feeCode:code,amountCents:15000,status:'unpaid'}))}});
    if(u.pathname.endsWith('/mis/postings')&&req.method()==='POST'){
     saves.push(req.postDataJSON());return route.fulfill({status:409,json:{message:'隔离拦截'}});
    }
    return route.continue();
   });
   await page.goto(origin);await page.locator('.projTab').filter({hasText:label}).click();
   const rows=page.locator('.cashier-bill:visible');
   await rows.nth(4).waitFor();
   assert.deepEqual(await rows.evaluateAll(rs=>rs.map(r=>r.getAttribute('aria-pressed'))),['false','false','false','true','true']);
   await rows.first().click();
   const panel=page.locator('.mis-collection-panel:visible');
   await panel.getByText('支付宝',{exact:true}).click();
   const send=panel.getByRole('button',{name:/^确认收款/});
   const messages=[];page.on('dialog',async d=>{messages.push(d.message());if(messages.length===1)await d.dismiss();else await d.accept()});
   await send.click();assert.equal(saves.length,0);assert.match(messages[0],/2018年.*150\.00/);assert.match(messages[0],/2027年/);assert.match(messages[0],/450\.00/);
   await rows.nth(3).click();await rows.nth(4).click();
   await send.click();await page.waitForTimeout(250);
   assert.equal(messages.length,2);assert.doesNotMatch(messages[1],/2027年/);
   assert.equal(saves.length,1);assert.deepEqual(saves[0].billIds,['101']);
   console.log(label,width,height,'通过');await page.close();
  }
 }finally{await browser.close()}
});
