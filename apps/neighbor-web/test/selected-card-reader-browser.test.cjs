const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const http=require('node:http');
const {chromium}=require('playwright-core');

test('IC卡在收款页选择就绪电脑、重试原收款并回查发卡结果', {timeout:150000},async()=>{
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
    const browserErrors=[];
    page.on('pageerror',e=>browserErrors.push(e.stack));
    const user={id:1,tenantId:1,name:'隔离收银员'};
    const access={scopeAll:true,pages:{business:{view:true,edit:true}}};
    const token='isolated.'+Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+600})).toString('base64url')+'.local';

    const payments=[];
    let online=false, progressReads=0;
    await page.route('**/*',async route=>{
      const req=route.request(),url=new URL(req.url());
      if(url.origin!==origin)return route.abort();
      if(!url.pathname.startsWith('/api/'))return route.continue();
      const p=url.pathname.replace('/api/v1','');
      const send=json=>route.fulfill({json});
      if(p==='/auth/admin-login')return send({accessToken:token,user});
      if(p==='/auth/me')return send({user,access});
      if(p==='/business/household-parking')return send({deliyun:[],targets:[],localDatabases:[],propertySpaces:[],boundPlates:[],supersededPlates:[]});
      if(p==='/address-tree')return send([{id:1,name:'隔离小区',buildings:[{id:1,lane:'88',buildingNo:'6',houses:[{id:1,roomNo:'301'}]}]}]);
      if(p==='/business/rules')return send([{id:4,name:'IC卡',enabled:true,serviceType:'access_card',unitPriceCents:2000}]);
      if(p==='/fees/mis/parking/requests')return send([{id:'1',house_id:1,plate:'隔离',state:'ready',fee_code:'14',bills:[]}]);
      if(p==='/fees/mis/postings/readiness')return send({enabled:false,methods:['cash']});
      if(p==='/fees/mis/bills')return send({rows:[]});
      if(p==='/access-card-issuance/readiness')return send({agents:online?[
        {id:'issuer-a',name:'东台',kind:'issuer',status:'online',capabilities:{cardWrite:true}},
        {id:'issuer-b',name:'西台',kind:'issuer',status:'online',capabilities:{cardWrite:true}},
        {id:'issuer-c',name:'未插读卡器',kind:'issuer',status:'online',capabilities:{cardWrite:false}}]:[]});
      if(p.endsWith('/context'))return route.fulfill({status:404,json:{message:'无历史记录'}});
      if(p==='/business/estimate')return send({amountCents:2000});
      if(p==='/business/complete'){
        payments.push(req.postDataJSON()); if(payments.length===1)return route.abort();
        return send({id:5,txnNo:'TEST-CARD5',amountCents:2000,status:'paid',snapshot:{cardIssue:{batchId:6}}});
      }
      if(p==='/access-card-issuance/batches/6'){
        const completed=++progressReads>1;
        return send({status:completed?'completed':'waiting_for_card',items:[{id:7,sequence:1,cardCompletedAt:completed?'2026-12-03T10:00Z':null,legacySyncStatus:completed?'synced':'pending',controllerResults:completed?[{buildingNo:'6',status:'controller_uploaded'}]:[]}]});
      }
      return send([]);
    });
    await page.goto(origin+'/login?login=password&next='+encodeURIComponent('/cashier?parkingRequest=1'));
    await page.getByPlaceholder('手机号 / 登录账号').fill('test');
    await page.getByPlaceholder('密码',{exact:true}).fill('test');
    await page.getByPlaceholder('密码',{exact:true}).press('Enter');
    const tab=page.getByRole('button',{name:/门禁卡.*办卡/});
    await tab.click({timeout:12000}).catch(async error=>{throw new Error(error.message+' '+browserErrors.join(' ')+' '+page.url()+' '+(await page.locator('body').innerText()).slice(0,1500));});
    const station=page.getByLabel('发卡电脑',{exact:true}),pay=page.getByRole('button',{name:/确认实收/});
    await page.getByText(/暂无就绪的发卡电脑/).waitFor();
    assert.equal(await pay.isDisabled(),true);
    online=true;
    await page.getByRole('button',{name:'刷新',exact:true}).click();
    await station.selectOption({label:'西台'});
    assert.deepEqual(await station.locator('option').allTextContents(),['请选择已绑定发卡器的电脑','东台','西台','未插读卡器 · 未检测到读卡器']);
    await page.setViewportSize({width:360,height:540});
    await page.getByPlaceholder('0.00').fill('20');
    await pay.click();
    await pay.waitFor({state:'visible'});await pay.click();
    await page.getByText('发卡电脑 · 西台').waitFor();
    await page.getByText(/等待放卡，请将初始化后/).waitFor();
    await page.getByText('发卡办理完成').waitFor();
    await page.getByText(/下发成功/).waitFor();
    assert.equal(payments.length,2);
    assert.equal(payments[0].workstationId,'issuer-b');
    assert.deepEqual(payments[1],payments[0]);
    await page.getByRole('button',{name:'查看本笔办理记录'}).click();
    await page.waitForURL('**/records?q=TEST-CARD5');
  } finally {await browser.close();await new Promise(ok=>server.close(ok));}
});
