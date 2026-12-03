const test=require('node:test'),assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const origin='http://127.0.0.1:18760';
test('收费办理菜单内保存草稿、回读、认证和启停；并发更新保留原表单',{timeout:120000},async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  const settings=async()=>{await page.getByRole('heading',{name:'开票账号配置'}).waitFor();await page.getByText('隔离测试物业公司',{exact:true}).waitFor()};
  const save=()=>page.getByRole('button',{name:'保存配置'}).click();
  const enable=page.getByRole('checkbox',{name:'启用正式开票'});
  try{
    await page.goto(origin);
    await page.getByRole('group',{name:'收费办理'}).getByRole('link',{name:'开票账号配置'}).click();await settings();
    assert.equal(new URL(page.url()).pathname,'/invoice-account');
    await enable.check();await save();
    assert.equal(await page.locator('[aria-invalid="true"]').count(),14);
    assert.equal(await page.locator(':focus').getAttribute('id'),'ia-phone');
    await enable.uncheck();
    await page.getByLabel('百旺登录手机号').fill('13000000000');await save();
    await page.getByText('配置已保存，正式开票已关闭').waitFor();
    await page.reload();await settings();assert.equal(await page.getByLabel('百旺登录手机号').inputValue(),'13000000000');
    const read=await page.request.get(origin+'/api/v1/fees/baiwang/account'),old=await read.json();
    await page.getByLabel('销售方纳税人识别号').fill('913100000000000001');
    for(const [i,project] of ['物业管理费','车辆管理费','泊位费','IC卡'].entries()){
      const group=page.getByRole('group',{name:project,exact:true});
      await group.getByLabel('带分类简称的商品名称').fill('*联调服务*'+project);
      await group.getByLabel('税收分类编码').fill('1'.repeat(18)+i);
      await group.getByLabel('税率（%）').fill('1');
    }
    await save();await page.getByText('配置已保存，正式开票已关闭').waitFor();
    const stale=await page.request.put(origin+'/api/v1/fees/baiwang/account',{headers:{Origin:origin},data:{...old.account,revision:old.revision}});
    assert.equal(stale.status(),409);
    await page.getByText('百旺短信认证',{exact:true}).click();
    await page.getByRole('button',{name:'获取登录验证码'}).click();
    await page.getByLabel('短信验证码').fill('000000');
    await page.getByRole('button',{name:'连接百旺',exact:true}).click();await page.getByText('PMS 后台已连接百旺').waitFor();
    await enable.check();await save();await page.getByText('配置已保存，正式开票已启用').waitFor();
    assert.equal((await (await page.request.get(origin+'/api/v1/fees/baiwang/availability')).json()).enabled,true);
    await page.setViewportSize({width:360,height:540});await page.reload();await settings();
    await enable.uncheck();await save();await page.getByText('配置已保存，正式开票已关闭').waitFor();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    assert.equal((await (await page.request.get(origin+'/api/v1/fees/baiwang/availability')).json()).enabled,false);
    assert.deepEqual(errors,[]);
  }catch(e){console.error(errors,(await page.locator('body').innerText()).slice(-1100));throw e}
  finally{await browser.close()}
});
