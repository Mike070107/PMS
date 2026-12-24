// Local cashier fixture only. All network traffic outside the sandbox is blocked.
const test=require('node:test'),assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const origin='http://127.0.0.1:'+(Number(process.env.CASHIER_SANDBOX_PORT)||18758);
test('收银台预检、拒绝提示、核对手工销账和开票入口',{timeout:240000},async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try{
  for(const [tab,width,height] of [['物业费',1440,900],['停车管理费',390,650],['泊位费',320,500]]){
   const page=await browser.newPage({viewport:{width,height}});page.setDefaultTimeout(35000);
   let checks=0,saves=0,mode='blocked';
   await page.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url());
    if(u.origin!==origin)return route.abort();
    if(u.pathname.endsWith('/postings/preflight')){
     checks++;
     const body=req.postDataJSON();
     assert.equal(body.confirmed,undefined);assert.equal(body.collectorId,undefined);
     if(mode==='blocked'||mode==='paid')return route.fulfill({status:409,json:{message:mode==='paid'?'202601 账单已在一通 MIS 销账，请刷新应收列表，不要重复收款':'收款日期已封帐，请联系财务核实'}});
     return route.fulfill({json:{ok:true,collectorPrefilled:true,collectorChanged:tab!=='物业费',collectorName:'合成收款员'}});
    }
    if(u.pathname.endsWith('/mis/postings')){
     saves++;
     if(mode==='unknown')return route.abort('timedout');
    }
    return route.continue();
   });
   try{
    await page.goto(origin);await page.locator('.projTab').filter({hasText:tab}).click();
    const panel=page.locator('.mis-collection-panel:visible');
    await panel.getByText(/收款日期已封帐/).waitFor();
    const confirm=panel.getByRole('button',{name:/^确认实收/});
    assert.ok(await confirm.isDisabled());assert.equal(saves,0);
    mode='ready';await panel.getByText('重新核验',{exact:true}).click();
    await panel.getByText(/将使用当前登录账号.*合成收款员/).waitFor();
    assert.ok(await panel.getByText(tab==='物业费'?/保留一致的工号/:/已预填其他收款人/).isVisible());
    if(tab==='物业费'){
     mode='unknown';await confirm.click();await panel.getByText(/本次登记结果未确认/).waitFor();
     mode='paid';await panel.getByText('核对原办理单',{exact:true}).click();await panel.getByText(/账单已在一通 MIS 销账/).waitFor();
     assert.equal(await panel.getByText(/继续保存原收款/).count(),0);assert.equal(saves,1);
     mode='ready';await panel.getByText(/关闭本机待核对提示/).click();await panel.getByText(/将使用当前登录账号/).waitFor();
    }
    const before=saves;
    await panel.locator('input[inputmode="decimal"]').fill('37.60');await confirm.click();
    await page.getByRole('button',{name:'是，开发票'}).waitFor();
    assert.equal(saves,before+1);assert.ok(checks>=2);
    if(tab==='物业费'){
     await page.getByRole('button',{name:'是，开发票'}).click();
     const dialog=page.getByRole('dialog');
     await dialog.locator('.ci-product').getByText('物业管理费',{exact:true}).waitFor();
     await dialog.getByText('202601-202612',{exact:true}).waitFor();
     await dialog.getByRole('button',{name:'确认开票'}).click();
     await dialog.getByRole('link',{name:'查看原票 PDF'}).waitFor({timeout:60000});
     await dialog.getByText('是否直接打印？',{exact:true}).waitFor();
     await dialog.getByRole('button',{name:'暂不打印',exact:true}).click();
    }else await page.getByRole('button',{name:'否',exact:true}).click();
    console.log(tab,width,height,'已通过');
   }catch(e){console.error((await page.locator('body').innerText()).slice(-650));throw e}
   finally{await page.close()}
  }
 }finally{await browser.close()}
});
test('物业费登记后等待原单回读，再刷新应收和历史，不重收或重复询问开票',{timeout:60000},async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 const page=await browser.newPage({viewport:{width:1440,height:900}});
 page.setDefaultTimeout(9000);
 let saves=0,reads=0,offers=0,paidReads=0;
 const posting={id:91,status:'paid',txnNo:'TEST-91',receiptNo:'TEST-91',amountCents:3760,paymentMethod:'cash',externalSyncStatus:'mis_queued'};
 try{
  await page.route('**/*',async route=>{
   const u=new URL(route.request().url());
   if(u.origin!==origin)return route.abort();
   if(u.pathname.endsWith('/mis/bills')){
    if(u.searchParams.get('status')==='paid'){paidReads++;return route.fulfill({json:{rows:[]}})}
    if(reads>=2)return route.fulfill({json:{rows:[]}});
   }
   if(u.pathname.endsWith('/mis/postings/preflight'))return route.fulfill({json:{ok:true,collectorName:'隔离收款员'}});
   if(u.pathname.endsWith('/mis/postings')){saves++;return route.fulfill({json:posting})}
   if(u.pathname.endsWith('/mis/postings/91'))return route.fulfill({json:{...posting,externalSyncStatus:++reads===1?'mis_running':'synced'}});
   if(u.pathname.endsWith('/baiwang/availability')){offers++;return route.fulfill({json:{enabled:false}})}
   return route.continue();
  });
  await page.goto(origin);
  await page.locator('.projTab').filter({hasText:'物业费'}).click();
  const panel=page.locator('.mis-collection-panel:visible');
  await page.locator('.hist-hd:visible').first().click();
  await page.waitForFunction(()=>document.querySelector('.hist-hd[aria-expanded="true"]'));
  await panel.locator('input[inputmode="decimal"]').fill('37.60');
  await panel.getByRole('button',{name:/^确认实收/}).click();
  await panel.getByText('正在写入 MIS',{exact:true}).waitFor();
  assert.equal(await page.locator('.cashier-bill.sel').count(),0);
  await page.getByText('本户暂无待缴物业费',{exact:true}).waitFor();
  await panel.getByText(/物业费收款完成/).waitFor();
  assert.equal(await page.evaluate(()=>Object.keys(sessionStorage).some(k=>k.startsWith('pms.mis.pending:'))),false);
  if(await page.locator('.hist-hd[aria-expanded="false"]').count())await page.locator('.hist-hd:visible').first().click();
  await page.waitForLoadState('networkidle');
  assert.equal(paidReads,2);assert.equal(saves,1);assert.equal(offers,1);
 }finally{await browser.close()}
});
