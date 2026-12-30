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
    if(u.href==='http://127.0.0.1:18759/invoice'){
     await new Promise(resolve=>setTimeout(resolve,450));
     return route.fulfill({headers:{'Access-Control-Allow-Origin':origin},json:{state:'spooled',device:'隔离打印队列',job:17}});
    }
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
    await page.clock.setFixedTime(new Date('2026-01-10T04:00:00Z'));await page.goto(origin);await page.locator('.projTab').filter({hasText:tab}).click();
    const panel=page.locator('.mis-collection-panel:visible');
    await panel.getByText(/收款日期已封帐/).waitFor();
    const confirm=panel.getByRole('button',{name:/^确认实收/});
    assert.ok(await confirm.isDisabled());assert.equal(saves,0);
    mode='ready';await panel.getByText('重新核验',{exact:true}).click();
    await panel.getByText(/将使用当前登录账号.*合成收款员/).waitFor();
    assert.ok(await panel.getByText(tab==='物业费'?/保留一致的工号/:/已预填其他收款人/).isVisible());
    await panel.getByText('现金',{exact:true}).click();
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
     await dialog.locator('.ci-product').getByText('物业费',{exact:true}).waitFor();
     await dialog.getByText('202601-202612',{exact:true}).waitFor();
     await dialog.getByRole('button',{name:'确认开票'}).click();
     await dialog.getByRole('link',{name:'查看原票 PDF'}).waitFor({timeout:60000});
     await dialog.locator('canvas[aria-label="A4 打印预览"]').waitFor();
     await dialog.getByText('办理进度',{exact:true}).click();
     await dialog.locator('.done').getByText('开票成功',{exact:true}).waitFor();
     await dialog.getByRole('button',{name:'确认打印一份',exact:true}).click();
     await dialog.locator('.waiting').getByText('等待打印队列回执').waitFor();
     await dialog.locator('.done').getByText('发票打印已发送').waitFor();
     assert.doesNotMatch(await dialog.innerText(),/未确认收到打印回执/);
     await dialog.getByRole('button',{name:'关闭',exact:true}).click();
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
  await page.clock.setFixedTime(new Date('2026-01-10T04:00:00Z'));await page.goto(origin);
  await page.locator('.projTab').filter({hasText:'物业费'}).click();
  const panel=page.locator('.mis-collection-panel:visible');
  await page.locator('.hist-hd:visible').first().click();
  await page.waitForFunction(()=>document.querySelector('.hist-hd[aria-expanded="true"]'));
  await panel.locator('input[inputmode="decimal"]').fill('37.60');
  await panel.getByRole('button',{name:/^确认实收/}).click();
  await panel.getByText('正在写入 MIS',{exact:true}).waitFor();
  const proof=page.getByRole('dialog',{name:'办理回执'});
  await proof.locator('.waiting i').waitFor();
  assert.equal(await page.locator('.cashier-bill.sel').count(),0);
  await page.getByText('本户暂无待缴物业费',{exact:true}).waitFor();
  await proof.locator('.done').getByText('一通销账已完成').waitFor();
  await proof.getByRole('button',{name:/继续办理其他业务/}).click();
  await panel.getByText(/物业费收款完成/).waitFor();
  await panel.getByRole('button',{name:'办理本单发票'}).click();
  await page.getByRole('button',{name:'否',exact:true}).click();
  assert.equal(saves,1);
  assert.equal(await page.evaluate(()=>Object.keys(sessionStorage).some(k=>k.startsWith('pms.mis.pending:'))),false);
  if(await page.locator('.hist-hd[aria-expanded="false"]').count())await page.locator('.hist-hd:visible').first().click();
  await page.waitForLoadState('networkidle');
  assert.equal(paidReads,2);assert.equal(saves,1);assert.equal(offers,1);
 }finally{await browser.close()}
});
test('一通成功后停车仍等待，只在独立续期回执到达后打勾，提前关闭不打断原单',{timeout:60000},async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try{
  for(const closeEarly of [false,true]){
   const page=await browser.newPage({viewport:{width:390,height:570}});
   page.setDefaultTimeout(10000);
   let reads=0,writes=0;
   const posting={id:92,createdAt:'2026-12-29T01:17:47Z',execution:{finishedAt:'2026-12-29T01:17:48Z'},status:'paid',txnNo:'TEST-92',amountCents:3760,paymentMethod:'cash',externalSyncStatus:'synced'};
   await page.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.origin!==origin)return route.abort();
    if(u.pathname.endsWith('/postings/preflight'))return route.fulfill({json:{ok:true,collectorName:'隔离收款员'}});
    if(u.pathname.endsWith('/mis/postings')){writes++;return route.fulfill({json:posting})}
    if(u.pathname.endsWith('/postings/92'))return route.fulfill({json:{...posting,parking:[{plate:'隔离车辆',externalRenewal:{actual:'2027-12-31',checkedAt:'2026-12-29T01:18:01Z',deviceConfirmed:true},state:++reads===1?'paid':'synced'}]}});
    if(u.pathname.endsWith('/baiwang/availability'))return route.fulfill({json:{enabled:false}});
    return route.continue();
   });
   await page.clock.setFixedTime(new Date('2026-01-10T04:00:00Z'));await page.goto(origin);await page.locator('.projTab').filter({hasText:'停车管理费'}).click();
   const panel=page.locator('.mis-collection-panel:visible');
   await panel.locator('input[inputmode="decimal"]').fill('37.60');
   await panel.getByRole('button',{name:/^确认实收/}).click();
   const dialog=page.getByRole('dialog',{name:'办理回执'});
   await dialog.locator('.done').getByText('一通销账已完成').waitFor();
   await dialog.locator('.waiting').getByText('等待停车系统续期回执').waitFor();
   assert.equal(await dialog.locator('.done').count(),2);
   if(!closeEarly){
     await dialog.locator('.done').getByText('停车系统续期已完成').waitFor();
     await dialog.getByText(/停车系统日期已在其他地方更新/).waitFor();
     assert.deepEqual(await dialog.locator('.done time').allTextContents(),['2026-12-29 09:17:47','09:17:48','09:18:01','09:18:01']);
     assert.equal(await dialog.getByRole('button',{name:'仅重试停车续期'}).count(),0);
   }
   await dialog.getByRole('button',{name:/继续办理其他业务/}).click();
   await panel.getByText('停车管理费收款完成',{exact:true}).waitFor();
   assert.equal(await dialog.count(),0);assert.equal(writes,1);assert.equal(reads,2);
   await page.close();
  }
 }finally{await browser.close()}
});
test('泊位费开票提示在慢查询期间可见，未受理明确提示且不轮询',{timeout:45000},async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 const page=await browser.newPage({viewport:{width:390,height:650}});
 page.setDefaultTimeout(8000);
 let submits=0,queries=0,release;
 const gate=new Promise(r=>release=r);
 try{
  await page.route('**/*',async route=>{
   const req=route.request(),u=new URL(req.url());
   if(u.origin!==origin)return route.abort();
   if(u.pathname.endsWith('/postings/preflight'))return route.fulfill({json:{ok:true,collectorPrefilled:true,collectorName:'合成收款员'}});
   if(u.pathname.endsWith('/baiwang/availability')){await gate;return route.fulfill({json:{enabled:true}})}
   if(u.pathname.endsWith('/confirm')){submits++;return route.fulfill({json:{hash:req.postDataJSON().hash,state:'review',outcome:'not_accepted',reason:'商品编码无效'}})}
   if(u.pathname.endsWith('/reconcile')){queries++;return route.abort()}
   return route.continue();
  });
  await page.clock.setFixedTime(new Date('2026-01-10T04:00:00Z'));await page.goto(origin);await page.locator('.projTab').filter({hasText:'泊位费'}).click();
  await page.locator('.mis-collection-panel').getByText('现金',{exact:true}).click();
  await page.locator('input[inputmode="decimal"]:visible').fill('37.60');
  await page.getByRole('button',{name:/^确认实收/}).click();
  await page.getByText(/正在查询开票服务/).waitFor({timeout:3500});
  release();
  await page.getByRole('button',{name:'是，开发票'}).click();
  await page.getByRole('button',{name:'确认开票'}).click();
  await page.getByText(/百旺未受理.*商品编码无效/).first().waitFor();
  assert.equal(submits,1);assert.equal(queries,0);
  assert.equal(await page.evaluate(()=>Object.keys(sessionStorage).filter(k=>k.startsWith('pms.cashier.invoice:')).flatMap(k=>JSON.parse(sessionStorage[k])).length),0);
 }finally{release();await browser.close()}
});

test('原申请二次确认、等待出票和等待原票分开显示，关闭后不重复开票',{timeout:65000},async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 const page=await browser.newPage({viewport:{width:375,height:640}});
 page.setDefaultTimeout(18000);
 let submit=0,approve=0,read=0,pdf=0;
 try{
  await page.route('**/*',async route=>{
   const req=route.request(),u=new URL(req.url());
   if(u.origin!==origin)return route.abort();
   if(u.pathname.endsWith('/postings/preflight'))return route.fulfill({json:{ok:true,collectorPrefilled:true,collectorName:'合成收款员'}});
   if(u.pathname.endsWith('/confirm'))submit++;
   if(u.pathname.endsWith('/approve'))approve++;
   if(u.pathname.endsWith('/reconcile')){
    read++;
    const r=await route.fetch();
    const o=await r.json();
    if(o.number&&read===1)return route.fulfill({json:{...o,state:'accepted',number:null,outcome:'accepted'}});
    return route.fulfill({response:r});
   }
   if(u.pathname.endsWith('/original.pdf')&&++pdf===1)return route.fulfill({status:503,json:{message:'原票生成中'}});
   return route.continue();
  });
  await page.clock.setFixedTime(new Date('2026-01-10T04:00:00Z'));await page.goto(origin);await page.locator('.projTab').filter({hasText:'泊位费'}).click();
  await page.locator('.mis-collection-panel').getByText('现金',{exact:true}).click();
  await page.locator('input[inputmode="decimal"]:visible').fill('37.60');
  await page.getByRole('button',{name:/^确认实收/}).click();
  await page.getByRole('button',{name:'是，开发票'}).click();
  await page.locator('#ci-name').fill('隔离二次确认');
  await page.getByRole('button',{name:'确认开票'}).click();
  await page.getByRole('button',{name:'不推送，继续开票'}).click();
  await page.getByRole('button',{name:'确认税率，继续开票'}).click();
  await page.getByText(/百旺已受理/).first().waitFor();
  await page.getByText(/等待百旺生成 PDF/).first().waitFor();
  assert.equal(await page.getByText('确认打印一份',{exact:true}).count(),0);
  await page.getByRole('link',{name:'下载原票 PDF'}).waitFor();
  await page.getByRole('button',{name:'暂不打印'}).click();
  assert.deepEqual([submit,approve,read,pdf],[1,2,2,2]);
 }finally{await browser.close()}
});

test('已收停车费只显示补销账，现场确认一次，不再收款或续期',{timeout:60000},async()=>{
 const browser=await chromium.launch({channel:'chrome'});
 try{
  for(const width of [1440,360]){
   const page=await browser.newPage({viewport:{width,height:width===360?580:900}});
   let posted=0,writes=0,matched;
   await page.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url());
    if(u.origin!==origin)return route.abort();
    if(u.pathname.endsWith('/postings/preflight')){
      matched=req.postDataJSON();
      return route.fulfill({json:{ok:true,collectorName:'原收款人',parking:{original:558,requestId:'20',txnNo:'PKTEST',plate:'测试车',method:'wechat',paidDate:'20261227',periods:['202701','202702','202703','202704','202705','202706']}}});
    }
    if(u.pathname.endsWith('/postings/settle-parking')){
      const body=req.postDataJSON();
      assert.deepEqual(body.billIds,matched.billIds);
      assert.equal(body.original,558);assert.equal(body.requestId,'20');assert.equal(body.confirmed,true);
      assert.equal(body.paymentMethod,undefined);
      posted++;
      await new Promise(r=>setTimeout(r,250));
      return route.fulfill({json:{original:558,synced:true,receiptNo:'PMS:TEST'}});
    }
    if(req.method()==='POST'&&/postings$|complete$|parking\/requests$/.test(u.pathname))writes++;
    return route.continue();
   });
   await page.clock.setFixedTime(new Date('2026-01-10T04:00:00Z'));await page.goto(origin);
   await page.locator('.projTab').filter({hasText:'泊位费'}).click();
   const panel=page.locator('.mis-collection-panel');
   const button=panel.getByRole('button',{name:'确认补销账',exact:true});
   await button.waitFor({timeout:12000});
   assert.equal(await panel.getByRole('button',{name:/确认实收|确认收款/}).count(),0);
   assert.equal(posted,0);
   await button.evaluate(el=>{el.click();el.click()});
   await panel.getByText(/一通 MIS 已销账并回读/).waitFor({timeout:8000});
   assert.equal(posted,1);assert.equal(writes,0);
   await page.close();
  }
 }finally{await browser.close()}
});

test('两类月账单自定义日期直接按原金额收款，只提交一次',{timeout:65000},async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try{
  for(const [label,width,height] of [['泊位费',390,570],['停车管理费',1440,720]]){
   const page=await browser.newPage({viewport:{width,height}});
   page.setDefaultTimeout(8000);
   const writes=[],key='a'.repeat(64);
   await page.route('**/*',route=>{
    const req=route.request(),u=new URL(req.url());
    if(u.origin!==origin)return route.abort();
    if(u.pathname.endsWith('/postings/preflight'))return route.fulfill({json:{ok:true,collectorName:'隔离收款员',renewal:{key,plate:'测试车牌',endDate:'2026-12-31'}}});
    if(u.pathname.endsWith('/mis/postings')){writes.push(req.postDataJSON());return route.fulfill({json:{id:93,status:'paid',txnNo:'TEST-93',amountCents:3760,paymentMethod:'cash',externalSyncStatus:'mis_queued'}})}
    if(u.pathname.endsWith('/postings/93'))return route.fulfill({json:{id:93,status:'paid',externalSyncStatus:'mis_queued'}});
    if(u.pathname.endsWith('/baiwang/availability'))return route.fulfill({json:{enabled:false}});
    return route.continue();
   });
   await page.clock.setFixedTime(new Date('2026-01-10T04:00:00Z'));await page.goto(origin);await page.locator('.projTab').filter({hasText:label}).click();
   const panel=page.locator('.mis-collection-panel:visible');
   await panel.locator('input[inputmode="decimal"]').fill('37.60');
   await panel.getByLabel('自定义车牌续期日期').check();
   const button=panel.getByRole('button',{name:/^确认实收/});
   assert.ok(await button.isDisabled());
   await panel.getByLabel('车牌实际到期日').fill('2028-02-29');
   await panel.getByText(/一通 MIS 销账核实后续至 2028-02-29/).waitFor();
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
   await button.click();await page.waitForTimeout(300);
   assert.equal(writes.length,1);assert.equal(writes[0].amountCents,3760);assert.equal(writes[0].renewalEndDate,'2028-02-29');
   assert.equal(writes[0].renewalKey,key);assert.equal(writes[0].billIds.length,12);
   await page.close();
  }
 }finally{await browser.close()}
});

test('收银台回执分开显示四项，续期和设备只重试各自的失败环节',{timeout:60000},async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try{
  for(const [width,height] of [[390,540],[1440,800]]){
   const page=await browser.newPage({viewport:{width,height}});page.setDefaultTimeout(8000);
   let charges=0;const retries=[];
   const data=()=>({id:97,status:'paid',txnNo:'TEST-97',amountCents:3760,paymentMethod:'cash',externalSyncStatus:'synced',
     parking:[{plate:'测试车',requestId:'22',endDate:'2028-02-29',state:retries.length===2?'synced':'payment_review',
       ...(retries.length?{renewedAt:'2027-01-01T00:00:00Z',downloadId:'93'}:{}),
       failureStage:retries.length?'download':'renewal',retryToken:'token'+retries.length,error:'隔离回执未确认'}]});
   await page.route('**/*',route=>{
    const req=route.request(),u=new URL(req.url());
    if(u.origin!==origin)return route.abort();
    if(u.pathname.endsWith('/postings/preflight'))return route.fulfill({json:{ok:true,collectorName:'隔离收款员'}});
    if(u.pathname.endsWith('/mis/postings')){charges++;return route.fulfill({json:data()})}
    if(u.pathname.endsWith('/postings/97'))return route.fulfill({json:data()});
    if(u.pathname.endsWith('/parking/requests/22/retry')){retries.push(req.postDataJSON());return route.fulfill({json:{state:'paid'}})}
    if(u.pathname.endsWith('/baiwang/availability'))return route.fulfill({json:{enabled:false}});
    return route.continue();
   });
   await page.clock.setFixedTime(new Date('2026-01-10T04:00:00Z'));await page.goto(origin);await page.locator('.projTab').filter({hasText:'泊位费'}).click();
   const panel=page.locator('.mis-collection-panel:visible');
   await panel.locator('input[inputmode="decimal"]').fill('37.60');
   await panel.getByRole('button',{name:/^确认实收/}).click();
   const dialog=page.getByRole('dialog',{name:'办理回执'});
   await dialog.getByText('设备尚未下发').waitFor();
   assert.equal(await dialog.locator('.done').count(),2);
   await dialog.getByRole('button',{name:'仅重试停车续期'}).click();
   await dialog.getByText('设备下发失败或未确认').waitFor();
   assert.equal(await dialog.locator('.done').count(),3);
   assert.equal(await dialog.getByRole('button',{name:'仅重试停车续期'}).count(),0);
   assert.ok(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth&&d.getBoundingClientRect().bottom<=innerHeight));
   await dialog.getByRole('button',{name:'仅重试设备下发'}).click();
   await dialog.getByText('设备下发已完成').waitFor();
   assert.equal(await dialog.locator('.done').count(),4);
   assert.equal(charges,1);assert.deepEqual(retries,[{stage:'renewal',token:'token0'},{stage:'download',token:'token1'}]);
   await page.close();
  }
 }finally{await browser.close()}
});
