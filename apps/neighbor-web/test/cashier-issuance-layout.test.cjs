const {test}=require('node:test');
const assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
test('收银台发卡：设备与助手状态、断开恢复、金额切换及小屏布局',{timeout:90000},async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try{
 for(const [width,height] of [[1440,900],[1024,600],[390,650],[320,500]]){
  const page=await browser.newPage({viewport:{width,height}});
  page.setDefaultTimeout(5500);
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  let mode='ready';
  await page.route('**/*',r=>new URL(r.request().url()).hostname==='127.0.0.1'?r.continue():r.abort());
  await page.route('**/access-card-issuance/readiness',r=>mode==='error'?r.fulfill({status:503,json:{message:'暂时无法连接'}}):r.fulfill({json:{agents:[{id:'s1',name:'测试电脑发卡器',kind:'issuer',status:'online',capabilities:{cardWrite:mode==='ready',pcscReader:mode!=='missing'}},{id:'s2',kind:'issuer',name:'物业办公室一号窗口发卡电脑'.repeat(6),status:mode==='ready'||mode==='mixed'?'online':'offline',capabilities:{cardWrite:true}}]}}));
  await page.goto('http://127.0.0.1:18758/');
  await page.locator('.projTab').filter({hasText:'门禁卡'}).click();
  const reader=page.getByLabel('发卡电脑',{exact:true});
  await reader.selectOption({label:'测试电脑发卡器'});
  const button=name=>page.getByRole('button',{name,exact:true});
  await button('零元发卡').click();
  const panel=page.getByRole('region',{name:'门禁卡办理'});
  await panel.waitFor();assert.match(await panel.innerText(),/已就绪/);
  const note=panel.getByLabel(/发卡备注/);await note.fill('住户补办');
  await button('增加发卡张数').click();assert.match(await panel.innerText(),/2 张/);
  for(const field of [note,reader,button('刷新')]){
   const box=await field.boundingBox(); assert.ok(box.height>=42&&box.x>=0&&box.x+box.width<=width+1,JSON.stringify({width,box}));
  }
  assert.ok(await panel.evaluate(e=>e.scrollWidth<=e.clientWidth+1 && Array.from(e.querySelectorAll('button,label')).every(b=>b.scrollWidth<=b.clientWidth+1)), '控件横向溢出 '+width);
  if(process.env.PMS_VIEW_DIR)await panel.screenshot({animations:'disabled',path:process.env.PMS_VIEW_DIR+'/free-'+width+'.png'});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'收银台溢出 '+width);
  if(process.env.PMS_VIEW_DIR&&width<=390)await page.screenshot({fullPage:true,path:process.env.PMS_VIEW_DIR+'/page-'+width+'.png'});
  await button('标准收费').click();await panel.getByText(/75.20/).waitFor();assert.equal(await note.count(),0);
  if(process.env.PMS_VIEW_DIR)await panel.screenshot({animations:'disabled',path:process.env.PMS_VIEW_DIR+'/paid-'+width+'.png'});
  await button('零元发卡').click();assert.equal(await note.inputValue(),'住户补办');
  await reader.selectOption({value:'s2|'});await page.getByText('已就绪',{exact:true}).first().waitFor();
  mode='missing';await button('刷新').click();await panel.getByText(/助手在线.*未检测到/).waitFor();
  assert.equal(await reader.inputValue(),'');assert.ok(await page.getByRole('button',{name:/^确认发卡/}).isDisabled());
  mode='profile';await button('刷新').click();await panel.getByText(/写卡服务未就绪/).waitFor();
  assert.equal(await reader.isEnabled(),true,'没有就绪设备时仍能展开查看已绑定电脑');
  assert.deepEqual(await reader.locator('option:disabled').allTextContents(),['测试电脑发卡器 · 发卡模板未就绪','物业办公室一号窗口发卡电脑'.repeat(6)+' · 助手离线']);
  assert.match(await panel.innerText(),/测试电脑发卡器.*发卡模板未就绪/);
  assert.ok(await panel.evaluate(e=>e.scrollWidth<=e.clientWidth+1),'状态文字不得超宽');
  if(process.env.PMS_VIEW_DIR)await panel.screenshot({animations:'disabled',path:process.env.PMS_VIEW_DIR+'/unavailable-'+width+'.png'});
  mode='mixed';await button('刷新').click();await panel.getByText('1 台可用',{exact:true}).waitFor();
  assert.equal(await reader.inputValue(),'');
  await reader.evaluate(e=>{e.value='s1|';e.dispatchEvent(new Event('change',{bubbles:true}));});
  assert.equal(await reader.inputValue(),'');assert.ok(await page.getByRole('button',{name:/^确认发卡/}).isDisabled());
  await reader.selectOption({value:'s2|'});await panel.getByText('已就绪',{exact:true}).waitFor();
  mode='error';await button('刷新').click();await panel.getByText(/未能读取发卡电脑/).waitFor();
  mode='ready';await button('刷新').click();await reader.selectOption({label:'测试电脑发卡器'});assert.equal(await note.inputValue(),'住户补办');
  assert.deepEqual(errors,[]);await page.close();
 }
 }finally{await browser.close()}
});
