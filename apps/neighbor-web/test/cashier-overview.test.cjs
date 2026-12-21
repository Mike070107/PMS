const {test}=require('node:test'),assert=require('node:assert/strict'),{chromium}=require('playwright-core');
const origin='http://127.0.0.1:18758';
test('收银台五项业务和收款入口在实际宽度下可用',{timeout:150000},async()=>{
 const browser=await chromium.launch({channel:'chrome'});
 try {
 for(const [width,height] of [[1440,900],[1280,600],[390,650],[320,500]]){
  const p=await browser.newPage({viewport:{width,height}});p.setDefaultTimeout(8500);
  const faults=[];p.on('pageerror',e=>faults.push(e.message));
  await p.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
  let reads=0;
  await p.route('**/fees/mis/bills*',async r=>{
   const u=new URL(r.request().url());
   if(u.origin!==origin||u.searchParams.get('status')!=='paid')return r.fallback();
   if(!reads++)return r.fulfill({status:503,json:{message:'暂时不可用'}});
   const rows=Array.from({length:12},(_,i)=>({id:'h'+i,feeCode:'01',feeName:'物业管理费',amountCents:313,period:'2026'+String(i+1).padStart(2,'0'),paidAt:'2026-12-15',remark:'长缴费备注'.repeat(18)}));
   return r.fulfill({json:{rows,total:rows.length}});
  });
  await p.goto(origin);
  const shot=async name=>{if(process.env.PMS_VIEW_DIR)await p.screenshot({path:process.env.PMS_VIEW_DIR+'/'+name+'-'+width+'.png',animations:'disabled'})};
  const tabs=p.locator('.cashier-projects .projTab');
  await tabs.first().waitFor();assert.equal(await tabs.count(),5);
  for(const [i,key] of ['wy','bw','garage','pk','ac'].entries()){
   await tabs.nth(i).click();
   if(i<3)await p.locator('.cashier-bill').first().waitFor();
   if(i===4)await p.getByLabel('发卡电脑',{exact:true}).waitFor();
   await tabs.nth(i).evaluate(e=>e.scrollIntoView({block:'start'}));
   await shot(key);

   assert.equal(await tabs.nth(i).getAttribute('aria-pressed'),'true');
   assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'页面溢出 '+key+' '+width);
   if(i<3){
    const choose=p.locator('.cashier-bill').first(),sum=p.locator('.mis-collection-panel .cartTot');
    assert.match(await sum.innerText(),/37.60/);await choose.click();assert.match(await sum.innerText(),/34.43/);
    if(i===0){
     await tabs.nth(1).click();assert.match(await sum.innerText(),/37.60/);
     await tabs.first().click();assert.match(await sum.innerText(),/34.43/);
     const hist=p.locator('.mis-paid-history'),rows=hist.locator('tbody tr');
     await hist.locator('.hist-hd').press('Enter');
     await hist.getByText('查询未完成',{exact:true}).waitFor();
     await hist.getByRole('button',{name:'重查'}).click();
     await rows.first().waitFor();assert.equal(await rows.count(),10);
     await hist.getByText('下一页').click();assert.equal(await rows.count(),2);
     await hist.getByRole('combobox').selectOption('50');assert.equal(await rows.count(),12);
     assert.ok(await hist.getByText('上一页').isDisabled());
     assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
     await hist.locator('.hist-hd').click();
    }
    await choose.click();
    await p.getByRole('button',{name:'清空本项选择'}).click();
    assert.ok(await p.getByRole('button',{name:/^确认实收/}).isDisabled());
    await p.getByRole('button',{name:'全选本项账单'}).click();
    assert.match(await sum.innerText(),/37.60/);
    const scroller=p.getByRole('region',{name:'本次选中账单'});await scroller.locator('.cartItem').last().scrollIntoViewIfNeeded();
    assert.ok(await scroller.evaluate(e=>e.scrollHeight-e.scrollTop<=e.clientHeight+2));
   }
  }
  assert.deepEqual(faults,[]);await p.close();
 }
 }finally{await browser.close()}
});
