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
        await page.locator('input[inputmode="decimal"]:visible').fill('37.60');
        await page.getByRole('button',{name:/^确认实收/}).click();
        await page.getByRole('button',{name:'是，开发票'}).click();
        const dialog=page.getByRole('dialog');
        await dialog.getByText(project,{exact:true}).waitFor();
        assert.equal(await dialog.getByLabel('自然人').isChecked(),true);
        assert.equal(await page.locator('#ci-name').inputValue(),'88-6-301');
        assert.equal(await dialog.getByLabel('打印',{exact:true}).isChecked(),true);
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
        if(!print)await dialog.getByLabel('打印',{exact:true}).uncheck();
        const btn=dialog.getByRole('button',{name:'确认开票'});
        assert.ok(await btn.evaluate(el=>{const r=el.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight}));
        await btn.click();
        if(delayOriginal){await dialog.getByRole('button',{name:'继续办理原单'}).waitFor();delayOriginal=false;await page.reload();}
        await dialog.getByRole('link',{name:'查看原票 PDF'}).waitFor({timeout:55000});
        if(print)await dialog.getByText(/Windows 作业号/).waitFor({timeout:55000});
        else await dialog.getByText('已开票，已取得原票。',{exact:true}).waitFor();
        assert.equal(requests.filter(p=>p.endsWith('/confirm')).length,1);
        assert.ok(requests.filter(p=>p.endsWith('/original.pdf')).length>=(project==='泊位费'?2:1));
        assert.equal(jobs.length,print?1:0);
        if(print){assert.equal(jobs[0].driverTest,true);assert.ok(jobs[0].job>0)}
        assert.deepEqual(errors,[]);
        console.log(project,width+'x'+height,print?jobs[0]:'已开票、已回查，零打印请求');
      }catch(e){console.error(project,errors,(await page.locator('body').innerText()).slice(-1300));throw e}
      finally{await page.close()}
    }
    for(const outcome of ['decline','failed','free']){
      const page=await browser.newPage();
      const calls=[];page.on('request',r=>calls.push(r.url()));
      if(outcome==='failed')await page.route('**/fees/mis/postings',r=>r.fulfill({status:503,body:'{}'}));
      await page.goto(origin);
      const free=outcome==='free';
      await page.locator('.projTab').filter({hasText:free?'门禁卡':'物业费'}).click();
      if(free)await page.getByRole('button',{name:/赠卡（0 元/}).click();
      else await page.locator('input[inputmode="decimal"]:visible').fill('37.60');
      await page.getByRole('button',{name:/^确认实收/}).click();
      if(outcome==='decline')await page.getByRole('button',{name:'否',exact:true}).click();
      else await page.getByText(free?'收款已登记':'本次登记结果未确认',{exact:free}).first().waitFor();
      assert.equal(await page.getByRole('dialog').count(),0);
      assert.ok(calls.every(url=>(!url.includes('/fees/baiwang/')||url.endsWith('/availability'))&&!url.includes(':18759/')));
      await page.close();
    }
  }finally{await browser.close()}
});
