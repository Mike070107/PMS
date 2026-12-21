const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const http=require('node:http');
const {chromium}=require('playwright-core');

test('正式收费入口：记录回执、待办和定价分页，大小屏只读验收', {timeout:150000},async()=>{
  const dist=path.resolve(__dirname,'../dist');
  const entry=await fs.readFile(path.join(dist,'index.html'),'utf8');
  const base=entry.match(/src="([^"]*?)\/assets\//)?.[1]??'';
  const types={'.js':'application/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml'};
  const server=http.createServer(async(req,res)=>{
    const pathname=new URL(req.url,'http://localhost').pathname.slice(base.length);
    const file=path.join(dist,pathname.startsWith('/assets/')?pathname.slice(1):'index.html');
    try {const data=await fs.readFile(file);res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream'});res.end(data)}
    catch{res.writeHead(404);res.end()}
  });
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  const origin='http://127.0.0.1:'+server.address().port;
  const browser=await chromium.launch({channel:'chrome'});
  try {
    const page=await browser.newPage({viewport:{width:1440,height:900}});
    const user={id:1,tenantId:1,name:'模拟收银员'};
    const access={scopeAll:true,pages:Object.fromEntries(['business','fees','records','standards','pending'].map(k=>[k,{view:true,edit:true}]))};
    const token='isolated.'+Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+600})).toString('base64url')+'.local';
    const errors=[],writes=[];
    const baseTime='2026-12-21T01:03:',at=n=>baseTime+String(n).padStart(2,'0')+'Z';
    const baseTxn={id:42,txnNo:'TEST-20261221-0042',address:'示例小区 12 号 301 室',cashier:'模拟收银员',paymentMethod:'cash',createdAt:at(1),amountCents:120000,status:'paid',serviceType:'mis_berth',externalSyncStatus:'synced'};
    let reads=0;
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(8000);
    await page.route('**/*',async route=>{
      const req=route.request(),url=new URL(req.url());
      if(url.origin!==origin)return route.abort();
      if(!url.pathname.startsWith('/api/'))return route.continue();
      const p=url.pathname.replace('/api/v1',''),send=json=>route.fulfill({json});
      if(p==='/auth/admin-login')return send({accessToken:token,user});
      if(p==='/auth/me')return send({user,access});
      if(req.method()!=='GET'){writes.push(p);return route.abort()}
      if(p==='/business/rules')return send(Array.from({length:24},(_,i)=>({id:i+1,communityId:1,enabled:i%4!==2,serviceType:i<12?'parking_monthly':'access_card',billingUnit:i<12?'month':'card',name:i<12?'车辆规则 '+i:'门禁卡 '+(i-11),unitPriceCents:i<12?15000:3000,config:i>=12?{}:{priceMode:'monthly',monthlyPriceCents:15000,discountMonths:1,discountCycleMonths:12,isDefault:i===0,vehicleClass:['业主车','亲情车','租户车','临时车辆'][i%4]}})));
      if(p==='/business/communities')return send([{id:1,name:'示例小区'},{id:2,name:'无规则小区'}]);
      if(p==='/business/plate-tags/list')return send({counts:{业主车:52},rows:Array.from({length:url.searchParams.get('q')?1:12},(_,i)=>({id:i+1,plate:'沪A'+(10000+i),vehicleClass:'业主车',updatedAt:at(1)}))});
      if(p==='/business/execution/mode')return send({mode:'on'});
      if(p==='/business/execution/pending')return send(['failed','running','review'].map((state,i)=>({...baseTxn,txnNo:'TEST-'+(211+i),id:i+10,externalSyncStatus:state,endDate:'2027-12-31',snapshot:{vehicle:{plate:'沪A1234'+i},execution:{lastError:i===0?'停车系统未返回有效期，请核对原车牌。':undefined}}})));
      if(p.endsWith('/readiness'))return send({agents:[]});
      if(p==='/business/transaction-ledger'){
        reads++;
        const mis={project:'泊位费',attempts:1,bills:Array.from({length:12},(_,i)=>({period:'2026'+String(i+1).padStart(2,'0'),amountCents:10000})),writeStartedAt:at(2),writeFinishedAt:at(8),writeStatus:'synced',receiptNo:'PMS-TEST-0042'};
        const tasks=[{taskId:8,kind:'download_vehicle',database:'parking2',status:'failed',requestedAt:at(10),completedAt:at(17)},{taskId:9,kind:'renew_vehicle',database:'parking2',status:'completed',requestedAt:at(11),completedAt:at(15)},{taskId:10,kind:'download_vehicle',database:'parking2',status:reads===1?'pending':'completed',requestedAt:at(18),...(reads===1?{}:{completedAt:at(26),deviceVerification:'confirmed'})}];
        const rows=[{...baseTxn,invoiceState:'issued',invoiceNumber:'10000000000000000001',invoiceSubmitAt:at(6),invoiceResultAt:at(9),invoiceOutcome:'accepted',invoiceVerifiedAt:at(14),detail:{mis,tasks}},
          {...baseTxn,id:43,txnNo:'TEST-CARD',serviceType:'access_card',amountCents:0,detail:{cardIssue:{phase:'phase2',batchId:123,events:[{step:'card_write',status:'succeeded',at:at(4),station:'测试电脑发卡器'},{step:'access_grant',status:'waiting',at:at(10),buildings:[{name:'12',status:'controller_uploaded'},{name:'13',status:'controller_failed',databaseWritten:true}]},{step:'legacy_sync',status:'succeeded',at:at(6)},{step:'access_db',status:'succeeded',at:at(8)}]}}},
          {...baseTxn,id:44,txnNo:'TEST-OLD',externalSyncStatus:'mis_unknown',detail:{mis:{project:'车辆管理费',bills:[],attempts:1}}}];
        return send({rows,total:3,page:1,pageSize:10,summary:{paidCents:240000,netCents:240000,refundedCents:0,freeCount:1}});
      }
      return send([]);
    });
    await page.goto(origin+base+'/login?login=password&next=/records');
    await page.getByPlaceholder('手机号 / 登录账号').fill('test');
    await page.getByPlaceholder('密码',{exact:true}).fill('test');
    await page.getByPlaceholder('密码',{exact:true}).press('Enter');
    const shot=async name=>{
      await page.evaluate(()=>document.fonts.ready);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1&&[...document.querySelectorAll('.fee-desk,.desk-progress,.desk-ledger>.t-scroll,.rule-desk .t-scroll')].every(e=>e.scrollWidth<=e.clientWidth+2)),name+' overflow');
      if(process.env.PMS_VIEW_DIR)await page.screenshot({path:path.join(process.env.PMS_VIEW_DIR,name+'.png'),animations:'disabled'});
    };
    const first=page.locator('.rec-row').first();
    await first.getByRole('button',{name:'详情'}).click();
    const timeline=page.locator('.desk-history').first();
    assert.match(await timeline.locator('li').first().innerText(),/待执行/);
    assert.match(await first.innerText(),/现场任务待核对/);
    await page.getByRole('button',{name:'刷新进度'}).click();
    await timeline.getByText(/设备已确认/).waitFor();
    assert.doesNotMatch(await first.innerText(),/现场任务待核对/);
    assert.match(await first.innerText(),/有历史失败/);
    assert.equal(await timeline.locator('.desk-state.bad').count(),1);
    assert.equal(await timeline.locator('li').first().locator('time').innerText(),'2026-12-21 09:03:26');
    const times=await timeline.locator('time').allTextContents();assert.deepEqual(times,[...times].sort().reverse());
    await first.getByRole('button',{name:'收起'}).click();
    await page.locator('.rec-row').last().getByRole('button',{name:'详情'}).click();
    await page.getByText('暂无 MIS 执行时间。').waitFor();
    assert.equal(await page.locator('.desk-history .good').count(),0);
    await page.locator('.rec-row').last().getByRole('button',{name:'收起'}).click();
    for(const [w,h] of [[1600,1000],[1280,600],[390,800],[320,500]]){
      await page.setViewportSize({width:w,height:h});
      for(const [i,name] of ['ledger','card'].entries()){
        const row=page.locator('.rec-row').nth(i);
        await row.getByRole('button',{name:'详情'}).click();
        if(i===1)await timeline.getByText('部分失败').waitFor();
        await page.locator('.desk-progress').evaluate(e=>e.scrollIntoView({block:'center'}));
        await shot(name+w);
        await timeline.locator('li').last().scrollIntoViewIfNeeded();
        await row.getByRole('button',{name:'收起'}).click();
      }
    }
    for(const route of ['standards','pending']){
      await page.goto(origin+base+'/'+route);
      if(route==='pending')await page.locator('.pendRow').first().waitFor();
      else await page.locator('.rule-groups').waitFor();
      for(const [w,h] of [[1600,1000],[1280,600],[390,800],[320,500]]){
        await page.setViewportSize({width:w,height:h});
        await page.locator('.fee-desk>.ph').evaluate(e=>e.scrollIntoView({block:'center'}));
        await shot(route+w);
        if(route==='pending'){
          await page.locator('.pending-shortcut').filter({hasText:'需人工处理'}).click();
          await page.locator('#pending-manual').waitFor();continue;
        }
        for(const [i,key] of ['groups','plates','cards'].entries()){
          await page.locator('.desk-rule-tabs button').nth(i).click();
          const rows=page.locator('.rule-'+key+' tbody tr');
          await rows.first().waitFor();assert.equal(await rows.count(),10);
          await page.getByText('下一页',{exact:true}).click();assert.equal(await rows.count(),2);
          await page.locator('.desk-pager select').selectOption('50');assert.equal(await rows.count(),12);
          await rows.last().scrollIntoViewIfNeeded();await shot(key+w);
          if(i===1){
            await page.getByLabel('查询车牌').fill('沪A10000');await page.getByText('查询',{exact:true}).click();
            await page.waitForFunction(()=>document.querySelectorAll('.rule-plates tbody tr').length===1);
            await page.getByText('清除',{exact:true}).click();
            await page.waitForFunction(()=>document.querySelectorAll('.rule-plates tbody tr').length===12);
          }
        }
        await page.locator('.desk-rule-tabs button').first().click();
      }
    }
    assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
  }finally{await browser.close();server.close()}
});
