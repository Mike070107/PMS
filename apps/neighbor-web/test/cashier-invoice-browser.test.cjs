const test=require('node:test'),assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const origin='http://127.0.0.1:'+(Number(process.env.CASHIER_SANDBOX_PORT)||18758);
test('真实收银页四个入口：预览、后台确认、原票预览和模拟打印队列', {timeout:180000}, async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    for(const [tab,project,width,height,company,print] of [
      ['物业费','物业费',1440,900,false,true],
      ['停车管理费','车辆管理费',390,650,true,false],
      ['泊位费','泊位费',320,500,false,false],
      ['门禁卡','IC卡',1280,720,true,false],
    ]){
      const page=await browser.newPage({viewport:{width,height}});
      page.setDefaultTimeout(10000);
      const errors=[],requests=[],jobs=[];
      let delayOriginal=project==='泊位费';
      page.on('pageerror',e=>errors.push(e.message));
      page.on('request',r=>requests.push(new URL(r.url()).pathname));
      page.on('response',async r=>{if(r.url()==='http://127.0.0.1:18759/invoice'&&r.request().method()==='POST')jobs.push(await r.json())});
      await page.route('**/*',r=>[origin,'http://127.0.0.1:18759'].includes(new URL(r.request().url()).origin)?r.continue():r.abort());
      if(process.env.CASHIER_DRIVER_TEST!=='1')await page.route('http://127.0.0.1:18759/invoice',r=>r.fulfill({json:{state:'spooled',job:17,device:'模拟打印机',driverTest:true}}));
      await page.route('**/original.pdf',r=>delayOriginal?r.fulfill({status:409,contentType:'application/json',body:JSON.stringify({message:'测试原票服务稍后可用'})}):r.continue());
      try{
        await page.route('**/postings/preflight',r=>r.fulfill({json:{ok:true,collectorPrefilled:true,collectorName:'合成收款员'}}));
        await page.clock.setFixedTime(new Date('2026-01-10T04:00:00Z'));await page.goto(origin);
        await page.locator('.projTab').filter({hasText:tab}).click();
        if(project==='IC卡')await page.getByLabel('发卡电脑',{exact:true}).selectOption({label:'隔离测试发卡电脑'});
        if(project!=='IC卡')await page.locator('.mis-collection-panel').getByText('现金',{exact:true}).click();
        await page.locator('input[inputmode="decimal"]:visible').fill('37.60');
        await page.getByRole('button',{name:/^确认实收/}).click();
        if(project==='IC卡')await page.getByRole('dialog',{name:'写门禁卡'}).getByRole('button',{name:'完成',exact:true}).click();
        await page.getByRole('button',{name:'是，开发票'}).click();
        const dialog=page.getByRole('dialog');
        await dialog.locator('.ci-product').getByText(project,{exact:true}).waitFor();
        assert.equal(await dialog.getByLabel('自然人').isChecked(),true);
        assert.equal(await page.locator('#ci-name').inputValue(),'88-6-301');
        assert.equal(await dialog.getByLabel('打印',{exact:true}).count(),0);
        if(!company)await page.locator('#ci-name').fill('88-6-301 测试住户');
        if(tab==='物业费'){
          const person=dialog.getByLabel('自然人');
          await person.uncheck();await person.check();
          assert.equal(await page.locator('#ci-name').inputValue(),'88-6-301 测试住户');
          const lines=dialog.locator('.ci-table-wrap tbody tr');
          await lines.nth(1).waitFor();
          assert.deepEqual((await lines.first().locator('td').allTextContents()).slice(1,5),['月','1','3.17','3.17']);
          assert.deepEqual((await lines.nth(1).locator('td').allTextContents()).slice(1,5),['月','11','3.13','34.43']);
        }
        assert.equal(await dialog.getByText('202601-202612',{exact:true}).count(),project==='IC卡'?0:1);
        if(company){
          await dialog.getByLabel('自然人').uncheck();
          const name=page.locator('#ci-name'),tax=page.locator('#ci-taxId');
          assert.equal(await name.inputValue(),'');
          await name.fill('上海联调');await page.getByRole('option').first().waitFor();
          await name.press('ArrowDown');await name.press('Enter');
          assert.equal(await name.inputValue(),'上海联调物业有限公司');
          assert.equal(await tax.inputValue(),'913100000000000001');
          await name.fill('上海联调设备');assert.equal(await tax.inputValue(),'');
          await page.getByRole('option').first().click();
          assert.equal(await tax.inputValue(),'913100000000000002');
        }
        assert.equal(requests.filter(p=>p.endsWith('/confirm')).length,0);
        const btn=dialog.getByRole('button',{name:'确认开票'});
        assert.ok(await btn.evaluate(el=>{const r=el.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight}));
        const submitting=page.waitForRequest(r=>r.url().endsWith('/confirm'));
        await btn.click();
        assert.equal((await submitting).postDataJSON().name,company?'上海联调设备有限公司':'88-6-301 测试住户');
        if(delayOriginal){await dialog.getByRole('button',{name:'继续办理原单'}).waitFor();assert.equal(await dialog.getByRole('button',{name:'确认打印一份'}).count(),0);
          delayOriginal=false;
          await page.evaluate(()=>{const key=Object.keys(sessionStorage).find(k=>k.startsWith('pms.cashier.invoice:'));
            const rows=JSON.parse(sessionStorage[key]);rows[0].print=true;sessionStorage[key]=JSON.stringify(rows)});
          await page.reload();}
        await dialog.getByRole('link',{name:'查看原票 PDF'}).waitFor({timeout:55000});
        const sheet=dialog.locator('canvas[aria-label="A4 打印预览"]');
        await sheet.waitFor();
        const box=await sheet.boundingBox();
        assert.ok(box.y>=0&&box.y+box.height<=height&&Math.abs(box.width/box.height-210/297)<.005);
        assert.ok(await sheet.evaluate(c=>{
          const {width:w,height:h}=c,px=c.getContext('2d').getImageData(0,0,w,h).data;
          return px.subarray(0,2*w*h).some(v=>v<180)&&px.subarray(2*w*h).every(v=>v===255);
        }));
        assert.equal(requests.filter(p=>p==='/invoice').length,0);
        if(process.env.INVOICE_SCREEN)await page.screenshot({path:process.env.INVOICE_SCREEN+width+'.png'});
        assert.equal(jobs.length,0);
        const decision=dialog.getByRole('button',{name:print?'确认打印一份':'暂不打印',exact:true});
        assert.ok(await decision.evaluate(el=>{const r=el.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight}));
        await decision.click();
        if(print)await dialog.getByText(/Windows 作业号/).waitFor({timeout:55000});
        else await page.getByRole('dialog',{name:'发票打印预览'}).waitFor({state:'hidden'});
        assert.equal(requests.filter(p=>p.endsWith('/confirm')).length,1);
        assert.ok(requests.filter(p=>p.endsWith('/original.pdf')).length>=(project==='泊位费'?2:1));
        assert.equal(jobs.length,print?1:0);
        if(print){assert.equal(jobs[0].driverTest,true);assert.ok(jobs[0].job>0)}
        assert.deepEqual(errors,[]);
        console.log(project,width+'x'+height,print?jobs[0]:'已开票、已回查，零打印请求');
      }catch(e){console.error(project,errors,(await page.locator('body').innerText()).slice(-1300));throw e}
      finally{await page.close()}
    }
    for(const outcome of ['decline','cancelPreview','failed','free']){
      const page=await browser.newPage();
      const calls=[];page.on('request',r=>calls.push(r.url()));
      if(outcome==='failed')await page.route('**/fees/mis/postings',r=>r.abort('timedout'));
      await page.route('**/postings/preflight',r=>r.fulfill({json:{ok:true,collectorPrefilled:true,collectorName:'合成收款员'}}));
      await page.clock.setFixedTime(new Date('2026-01-10T04:00:00Z'));await page.goto(origin);
      const free=outcome==='free';
      await page.locator('.projTab').filter({hasText:free?'门禁卡':'物业费'}).click();
      if(free){
        await page.getByLabel('发卡电脑',{exact:true}).selectOption({label:'隔离测试发卡电脑'});
        await page.getByRole('button',{name:'零元发卡',exact:true}).click({timeout:4000});
        assert.equal(await page.locator('.cartFoot .payPick:visible').count(),0);
      }
      else {
        await page.locator('.mis-collection-panel').getByText('现金',{exact:true}).click();
        await page.locator('input[inputmode="decimal"]:visible').fill('37.60');
      }
      const zeroRequest=free?page.waitForRequest(r=>r.url().endsWith('/business/complete')):null;
      await page.getByRole('button',{name:free?/^确认发卡/:/^确认实收/}).click();
      if(zeroRequest){
        const body=(await zeroRequest).postDataJSON();
        assert.equal(body.expectedAmountCents,0);assert.equal(body.free,true);assert.equal(body.ruleId,2);
        assert.equal(body.workstationId,'fixture');assert.equal(body.paymentMethod,undefined);
      }
      if(outcome==='decline')await page.getByRole('button',{name:'否',exact:true}).click();
      else if(outcome==='cancelPreview'){
        await page.getByRole('button',{name:'是，开发票'}).click();
        await page.locator('#ci-name').fill('取消前修改的抬头');
        await page.locator('.cashier-invoice').getByRole('button',{name:'取消',exact:true}).click();
      }
      else if(free)await page.getByRole('dialog',{name:'写门禁卡'}).getByRole('button',{name:'完成',exact:true}).click();
      if(free||outcome==='failed')await page.getByText(free?'零元发卡已登记':'本次登记结果未确认',{exact:free}).first().waitFor();
      if(free){
        await page.getByText(/楼栋 6 · 下发成功/).waitFor();
        assert.match(await page.getByLabel('发卡进度').innerText(),/写卡回读成功.*捷顺已登记/);
        assert.ok(!calls.some(url=>url.includes('/fees/baiwang/')));
      }
      assert.equal(await page.locator('dialog[open]:not(.payment-proof)').count(),0);
      if(outcome==='cancelPreview')assert.ok(calls.every(url=>!url.endsWith('/confirm')&&!url.includes(':18759/')));
      else assert.ok(calls.every(url=>(!url.includes('/fees/baiwang/')||url.endsWith('/availability'))&&!url.includes(':18759/')));
      await page.close();
    }
  }finally{await browser.close()}
});

test('零元发卡在原单换卡重试，写卡成功后持续显示后台登记与下发结果', {timeout:90000},async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try {
    for(const [width,height,paid] of [[1440,800,false],[390,590,false],[1280,600,true]]){
      const page=await browser.newPage({viewport:{width,height}});
      page.setDefaultTimeout(10000);
      let payments=0,retries=0,stage=0;
      const batch=()=>({id:3,addressSnapshot:'228/26/102',quantity:1,projectPhase:'phase2',
        status:['needs_operator','waiting_for_card','processing','processing','completed'][stage],deliverable:stage===4,
        items:[{id:7,sequence:1,replacementAttempt:stage===0?6+retries:null,cardStatus:stage>=2?'card_completed':'waiting_for_card',
          observedIcCardNo:stage===0?(retries?'0022DD44':'0936D803'):null,
          icCardNo:stage>=2?'ABCD1234':null,cardCompletedAt:stage>=2?'2026-12-22T01:10:30Z':null,
          lastErrorMessage:stage===0?'非枫桦景苑卡或卡片损坏，已停止写入':null,
          legacySyncStatus:stage>=3?'synced':'pending',legacyHouseSequence:stage>=3?10:null,
          accessStatus:stage===4?'controller_uploaded':'pending',controllerResults:stage===4?[{buildingNo:'26',status:'controller_uploaded',accessDatabaseWritten:true}]:[]}],
        events:[{itemId:7,step:['card_write','card_retry','card_write','legacy_sync','access_grant'][stage],
          status:stage===0?'failed':stage===1?'started':'succeeded',createdAt:new Date(Date.UTC(2026,11,22,1,10,22+retries*3+stage)).toISOString()}]});
      await page.route('**/address-tree',route=>route.fulfill({json:[{id:1,name:'联调小区',buildings:[{id:1,lane:'228',buildingNo:'26',houses:[{id:1,roomNo:'102'}]}]}]}));
      const invoiceCalls=[];
      await page.route('**/fees/baiwang/**',route=>{
        const path=new URL(route.request().url()).pathname.split('/fees/baiwang/')[1];
        invoiceCalls.push(path);
        const order={state:'issued',number:'TEST-0001',hash:'test-draft',amountCents:3760};
        switch(path){
          case 'availability':return route.fulfill({json:{enabled:true}});
          case 'cashier/81':return route.fulfill({json:{room:'228/26/102',project:'IC卡',amountCents:3760,txnNo:'TEST-81',order:null}});
          case 'cashier/81/preview':return route.fulfill({json:{hash:order.hash,invoice:{xsfMc:'联调销售方',hjje:'37.60',hjse:'0.00',detailParam:[{spmc:'IC卡',sl:'1',je:'37.60',slv:'0'}]}}});
          case 'cashier/81/confirm':
          case 'cashier/81/reconcile':return route.fulfill({json:order});
          case 'cashier/81/original.pdf':return route.fulfill({contentType:'application/pdf',body:'%PDF-1.4\\n%%EOF'});
          case 'cashier/81/pickup':return route.fulfill({status:503,json:{message:'测试不发送发票'}});
          default:return route.abort();
        }
      });
      let releasePayment;
      const holdPayment=new Promise(resolve=>{releasePayment=resolve});
      await page.route('**/business/complete',async route=>{
        payments++;
        await holdPayment;
        return route.fulfill({json:{id:81,txnNo:'TEST-81',amountCents:paid?3760:0,status:'paid',snapshot:{cardIssue:{batchId:3}}}});
      });
      await page.route('**/access-card-issuance/batches/3',route=>route.fulfill({json:batch()}));
      await page.route('**/batches/3/items/7/retry-write/*',route=>{
        assert.equal(route.request().method(),'POST');
        assert.equal(route.request().url().split('/').pop(),String(6+retries));
        retries++;stage=1;return route.fulfill({json:batch()});
      });
      await page.clock.setFixedTime(new Date('2026-01-10T04:00:00Z'));await page.goto(origin);
      await page.locator('.projTab').filter({hasText:'门禁卡'}).click();
      await page.getByLabel('发卡电脑',{exact:true}).selectOption({label:'隔离测试发卡电脑'});
      if(paid)await page.locator('input[inputmode="decimal"]:visible').fill('37.60');
      else await page.getByRole('button',{name:'零元发卡',exact:true}).click();
      await page.getByRole('button',{name:paid?/^确认实收/:/^确认发卡/}).click();
      const popup=page.getByRole('dialog',{name:'写门禁卡'});
      try {
        await popup.getByText(/正在登记本次发卡/).waitFor({timeout:3500});
        assert.ok(await popup.evaluate(d=>d.matches(':modal')));
      }finally{releasePayment()}
      await popup.getByText(/非枫桦景苑卡或卡片损坏/).waitFor();
      assert.match(await popup.innerText(),/隔离测试发卡电脑/);
      assert.match(await popup.innerText(),/0936D803/);
      assert.match(await popup.innerText(),/228\/26\/102/);
      await page.keyboard.press('Escape');
      await popup.waitFor({state:'hidden'});
      await page.getByRole('button',{name:'打开写卡窗口'}).click();
      await popup.waitFor();
      const progress=popup;
      await progress.getByText(/非枫桦景苑卡或卡片损坏/).waitFor();
      const retry=progress.getByRole('button',{name:'已换卡，重新验卡'});
      await retry.waitFor();
      if(process.env.CARD_UI_EVIDENCE)await page.screenshot({path:require('node:path').join(process.env.CARD_UI_EVIDENCE,'retry-'+width+'.png')});
      const box=await retry.boundingBox();
      assert.ok(box.y>=0&&box.y+box.height<=height);
      assert.equal(await page.getByRole('dialog').count(),1);
      assert.ok(await popup.evaluate(d=>d.scrollWidth<=d.clientWidth+1&&d.getBoundingClientRect().width<=520));
      assert.ok(await popup.evaluate(d=>d.contains(document.activeElement)));
      assert.match(await page.locator('.issue-receipt').innerText(),/26\/102/);
      assert.equal(await page.getByRole('button',{name:'继续给本户办理'}).count(),0);
      await retry.click();
      await progress.getByText(/已提交换卡重试/).waitFor();
      assert.doesNotMatch(await progress.innerText(),/0936D803/);
      stage=0;
      await retry.waitFor();
      assert.match(await progress.innerText(),/0022DD44/);
      assert.doesNotMatch(await progress.innerText(),/0936D803/);
      assert.equal(await progress.getByText(/非枫桦景苑卡或卡片损坏/).count(),1);
      await retry.click();
      await progress.getByText(/已提交换卡重试/).waitFor();
      assert.deepEqual(invoiceCalls,[],'写卡回执未成功时不进入开票流程');
      stage=2;
      await popup.getByText(/ABCD1234/).first().waitFor();
      assert.match(await popup.innerText(),/写卡成功/);
      assert.doesNotMatch(await popup.innerText(),/已换卡|门禁库写入|开票|继续给本户办理/);
      if(process.env.CARD_UI_EVIDENCE)await page.screenshot({path:require('node:path').join(process.env.CARD_UI_EVIDENCE,'written-'+width+'.png')});
      await popup.getByRole('button',{name:'完成',exact:true}).click();
      await popup.waitFor({state:'hidden'});
      if(paid){
        await page.getByRole('dialog').getByText(/写卡成功.*ABCD1234/).waitFor();
        assert.deepEqual(invoiceCalls,['availability']);
        if(process.env.CARD_UI_EVIDENCE)await page.screenshot({path:require('node:path').join(process.env.CARD_UI_EVIDENCE,'invoice-after-write.png')});
        await page.getByRole('button',{name:'是，开发票'}).click();
        await page.getByRole('dialog').getByText(/实收 ¥37.60/).waitFor();
        await page.getByRole('dialog').getByText('联调销售方').waitFor();
        assert.deepEqual(invoiceCalls,['availability','cashier/81','cashier/81/preview']);
        await page.getByRole('button',{name:'确认开票'}).click();
        await page.getByText('开票成功，已核对原票。').waitFor();
        await page.getByRole('button',{name:'暂不打印'}).click();
      }
      const background=page.getByLabel('发卡进度');
      await background.getByText(/ABCD1234/).first().waitFor();
      assert.match(await background.innerText(),/228\/26\/102/);
      assert.equal(await retry.count(),0);
      await page.getByRole('button',{name:'继续给本户办理'}).waitFor();
      stage=3;
      await background.getByText(/228\/26\/102\/10/).first().waitFor();
      assert.doesNotMatch(await background.innerText(),/发卡已完成/);
      stage=4;
      await background.getByText(/发卡已完成/).waitFor();
      assert.match(await background.innerText(),/楼栋 26 · 下发成功/);
      if(process.env.CARD_UI_EVIDENCE)await page.screenshot({path:require('node:path').join(process.env.CARD_UI_EVIDENCE,'done-'+width+'.png')});
      assert.equal(payments,1);assert.equal(retries,2);
      if(paid)assert.deepEqual(invoiceCalls.filter(p=>!p.endsWith('/pickup')),['availability','cashier/81','cashier/81/preview','cashier/81/confirm','cashier/81/reconcile','cashier/81/original.pdf']);
      else assert.deepEqual(invoiceCalls,[]);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      await page.close();
    }
  }finally{await browser.close();}
});

test('写卡小窗逐张显示回读，结果不明确时不允许重新写卡',{timeout:45000},async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    const page=await browser.newPage({viewport:{width:340,height:400}});
    page.setDefaultTimeout(9000);
    let stage=0,payments=0,checks=0;
    await page.route('**/fees/baiwang/availability',route=>{checks++;return route.fulfill({json:{enabled:true}})});
    const first={id:91,sequence:1,cardStatus:'card_completed',icCardNo:'ABCD0091',legacySyncStatus:'pending'};
    await page.route('**/business/complete',route=>{
      payments++;
      assert.equal(route.request().postDataJSON().quantity,2);
      assert.equal(route.request().postDataJSON().expectedAmountCents,7520);
      return route.fulfill({json:{id:92,txnNo:'TEST-92',amountCents:7520,status:'paid',snapshot:{cardIssue:{batchId:92}}}});
    });
    await page.route('**/access-card-issuance/batches/92',route=>route.fulfill({json:{
      id:92,addressSnapshot:'88/6/301',quantity:2,projectPhase:'phase2',status:stage===1?'needs_operator':'processing',
      items:[first,stage===2?{...first,id:92,sequence:2,icCardNo:'ABCD0092'}:
        {id:92,sequence:2,cardStatus:'waiting_for_card',requiresCardCheck:stage===1,
          lastErrorMessage:stage===1?'写卡后状态或 ICNO 回读不一致':null,legacySyncStatus:'pending'}],events:[]
    }}));
    await page.clock.setFixedTime(new Date('2026-01-10T04:00:00Z'));await page.goto(origin);
    await page.locator('.projTab').filter({hasText:'门禁卡'}).click();
    await page.getByLabel('发卡电脑',{exact:true}).selectOption({label:'隔离测试发卡电脑'});
    await page.getByRole('button',{name:'增加发卡张数'}).click();
    await page.getByRole('button',{name:/^确认实收.*75.20/}).waitFor();
    await page.locator('input[inputmode="decimal"]:visible').fill('75.20');
    await page.getByRole('button',{name:/^确认实收/}).click();
    const popup=page.getByRole('dialog',{name:'写门禁卡'});
    await popup.getByText('请放下一张卡').waitFor();
    assert.match(await popup.innerText(),/ABCD0091/);
    assert.equal(await popup.getByRole('button',{name:'完成'}).count(),0);
    stage=1;
    await popup.getByText(/请勿重写/).waitFor();
    assert.equal(await popup.getByRole('button',{name:/重新验卡/}).count(),0);
    assert.ok(await popup.evaluate(d=>d.scrollWidth<=d.clientWidth+1 && d.getBoundingClientRect().bottom<=innerHeight));
    stage=2;
    await popup.getByText('写卡成功').waitFor();
    assert.match(await popup.innerText(),/ABCD0092/);
    const finish=popup.getByRole('button',{name:'完成'});
    const box=await finish.boundingBox();
    assert.ok(box.y>=0&&box.y+box.height<=400);
    assert.equal(checks,0);
    await finish.click();
    await page.getByRole('dialog').getByText(/ABCD0091、ABCD0092/).waitFor();
    await page.getByRole('button',{name:'否',exact:true}).click();
    await page.getByRole('button',{name:'继续给本户办理'}).waitFor();
    assert.equal(checks,1);
    assert.equal(payments,1);
  }finally{await browser.close()}
});

test('同一卡捷顺查重完成后显示写卡进度，回读失败时不允许换卡或开票',{timeout:35000},async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    const page=await browser.newPage({viewport:{width:390,height:590}});
    page.setDefaultTimeout(8000);
    let stage=0,charges=0,reviews=0;
    const unexpected=[];
    await page.route('**/fees/baiwang/**',r=>{unexpected.push('invoice');return r.abort()});
    await page.route('**/business/complete',r=>{charges++;return r.fulfill({json:{
      id:71,txnNo:'TEST-71',amountCents:3760,status:'paid',snapshot:{cardIssue:{batchId:71}}
    }})});
    const reviewed={id:71,addressSnapshot:'88/6/301',quantity:1,projectPhase:'phase2',status:'processing',events:[],
      items:[{id:71,sequence:1,cardStatus:'card_completed',icCardNo:'ABCD0071',legacySyncStatus:'pending',accessStatus:'pending'}]};
    await page.route('**/batches/71/items/71/review/7',r=>{
      assert.equal(r.request().method(),'POST');reviews++;stage=3;
      return r.fulfill({json:reviewed});
    });
    await page.route('**/access-card-issuance/batches/71',r=>r.fulfill({json:stage===3?reviewed:{
      id:71,addressSnapshot:'88/6/301',quantity:1,projectPhase:'phase2',status:stage===2?'needs_operator':'processing',
      items:[{id:71,sequence:1,cardStatus:'waiting_for_card',legacySyncStatus:'pending',accessStatus:'pending',
        preflightStatus:['pending','clear',undefined][stage],writeInProgress:stage===1,
        requiresCardCheck:stage===2,reviewUid:stage===2?'ABCD0071':null,reviewAttempt:stage===2?7:null,reviewAt:stage===2?'2026-12-22T02:20:29Z':null,
        lastErrorMessage:stage===2?'大铁门授权回读校验失败':'正在查询捷顺系统是否已登记这张卡'}],
      events:[{itemId:71,step:'card_write',status:'failed',createdAt:'2026-12-22T02:20:35Z',message:'非枫桦景苑卡或卡片损坏，已停止写入'}]
    }}));
    await page.clock.setFixedTime(new Date('2026-01-10T04:00:00Z'));await page.goto(origin);
    await page.locator('.projTab').filter({hasText:'门禁卡'}).click();
    await page.getByLabel('发卡电脑',{exact:true}).selectOption({label:'隔离测试发卡电脑'});
    await page.locator('input[inputmode="decimal"]:visible').fill('37.60');
    await page.getByRole('button',{name:/^确认实收/}).click();
    const dialog=page.getByRole('dialog',{name:'写门禁卡'});
    await dialog.getByText('正在查询捷顺登记').waitFor();
    stage=1;
    await dialog.getByText(/捷顺查重通过，正在验卡或写卡/).waitFor();
    assert.doesNotMatch(await dialog.innerText(),/正在查询捷顺/);
    stage=2;
    await dialog.getByText('写卡结果待核对').waitFor();
    assert.match(await dialog.innerText(),/大铁门授权回读校验失败/);
    assert.match(await dialog.innerText(),/10:20:29/);
    assert.doesNotMatch(await dialog.innerText(),/10:20:35|未写入|重新验卡|非枫桦景苑卡/);
    if(process.env.CARD_UI_EVIDENCE)await page.screenshot({path:require('node:path').join(process.env.CARD_UI_EVIDENCE,'readback-review.png')});
    await dialog.getByRole('button',{name:'收起'}).click();
    await page.getByLabel('发卡进度').getByText('大铁门授权回读校验失败').waitFor();
    assert.equal(charges,1);assert.deepEqual(unexpected,[]);
    await page.getByRole('button',{name:'打开写卡窗口'}).click();
    await dialog.getByRole('button',{name:'核对原卡并续办'}).click();
    await dialog.getByText('写卡成功').waitFor();
    assert.match(await dialog.innerText(),/ABCD0071/);
    assert.equal(charges,1);assert.equal(reviews,1);assert.deepEqual(unexpected,[]);
  }finally{await browser.close()}
});

test('未登记授权卡警示，空白卡、已发卡和原单不误报复制卡',{timeout:45000},async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try{
   for(const [ref,reason,title,replace] of [
    ['CARD_RISK','疑似非法复制卡。已有大铁门权限，捷顺无登记，已停止发卡。','疑似非法复制卡',true],
    ['CARD_REPLACE','非本小区卡','非本小区卡',true],
    ['CARD_ORIGINAL','请回到原任务 #5 核对原卡并续办。','本次未重复写卡',false],
    ['duplicate','捷顺用户姓名 228/26/1103/10','此卡已发卡',false]
   ]){
     const page=await browser.newPage({viewport:{width:390,height:590}});
     page.setDefaultTimeout(7000);
     await page.route('**/business/complete',r=>r.fulfill({json:{id:81,txnNo:'TEST-81',amountCents:0,status:'paid',snapshot:{cardIssue:{batchId:31}}}}));
     await page.route('**/access-card-issuance/batches/31',r=>r.fulfill({json:{
       id:31,addressSnapshot:'88/6/301',quantity:1,projectPhase:'phase2',status:'needs_operator',
       items:[{id:31,sequence:1,cardStatus:replace?'waiting_for_card':'duplicate_card',legacySyncStatus:'pending',accessStatus:'pending',
         observedIcCardNo:ref==='CARD_RISK'?'0A00BC12':ref==='duplicate'?'0B001133':null,
         replacementAttempt:replace?3:null,lastErrorRef:ref,lastErrorMessage:reason}],events:[]}}));
     await page.clock.setFixedTime(new Date('2026-01-10T04:00:00Z'));await page.goto(origin);
     await page.locator('.projTab').filter({hasText:'门禁卡'}).click();
     await page.getByLabel('发卡电脑',{exact:true}).selectOption({label:'隔离测试发卡电脑'});
     await page.getByRole('button',{name:'零元发卡',exact:true}).click();
     await page.getByRole('button',{name:/^确认发卡/}).click();
     const d=page.getByRole('dialog',{name:'写门禁卡'});
     await d.getByText(title,{exact:true}).waitFor();
     if(ref==='CARD_RISK')assert.match(await d.innerText(),/0A00BC12/);
     if(ref==='duplicate')assert.match(await d.innerText(),/0B001133/);
     if(ref==='CARD_REPLACE')assert.match(await d.innerText(),/本次未读到卡号/);
     assert.equal((await d.innerText()).includes('非法复制卡'),ref==='CARD_RISK');
     if(ref==='CARD_ORIGINAL')assert.doesNotMatch(await d.innerText(),/原任务|请回|#5/);
     if(ref==='duplicate')assert.ok((await d.innerText()).includes('228/26/1103/10'));
     assert.equal(await d.getByRole('button',{name:'已换卡，重新验卡'}).count(),replace?1:0);
     if(process.env.CARD_UI_EVIDENCE && ref==='CARD_RISK')await page.screenshot({path:require('node:path').join(process.env.CARD_UI_EVIDENCE,'risk.png')});
     await page.close();
   }
 }finally{await browser.close()}
});

test('中断续办直接显示本次房号，自动复核失败后原窗重试，完成前不计费或开票',{timeout:60000},async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try{
  for(const [width,height] of [[390,590],[1366,530]]){
   const page=await browser.newPage({viewport:{width,height}});page.setDefaultTimeout(8500);
   let stage=0,sales=0,reviews=0,invoices=0;
   await page.route('**/business/complete',r=>{sales++;return r.fulfill({json:{id:95,txnNo:'TEST-95',amountCents:3760,status:'pending_card',snapshot:{cardIssue:{batchId:95}}}})});
   await page.route('**/fees/baiwang/**',r=>{invoices++;return r.fulfill({json:{enabled:false}})});
   const snapshot=()=>({id:95,addressSnapshot:'88/6/301',quantity:1,projectPhase:'phase2',
     status:stage===3?'completed':stage===2?'processing':'needs_operator',deliverable:stage===3,
     events:[{itemId:95,step:'card_resume',status:'started',createdAt:'2026-12-22T02:20:29Z'}],
     items:[{id:95,sequence:1,cardStatus:stage>=2?'card_completed':'waiting_for_card',
       legacySyncStatus:stage===3?'synced':'pending',accessStatus:stage===3?'controller_uploaded':'pending',
       icCardNo:stage>=2?'ABCD0095':null,requiresCardCheck:stage<2,reviewUid:'ABCD0095',reviewPending:stage===0,
       reviewMessage:stage===1?'原卡复核未通过，请放回原卡后重新核对':null,reviewAttempt:stage===1?7:null}]});
   await page.route('**/access-card-issuance/batches/95',r=>r.fulfill({json:snapshot()}));
   await page.route('**/batches/95/items/95/review/7',r=>{reviews++;stage=2;return r.fulfill({json:snapshot()})});
   await page.clock.setFixedTime(new Date('2026-01-10T04:00:00Z'));await page.goto(origin);await page.locator('.projTab').filter({hasText:'门禁卡'}).click();
   await page.getByLabel('发卡电脑',{exact:true}).selectOption({label:'隔离测试发卡电脑'});
   await page.locator('input[inputmode="decimal"]:visible').fill('37.60');
   await page.getByRole('button',{name:/^确认实收/}).click();
   const dialog=page.getByRole('dialog',{name:'写门禁卡'});
   await dialog.getByText('已识别原卡，正在续办').waitFor();
   const text=await dialog.innerText();assert.match(text,/88\/6\/301/);assert.match(text,/ABCD0095/);assert.doesNotMatch(text,/请回|#|验卡失败/);
   stage=1;const retry=dialog.getByRole('button',{name:'重新核对原卡'});
   await retry.waitFor();assert.ok(await retry.evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight));
   await retry.click();await dialog.getByText('原卡复核通过').waitFor();await dialog.getByRole('button',{name:'完成'}).click();
   await page.getByText('发卡未办结，暂未计入实收').waitFor();
   assert.deepEqual([sales,reviews,invoices],[1,1,0]);
   stage=3;await page.getByText('收款已登记',{exact:true}).waitFor();
   assert.equal(sales,1);assert.equal(reviews,1);await page.close();
  }
 }finally{await browser.close()}
});

test('重复卡换卡按钮在当前小窗重新验卡，不再次收银',{timeout:45000},async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try{
  for(const [width,height] of [[390,590],[1280,420]]){
   const page=await browser.newPage({viewport:{width,height}});page.setDefaultTimeout(5500);
   let payments=0,retries=0;
   const snapshot=()=>({id:98,addressSnapshot:'88/6/301',quantity:1,projectPhase:'phase2',status:retries?'processing':'needs_operator',
    items:[{id:99,sequence:1,cardStatus:retries?'card_completed':'duplicate_card',legacySyncStatus:'pending',accessStatus:'pending',
     icCardNo:retries?'ABCD0099':null,replacementAttempt:retries?null:1,lastErrorRef:retries?null:'DEADBEEF',
     lastErrorMessage:retries?null:'这张卡已在捷顺系统发过：88/6/302/8，捷顺系统编号 123。本次已停止，不会重复写卡。'}],events:[]});
   await page.route('**/business/complete',r=>{payments++;return r.fulfill({json:{id:98,txnNo:'TEST-98',amountCents:0,status:'pending_card',snapshot:{cardIssue:{batchId:98}}}})});
   await page.route('**/access-card-issuance/batches/98',r=>r.fulfill({json:snapshot()}));
   await page.route('**/batches/98/items/99/retry-write/1',r=>{assert.equal(r.request().method(),'POST');retries++;return r.fulfill({json:snapshot()})});
   await page.clock.setFixedTime(new Date('2026-01-10T04:00:00Z'));await page.goto(origin);await page.locator('.projTab').filter({hasText:'门禁卡'}).click();
   await page.getByLabel('发卡电脑',{exact:true}).selectOption({label:'隔离测试发卡电脑'});
   await page.getByRole('button',{name:'零元发卡',exact:true}).click();await page.getByRole('button',{name:/^确认发卡/}).click();
   const d=page.getByRole('dialog',{name:'写门禁卡'});await d.getByText('此卡已发卡',{exact:true}).waitFor();
   assert.match(await d.innerText(),/88\/6\/302\/8/);
   assert.match(await d.innerText(),/换一张已初始化/);
   const btn=d.getByRole('button',{name:'已换卡，重新验卡'});
   assert.ok(await btn.evaluate(b=>b.getBoundingClientRect().bottom<=innerHeight));
   await btn.click();await d.getByText('ABCD0099').waitFor();assert.deepEqual([payments,retries],[1,1]);
   await page.close();
  }
 }finally{await browser.close()}
});
