const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const http=require('node:http');
const {chromium}=require('playwright-core');

test('历史原票在收费办理内预览；重试保留同一作业，成功回执在刷新后可恢复', {timeout:90000},async()=>{
  const dist=path.resolve(__dirname,'../dist');
  const types={'.js':'application/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml'};
  const server=http.createServer(async(req,res)=>{
    const pathname=new URL(req.url,'http://localhost').pathname;
    const file=path.join(dist,pathname.startsWith('/assets/')?pathname.slice(1):'index.html');
    try {const data=await fs.readFile(file);res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream'});res.end(data)}
    catch{res.writeHead(404);res.end()}
  });
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  const origin='http://127.0.0.1:'+server.address().port;
  const browser=await chromium.launch({channel:'chrome'});
  try {
    const page=await browser.newPage({viewport:{width:1440,height:900}});
    const user={id:1,tenantId:1,name:'隔离收银员'};
    const access={scopeAll:true,pages:{business:{view:true,edit:true}}};
    const token='isolated.'+Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+600})).toString('base64url')+'.local';
    const jobs=[];let writes=0;
    await page.route('**/*',async route=>{
      const request=route.request(),url=new URL(request.url());
      if(url.href==='http://127.0.0.1:18759/reprint'){
        jobs.push(request.headers()['x-reprint-id']);
        assert.equal(request.headers()['x-invoice-number'],'10000000000000000001');
        assert.equal(request.postDataBuffer().subarray(0,5).toString(),'%PDF-');
        if(jobs.length===1)return route.abort();
        return route.fulfill({json:{state:'spooled',device:'隔离打印机',job:31,driverTest:true}});
      }
      if(url.origin!==origin)return route.abort();
      if(!url.pathname.startsWith('/api/'))return route.continue();
      if(url.pathname.endsWith('/auth/admin-login'))return route.fulfill({json:{accessToken:token,user}});
      if(url.pathname.endsWith('/auth/me'))return route.fulfill({json:{user,access}});
      if(url.pathname.includes('/fees/baiwang'))writes++;
      return route.fulfill({json:[]});
    });
    await page.goto(origin+'/login?login=password&next=/historical-invoice');
    await page.getByPlaceholder('手机号 / 登录账号').fill('test');
    await page.getByPlaceholder('密码',{exact:true}).fill('test');
    await page.getByPlaceholder('密码',{exact:true}).press('Enter');
    await page.getByRole('heading',{name:'历史原票补打'}).waitFor();
    await page.getByRole('group',{name:'收费办理'}).getByRole('link',{name:'历史原票补打'}).click();
    const file=page.getByLabel('本机 PDF 文件');
    await file.setInputFiles({name:'wrong.pdf',mimeType:'application/pdf',buffer:Buffer.from('invalid')});
    await page.getByRole('alert').waitFor();
    const invoice=path.resolve(__dirname,'../../api/test/fixtures/baiwang-synthetic.pdf');
    await file.setInputFiles(invoice);
    const confirm=page.getByRole('button',{name:'确认补打一份'});
    await page.getByText('10000000000000000001',{exact:true}).waitFor();
    const image=page.getByRole('img',{name:'原票在 A4 纸上的打印位置'});
    const paper=await page.locator('.hp-paper').boundingBox(),picture=await image.boundingBox();
    assert.ok(picture.y+picture.height<paper.y+paper.height/2+1);
    await page.setViewportSize({width:360,height:540});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await confirm.click();
    await page.getByText(/本机打印服务未返回回执/).waitFor();
    await confirm.click();
    await page.getByText(/Windows 作业号 31/).waitFor();
    assert.equal(jobs.length,2);assert.equal(jobs[0],jobs[1]);
    await page.reload();
    await file.setInputFiles(invoice);await page.getByText(/Windows 作业号 31/).waitFor();
    await page.getByRole('button',{name:'准备再补打一份'}).click();
    await confirm.click();await page.getByText(/Windows 作业号 31/).waitFor();
    assert.notEqual(jobs[1],jobs[2]);assert.equal(writes,0);
  } finally {await browser.close();await new Promise(ok=>server.close(ok))}
});
