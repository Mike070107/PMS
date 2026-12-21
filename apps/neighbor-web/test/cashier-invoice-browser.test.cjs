const test=require('node:test'),assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const origin='http://127.0.0.1:18758';
test('真实收银页四个入口：预览、后台确认、原票和本机默认驱动', {timeout:180000}, async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    for(const [tab,project,width,height,company,print] of [
      ['物业费','物业管理费',1440,900,false,true],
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
      await page.route('**/original.pdf',r=>delayOriginal?r.fulfill({status:503,contentType:'application/json',body:JSON.stringify({message:'测试原票服务稍后可用'})}):r.continue());
      try{
        await page.goto(origin);
        await page.locator('.projTab').filter({hasText:tab}).click();
        if(project==='IC卡')await page.getByLabel('发卡电脑',{exact:true}).selectOption({label:'隔离测试发卡电脑'});
        await page.locator('input[inputmode="decimal"]:visible').fill('37.60');
        await page.getByRole('button',{name:/^确认实收/}).click();
        await page.getByRole('button',{name:'是，开发票'}).click();
        const dialog=page.getByRole('dialog');
        await dialog.locator('.ci-product').getByText(project,{exact:true}).waitFor();
        assert.equal(await dialog.getByLabel('自然人').isChecked(),true);
        assert.equal(await page.locator('#ci-name').inputValue(),'88-6-301');
        assert.equal(await dialog.getByLabel('打印',{exact:true}).count(),0);
        if(!company)await page.locator('#ci-name').fill('88-6-301 测试住户');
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
        if(delayOriginal){await dialog.getByRole('button',{name:'继续办理原单'}).waitFor();assert.equal(await dialog.getByRole('button',{name:'直接打印'}).count(),0);
          delayOriginal=false;
          await page.evaluate(()=>{const key=Object.keys(sessionStorage).find(k=>k.startsWith('pms.cashier.invoice:'));
            const rows=JSON.parse(sessionStorage[key]);rows[0].print=true;sessionStorage[key]=JSON.stringify(rows)});
          await page.reload();}
        await dialog.getByRole('link',{name:'查看原票 PDF'}).waitFor({timeout:55000});
        await dialog.getByText('是否直接打印？',{exact:true}).waitFor();
        assert.equal(jobs.length,0);
        const decision=dialog.getByRole('button',{name:print?'直接打印':'暂不打印',exact:true});
        assert.ok(await decision.evaluate(el=>{const r=el.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight}));
        await decision.click();
        if(print)await dialog.getByText(/Windows 作业号/).waitFor({timeout:55000});
        else await dialog.waitFor({state:'hidden'});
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
      if(outcome==='failed')await page.route('**/fees/mis/postings',r=>r.fulfill({status:503,body:'{}'}));
      await page.goto(origin);
      const free=outcome==='free';
      await page.locator('.projTab').filter({hasText:free?'门禁卡':'物业费'}).click();
      if(free){
        await page.getByLabel('发卡电脑',{exact:true}).selectOption({label:'隔离测试发卡电脑'});
        await page.getByRole('button',{name:'零元发卡',exact:true}).click({timeout:4000});
        assert.equal(await page.locator('.cartFoot .payPick:visible').count(),0);
      }
      else await page.locator('input[inputmode="decimal"]:visible').fill('37.60');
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
      else await page.getByText(free?'零元发卡已登记':'本次登记结果未确认',{exact:free}).first().waitFor();
      if(free){
        await page.getByText(/楼栋 6 · 下发成功/).waitFor();
        assert.match(await page.getByLabel('发卡进度').innerText(),/写卡回读成功.*捷顺已登记/);
        assert.ok(!calls.some(url=>url.includes('/fees/baiwang/')));
      }
      assert.equal(await page.getByRole('dialog').count(),0);
      if(outcome==='cancelPreview')assert.ok(calls.every(url=>!url.endsWith('/confirm')&&!url.includes(':18759/')));
      else assert.ok(calls.every(url=>(!url.includes('/fees/baiwang/')||url.endsWith('/availability'))&&!url.includes(':18759/')));
      await page.close();
    }
  }finally{await browser.close()}
});
