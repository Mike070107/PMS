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
    assert.equal(await login.getByLabel('短信验证码',{exact:true}).count(),0);
    assert.ok(!await page.locator('#ia-products').isVisible());
    await enable.check();await save();
    assert.equal(await page.locator('[aria-invalid="true"]').count(),2);
    assert.equal(await page.locator(':focus').getAttribute('id'),'ia-phone');
    await enable.uncheck();
    await page.getByLabel('百旺登录手机号').fill('13000000000');await save();
    await page.getByText('配置已保存，正式开票已关闭').waitFor();
    await page.reload();await settings();assert.equal(await page.getByLabel('百旺登录手机号').inputValue(),'13000000000');
    const read=await page.request.get(origin+'/api/v1/fees/baiwang/account'),old=await read.json();
    await page.getByLabel('销售方纳税人识别号').fill('913100000000000001');
    await page.getByRole('button',{name:/开票项目/}).click();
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
    await page.getByRole('button',{name:/开票项目/}).click();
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
    await page.getByRole('button',{name:/开票项目/}).click();
    assert.ok(await page.getByRole('button',{name:'物业管理费对应的百旺商品'}).isEnabled());
    assert.deepEqual(errors,[]);
  }catch(e){console.error(errors,(await page.locator('body').innerText()).slice(-1100));throw e}
  finally{await browser.close()}
});

test('旧简称按百旺精确匹配，避开相似商品，保留手选，重名和税率变化逐项拦截',async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    const page=await browser.newPage({viewport:{width:1366,height:640}});
    const names={'01':'物业管理费','14':'车库管理费','04':'泊位费',access_card:'IC卡'};
    const product=(name,id)=>({id,spmc:name,spmcJc:'*生产生活服务*'+name,spbm:'3079900000000000000',rateBps:600});
    const catalog=Object.fromEntries(Object.entries(names).map(([k,n])=>[k,{...product(n),spmc:k==='01'?'物业管理':n,spmcJc:'*现代服务*'+(k==='01'?'物业费':n)}]));
    const record={account:{loginPhone:'13000000000',sellerTaxId:'913100000000000001',issuingEnabled:false,catalog},connected:true,tenantName:'隔离测试物业公司',revision:'old'};
    let saves=0,problem=true,submitted;
    await page.route('**/fees/baiwang/account',async route=>{
      if(route.request().method()==='PUT'){
        saves++;submitted=route.request().postDataJSON();
        if(Object.keys(submitted.selections).length!==4)return route.fulfill({status:409,json:{message:'百旺商品不存在、已变更或有重名，请从商品列表重新选择'}});
        for(const [k,row] of Object.entries(submitted.selections))catalog[k]=product(row.term,row.id);
        record.account.issuingEnabled=submitted.issuingEnabled;
      }
      return route.fulfill({json:record});
    });
    await page.route('**/fees/baiwang/account/products*',route=>{
      const term=new URL(route.request().url()).searchParams.get('term');
      const rows=Object.entries(names).map(([k,n])=>product(n,'vendor-'+k));
      rows.unshift(product('电梯IC卡','lift'),product('泊位费（置业）','other'),product('物业管理','short'));
      if(problem){rows.push(product('IC卡','dup'));rows.find(r=>r.spmc==='泊位费').rateBps=300}
      return route.fulfill({json:rows.filter(r=>r.spmc.includes(term||''))});
    });
    await page.goto(origin+'/invoice-account');
    const save=page.getByRole('button',{name:'保存配置'});
    await page.getByLabel('启用正式开票').check();
    await save.click();
    assert.equal(saves,0,'存在冲突时不提交旧简称');
    assert.equal(await page.locator('.bw-picker-trigger[aria-invalid=true]').count(),2);
    assert.ok(await page.getByText('*生产生活服务*物业管理费',{exact:false}).isVisible());
    assert.ok(await page.getByText('*生产生活服务*车库管理费',{exact:false}).isVisible());
    problem=false;
    await page.setViewportSize({width:360,height:540});
    await page.getByRole('button',{name:'从百旺匹配商品'}).click();
    await page.getByText(/已匹配 4 项/).waitFor({timeout:6000});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    const picker=page.getByRole('button',{name:'IC卡对应的百旺商品'});
    await picker.click();
    await page.getByRole('button',{name:/生产生活服务.*IC卡 307/}).filter({hasText:'*生产生活服务*IC卡'}).click();
    await save.click();
    await page.getByText('配置已保存，正式开票已启用').waitFor({timeout:6000});
    assert.equal(saves,1);
    for(const [k,n] of Object.entries(names))assert.deepEqual(submitted.selections[k],{id:'vendor-'+k,term:n});
    await page.reload();await page.getByText('正式开票已启用',{exact:true}).waitFor();
    assert.equal(await page.locator('.bw-picker-trigger').filter({hasText:'生产生活服务'}).count(),4);
    assert.ok(await save.isDisabled());
  }finally{await browser.close()}
});
test('系统设置不显示开票配置，单独查看不可保存或短信登录',{timeout:90000},async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    const page=await browser.newPage({viewport:{width:1440,height:900}});
    await page.goto(origin+'/?account&grant=settings');
    await page.getByText('隔离收银台',{exact:true}).waitFor();
    assert.equal(await page.locator('a[href="/invoice-account"]').count(),0);
    await page.goto(origin+'/invoice-account?grant=view');
    await page.getByText('隔离测试物业公司',{exact:true}).waitFor();
    for(const [width,height] of [[1440,900],[1024,560],[390,844]]){
      await page.setViewportSize({width,height});
      assert.ok(await page.getByLabel('百旺登录手机号',{exact:true}).isDisabled());
      assert.ok(await page.getByRole('checkbox',{name:'启用正式开票'}).isDisabled());
      assert.equal(await page.getByRole('button',{name:'保存配置'}).count(),0);
      assert.equal(await page.locator('.ia-auth button:enabled').count(),0);
    }
  }finally{await browser.close()}
});
test('员工与权限按收费办理分组，角色与模板分别保存并回读开票配置权限',{timeout:90000},async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    for(const template of [false,true]){
      const page=await browser.newPage({viewport:template?{width:390,height:844}:{width:1024,height:560}});
      page.setDefaultTimeout(8000);
      const endpoint=template?'/roles/templates':'/roles';
      const name=template?'隔离开票查看模板':'隔离开票办理岗位';
      let saved;
      await page.route('**/api/v1/roles**',route=>{
        const req=route.request(),target=new URL(req.url()).pathname.endsWith(endpoint);
        if(target&&req.method()==='POST'){
          saved={...req.postDataJSON(),id:91,enabled:true,userCount:0};
          return route.fulfill({json:saved});
        }
        return route.fulfill({json:target&&saved?[saved]:[]});
      });
      const open=async()=>{
        await page.goto(origin+'/staff');
        if(template)await page.getByText(/^权限模板 \d+$/).click();
      };
      await open();
      await page.getByRole('button',{name:template?'新建模板':'新建角色'}).click();
      await page.getByPlaceholder('例如：维修工').fill(name);
      const row=page.locator('.pm-mx tr').filter({hasText:'开票账号配置'});
      assert.equal(await row.locator('xpath=preceding-sibling::tr[@class="g"][1]').innerText(),'收费办理');
      const boxes=row.getByRole('checkbox');
      assert.equal(await boxes.count(),2);
      await boxes.nth(template?0:1).check();
      assert.ok(await boxes.first().isChecked());
      await page.getByRole('button',{name:'保存',exact:true}).click();
      await page.getByText(name,{exact:true}).first().waitFor();
      assert.deepEqual(saved.permissions,[{pageKey:'invoice-account',canView:true,canEdit:!template,canDelete:false}]);
      await open();
      await page.getByText(name,{exact:true}).first().click();
      await boxes.first().waitFor();
      assert.ok(await boxes.first().isChecked());
      assert.equal(await boxes.nth(1).isChecked(),!template);
      await page.close();
    }
  }finally{await browser.close()}
});

test('百旺连接待核实时重新检测，不发短信且保留编辑中的手机号',async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    const page=await browser.newPage({viewport:{width:390,height:650}});
    page.setDefaultTimeout(10000);
    let unknown=true,sms=0;
    await page.route('**/fees/baiwang/account',route=>route.fulfill({json:{
      tenantName:'隔离测试物业公司',revision:'demo',stored:true,connected:!unknown,connectionUnknown:unknown,
      account:{loginPhone:'13000000000',sellerTaxId:'913100000000000001',catalog:{},issuingEnabled:false}
    }}));
    await page.route('**/fees/baiwang/connection/sms',route=>{sms++;return route.abort()});
    await page.goto(origin+'/invoice-account');
    await page.getByText(/暂时无法核实百旺连接/).waitFor();
    const phone=page.getByLabel('百旺登录手机号');
    await phone.fill('13000000002');
    unknown=false;
    await page.getByRole('button',{name:'重新检测'}).click();
    await page.getByText('PMS 后台已连接百旺').waitFor();
    assert.equal(await phone.inputValue(),'13000000002');
    assert.equal(sms,0);
  }finally{await browser.close()}
});
