const test=require('node:test'),assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const origin=process.env.CASHIER_TEST_ORIGIN||'http://127.0.0.1:18760';
test('收费办理菜单内保存草稿、回读、认证和启停；并发更新保留原表单',{timeout:120000},async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  const settings=async()=>{await page.getByRole('heading',{name:'开票账号配置'}).waitFor();await page.getByText('隔离测试物业公司',{exact:true}).waitFor()};
  const save=()=>page.getByRole('button',{name:'保存配置'}).click();
  const enable=page.getByRole('checkbox',{name:'启用正式开票'});
  try{
    await page.goto(origin+'/?account');
    await page.getByRole('group',{name:'收费办理'}).getByRole('link',{name:'开票账号配置'}).click();await settings();
    assert.equal(new URL(page.url()).pathname,'/invoice-account');
    const login=page.getByRole('group',{name:'百旺短信登录',exact:true});
    assert.ok(await login.isVisible(),'账号未保存时也应显示短信登录入口');
    assert.ok(await login.getByRole('button',{name:'获取登录验证码'}).isDisabled());
    assert.ok(await login.getByLabel('短信验证码',{exact:true}).isDisabled());
    await enable.check();await save();
    assert.equal(await page.locator('[aria-invalid="true"]').count(),6);
    assert.equal(await page.locator(':focus').getAttribute('id'),'ia-phone');
    await enable.uncheck();
    await page.getByLabel('百旺登录手机号').fill('13000000000');await save();
    await page.getByText('配置已保存，正式开票已关闭').waitFor();
    await page.reload();await settings();assert.equal(await page.getByLabel('百旺登录手机号').inputValue(),'13000000000');
    const read=await page.request.get(origin+'/api/v1/fees/baiwang/account'),old=await read.json();
    await page.getByLabel('销售方纳税人识别号').fill('913100000000000001');
    assert.ok(await page.getByRole('button',{name:'物业管理费对应的百旺商品'}).isDisabled());
    await save();await page.getByText('配置已保存，正式开票已关闭').waitFor();
    const stale=await page.request.put(origin+'/api/v1/fees/baiwang/account',{headers:{Origin:origin},data:{...old.account,revision:old.revision}});
    assert.equal(stale.status(),409);
    assert.ok(await login.getByRole('button',{name:'获取登录验证码'}).isEnabled());
    await page.getByRole('button',{name:'获取登录验证码'}).click();
    await page.route('**/fees/baiwang/connection/login',route=>route.fulfill({status:400,json:{message:'验证码无效，请重新输入'}}),{times:1});
    await login.getByLabel('短信验证码',{exact:true}).fill('111111');
    await login.getByRole('button',{name:'连接百旺',exact:true}).click();
    await login.getByRole('alert').waitFor();
    assert.equal(await login.getByLabel('短信验证码',{exact:true}).inputValue(),'111111');
    await page.getByLabel('短信验证码').fill('000000');
    await page.getByRole('button',{name:'连接百旺',exact:true}).click();await page.getByText('PMS 后台已连接百旺').waitFor();
    for(const [project,name] of [['物业管理费','物业费'],['车辆管理费','车库管理费'],['泊位费','泊位费'],['IC卡','IC卡']]){
      const group=page.getByRole('group',{name:project,exact:true});
      await group.getByRole('button',{name:project+'对应的百旺商品'}).click();
      await group.getByRole('textbox',{name:'搜索百旺商品'}).fill(name);
      await group.getByRole('button',{name:'*现代服务*'+name,exact:false}).click();
      assert.equal(await group.getByRole('textbox').count(),0);
      await group.getByText('6%',{exact:true}).waitFor();
    }
    await enable.check();
    await login.getByRole('button',{name:'重新登录',exact:true}).click();
    await login.getByLabel('短信验证码',{exact:true}).fill('000000');
    await login.getByRole('button',{name:'连接百旺',exact:true}).click();
    await login.getByText('百旺已连接',{exact:true}).waitFor();
    assert.ok(await enable.isChecked());
    assert.ok(await page.getByRole('button',{name:'保存配置'}).isEnabled());
    await save();await page.getByText('配置已保存，正式开票已启用').waitFor();
    assert.equal((await (await page.request.get(origin+'/api/v1/fees/baiwang/availability')).json()).enabled,true);
    await page.setViewportSize({width:360,height:540});await page.reload();await settings();
    await enable.uncheck();await save();await page.getByText('配置已保存，正式开票已关闭').waitFor();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    assert.equal((await (await page.request.get(origin+'/api/v1/fees/baiwang/availability')).json()).enabled,false);
    // 更换绑定身份使旧后台会话失效；使用同一入口重新短信登录。
    await page.getByLabel('百旺登录手机号').fill('13000000001');await save();
    await page.getByText('百旺尚未连接',{exact:true}).waitFor();
    await login.getByRole('button',{name:'获取登录验证码'}).click();
    await login.getByLabel('短信验证码',{exact:true}).fill('000000');
    await login.getByLabel('短信验证码',{exact:true}).press('Enter');
    await page.getByText('PMS 后台已连接百旺',{exact:true}).waitFor();
    await page.reload();await settings();
    assert.ok(await login.getByRole('button',{name:'重新登录'}).isEnabled());
    assert.ok(await page.getByRole('button',{name:'物业管理费对应的百旺商品'}).isEnabled());
    assert.deepEqual(errors,[]);
  }catch(e){console.error(errors,(await page.locator('body').innerText()).slice(-1100));throw e}
  finally{await browser.close()}
});
