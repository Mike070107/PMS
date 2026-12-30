const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const http=require('node:http');
const {chromium}=require('playwright-core');

test('办理记录按单查看原票；重试保留同一作业，成功回执在刷新后可恢复', {timeout:90000},async()=>{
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
    const user={id:1,tenantId:1,name:'隔离收银员'};
    const access={scopeAll:true,pages:{business:{view:true,edit:true},fees:{view:true,edit:true}}};
    const token='isolated.'+Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+600})).toString('base64url')+'.local';
    const attempts=[];const prints=[];const jobs=[];let writes=0,reads=0,offers=0;
    const original=await fs.readFile(path.resolve(__dirname,'../../api/test/fixtures/baiwang-synthetic.pdf'));
    await page.route('**/*',async route=>{
      const request=route.request(),url=new URL(request.url());
      if(url.href==='http://127.0.0.1:18759/reprint'){
        jobs.push(request.headers()['x-reprint-id']);
        assert.equal(request.headers()['x-invoice-number'],'10000000000000000001');
        assert.deepEqual(request.postDataBuffer(),original);
        if(jobs.length===1)return route.abort();
        return route.fulfill({json:{state:'spooled',device:'隔离打印机',job:31,driverTest:true}});
      }
      if(url.origin!==origin)return route.abort();
      if(!url.pathname.startsWith('/api/'))return route.continue();
      if(url.pathname.endsWith('/auth/admin-login'))return route.fulfill({json:{accessToken:token,user}});
      if(url.pathname.endsWith('/auth/me'))return route.fulfill({json:{user,access}});
      if(url.pathname.endsWith('/mis/parking/requests/31/retry')){
        attempts.push(request.postDataJSON());return route.fulfill({json:{state:'paid'}});
      }
      if(url.pathname.endsWith('/mis/parking/requests'))return route.fulfill({json:[
        ...(url.searchParams.get('pending')==='1'?Array.from({length:8},(_,i)=>({
          id:String(100+i),plate:'测试车'+i,garage_code:'001',space_no:'656',state:'payment_review',failureStage:'renewal',
          paidStatus:'paid',misStatus:'synced',posting_id:685+i,last_error:'现场到期日 2027-12-31，未重复续期或缩短有效期',
          first_month:'202703',last_month:'202712',fee_code:'04',amount_cents:150000,pricing:{kind:'ordinary'}
        })):[]),{
        requestId:'31',id:'31',plate:'隔离车牌',fee_code:'14',state:attempts.length?'synced':'payment_review',
        paidStatus:'paid',misStatus:'synced',posting_id:855,operation_id:100,downloadId:'101',renewedAt:'2026-12-01T00:00:00Z',
        failureStage:attempts.length?null:'download',retryToken:'rev1',pricing:{kind:'ordinary'},first_month:'202701',last_month:'202706',amount_cents:90000
      },{
        id:'68',plate:'重叠车牌',fee_code:'04',state:'payment_review',failureStage:'renewal',posting_id:715,
        overlapTxnId:713,paidStatus:'paid',misStatus:'synced',retryToken:'r',requestId:'68',
        first_month:'202703',last_month:'202712',amount_cents:150000,pricing:{kind:'ordinary'}
      },{
        id:'20',plate:'模拟车辆',fee_code:'04',state:'ready',parking_paid:true,pricing:{kind:'ordinary'},first_month:'202701',last_month:'202706',amount_cents:90000
      }]});
      if(url.pathname.endsWith('/postings/parking-bills/20')){
        assert.equal(request.method(),'GET');
        return route.fulfill({json:{original:558,bills:Array.from({length:6},(_,i)=>({period:'20270'+(i+1),amountCents:15000,
          paidAt:'20261227',refunded:false,differences:['缺少收款方式编号','缺少收款人编号','缺少凭证号']}))}});
      }
      if(url.pathname.includes('/mis/')&&request.method()==='POST')writes++;
      if(url.pathname.endsWith('/business/transaction-ledger')){
        const row={id:81,txnNo:'TEST-81',serviceType:'mis_property',status:'paid',amountCents:3000,createdAt:'2026-12-01',invoiceState:'issued',invoiceNumber:'10000000000000000001',externalSyncStatus:'synced',invoiceSubmitAt:'2026-12-01T00:01:00Z',invoiceResultAt:'2026-12-01T00:01:02Z',invoiceOutcome:'accepted',invoiceVerifiedAt:'2026-12-01T00:01:05Z',detail:{prints,mis:{bills:Array.from({length:12},(_,i)=>({period:'2026'+String(i+1).padStart(2,'0'),amountCents:250})),action:'post',writeStartedAt:'2026-12-01T00:00:01Z',writeFinishedAt:'2026-12-01T00:00:04Z',writeStatus:'synced',attempts:1}}};
        const card={...row,id:83,txnNo:'TEST-CARD',serviceType:'access_card',invoiceState:null,invoiceNumber:null,detail:{cardIssue:{batchId:9,quantity:1,phase:'phase2',targets:['18','19'],events:[{step:'access_grant',status:'waiting',at:'2026-12-01T00:04:00Z',buildings:[{name:'18',status:'controller_uploaded'},{name:'19',status:'controller_failed',databaseWritten:true}]},{step:'access_db',status:'succeeded',at:'2026-12-01T00:03:00Z'},{step:'legacy_sync',status:'succeeded',at:'2026-12-01T00:02:00Z'},{step:'card_write',status:'succeeded',station:'一号收银电脑',at:'2026-12-01T00:01:00Z'}]}}};
        const berth={...row,id:84,txnNo:'TEST-BERTH',invoiceSubmitAt:null,invoiceOutcome:null,invoiceResultAt:null,invoiceVerifiedAt:null,invoicePreviewAt:'2026-12-01T00:01:00Z',serviceType:'mis_berth',invoiceNumber:null,invoiceState:null,detail:{mis:{...row.detail.mis,project:'泊位费'}}};
        const rows=url.searchParams.get('invoice')==='issued'?[row]:[row,{...row,id:82,txnNo:'TEST-82',invoiceState:null,invoiceNumber:null},card,berth,{...card,id:85,txnNo:'OLD-IC',detail:{}}];
        return route.fulfill({json:{rows,total:rows.length,page:1,pageSize:10,summary:{paidCents:3000,refundedCents:0,netCents:3000,freeCount:0,syncedCount:0}}});
      }
      if(url.pathname.endsWith('/fees/baiwang/cashier/81/original.pdf')&&request.method()==='GET'){
        if(++reads===1)return route.fulfill({status:503,json:{message:'原票暂不可用'}});
        if(reads===2)return route.fulfill({contentType:'application/pdf',body:'%PDF-invalid'});
        return route.fulfill({contentType:'application/pdf',body:original});
      }
      if(url.pathname.endsWith('/cashier/81/pickup') && ++offers===1)return route.fulfill({status:503,json:{message:'隔离原票暂不可用'}});
      if(url.pathname.endsWith('/cashier/81/pickup'))return route.fulfill({json:{number:'10000000000000000001',buyer:'隔离物业客户',amountCents:3000,token:'isolated',expiresAt:Date.now()+3600000}});
      if(url.pathname.endsWith('/cashier/81/print-receipt')){
        const body=request.postDataJSON();
        if(body.state==='sent')prints.unshift({...body,receivedAt:'2026-12-01T00:02:10Z',requestedAt:'2026-12-01T00:02:09Z'});
        return route.fulfill({json:body});
      }
      if(url.pathname.endsWith('/fees/baiwang/invoices')){
        const company=url.searchParams.get('source')==='company';
        return route.fulfill({json:{rows:[{id:company?undefined:81,issuedAt:'2026-12-01 10:00:00',day:'2026-12-01',buyer:'隔离物业客户',number:'10000000000000000001',ready:true,amountCents:3000}],total:company?11:1}});
      }
      if(url.pathname.endsWith('/invoices/10000000000000000001/original.pdf'))return route.fulfill({contentType:'application/pdf',body:original});
      if(url.pathname.includes('/fees/baiwang'))writes++;
      return route.fulfill({json:[]});
    });
    await page.goto(origin+base+'/login?login=password&next=/records');
    await page.getByPlaceholder('手机号 / 登录账号').fill('test');
    await page.getByPlaceholder('密码',{exact:true}).fill('test');
    await page.getByPlaceholder('密码',{exact:true}).press('Enter');
    await page.getByRole('heading',{name:'办理记录',exact:true}).waitFor();
    await page.goto(origin+base+'/pending');
    const pending=page.getByRole('table',{name:'停车续费待处理'});
    await pending.waitFor({timeout:10000});
    assert.equal(await pending.locator('tbody tr:not(.parking-detail)').count(),10);
    await pending.getByText('测试车0',{exact:true}).click();
    await pending.getByText(/缺少本单完整回执/).waitFor({timeout:3000});
    assert.equal(await pending.getByText('设备尚未下发').count(),0);
    const pagination=page.locator('.parking-pages');
    await pagination.getByText('下一页').click();
    assert.equal(await pending.locator('tbody tr:not(.parking-detail)').count(),1);
    await pagination.locator('select').selectOption('50');
    assert.equal(await pending.locator('tbody tr:not(.parking-detail)').count(),11);
    await page.goto(origin+base+'/records');
    await page.getByRole('heading',{name:'办理记录',exact:true}).waitFor();
    const requests=page.locator('.desk-requests');
    await requests.locator('summary').first().click();
    const table=requests.getByRole('table',{name:'停车续费办理记录'});
    assert.equal(await table.locator('tbody tr').count(),3);
    await table.getByText(/#715 与 #713/).waitFor();
    await table.getByText('重叠车牌',{exact:true}).click();
    await table.getByText(/请在办理记录核对两笔支付流水/).waitFor();
    assert.equal(await table.getByRole('button',{name:'仅重试停车续期'}).count(),0);
    for(const [width,height] of [[390,700],[1024,530],[1440,900]]){
      await page.setViewportSize({width,height});
      assert.ok(await table.evaluate(el=>el.parentElement.clientWidth<=window.innerWidth && el.querySelector('.parking-detail td>div').offsetWidth<=el.parentElement.clientWidth+2));
    }
    await requests.getByText('模拟车辆',{exact:true}).click();
    await requests.getByRole('button',{name:'核对一通 MIS（只读）'}).click();
    await requests.getByText(/已缴 6 . 6 笔/).waitFor({timeout:5000});
    assert.equal(await requests.getByText(/缺少收款方式编号、缺少收款人编号、缺少凭证号/).count(),6);
    assert.equal(await requests.getByRole('link').count(),0);
    await requests.getByText('隔离车牌',{exact:true}).first().click();
    assert.equal(await requests.getByRole('button',{name:'仅重试停车续期'}).count(),0);
    await requests.getByRole('button',{name:'仅重试设备下发'}).click();
    await requests.getByText('设备下发已完成').waitFor();
    assert.deepEqual(attempts,[{stage:'download',token:'rev1'}]);
    assert.equal(writes,0);
    await requests.locator('summary').first().click();
    await page.getByText('暂无关联发票',{exact:true}).first().waitFor();
    const berthRow=page.getByRole('row').filter({hasText:'TEST-BERTH'});
    await berthRow.getByRole('button',{name:'继续开票'}).click();
    await page.getByRole('button',{name:'是，开发票'}).waitFor();
    await page.getByRole('button',{name:'否',exact:true}).click();
    assert.equal(writes,0);
    await berthRow.getByRole('button',{name:'详情'}).click();
    await page.getByText('泊位费 MIS 销账开始写入',{exact:false}).waitFor();
    await page.getByRole('row').filter({hasText:'TEST-CARD'}).getByRole('button',{name:'详情'}).click();
    const timeline=page.getByTestId('record-card-timeline');
    for(const label of ['一号收银电脑','捷顺门禁系统写入','二期门禁系统写入','楼栋 18 · 权限下发成功','楼栋 19 · 权限下发失败'])assert.ok((await timeline.innerText()).includes(label),label);
    await page.getByRole('row').filter({hasText:'OLD-IC'}).getByRole('button',{name:'详情'}).click();
    await page.getByText(/本笔收费未记录关联发卡批次/).waitFor();
    await page.getByLabel('仅看已开票').check();
    const open=page.getByRole('button',{name:'查看发票',exact:true});
    const row=page.getByRole('row').filter({hasText:'TEST-81'});
    await row.getByRole('button',{name:'详情',exact:true}).click();
    const progress=page.getByRole('region',{name:'收款与开票进度'});
    await progress.getByText(/本次合并收款 12 笔/).waitFor();
    assert.match(await progress.innerText(),/MIS 销账开始写入/);
    assert.match(await progress.innerText(),/发起百旺开票调用/);
    const showCode=progress.getByRole('button',{name:'展示下载二维码'});
    await showCode.click();
    const code=page.getByRole('dialog',{name:'发票下载二维码'});
    await code.getByRole('alert').waitFor();
    await code.getByRole('button',{name:'重新展码'}).click();
    await code.getByText('隔离物业客户').waitFor();
    assert.ok(await code.locator('canvas').isVisible());
    assert.equal(jobs.length,0);
    await page.keyboard.press('Escape');
    assert.ok(await showCode.evaluate(el=>el===document.activeElement));
    await progress.getByRole('button',{name:'查看原票及补打'}).click();
    await page.getByRole('button',{name:'重新读取原票'}).click();
    const dialog=page.getByRole('dialog',{name:'发票打印预览'});
    async function checkSheet(){
      const sheet=dialog.locator('canvas[aria-label="A4 打印预览"]');
      await sheet.waitFor({timeout:6000});
      const box=await sheet.boundingBox();
      for(const action of await dialog.locator('footer button').all()){
        const button=await action.boundingBox();
        assert.ok(button.y+button.height<=page.viewportSize().height && button.x>=0 && button.x+button.width<=page.viewportSize().width);
      }
      assert.ok(box.y>=0&&box.y+box.height<=page.viewportSize().height);
      if(process.env.INVOICE_SCREEN)await page.screenshot({path:process.env.INVOICE_SCREEN+page.viewportSize().width+'-'+jobs.length+'.png'});
      assert.ok(Math.abs(box.width/box.height-210/297)<.005);
      assert.ok(await sheet.evaluate(c=>{
        const w=c.width,h=c.height,d=c.getContext('2d').getImageData(0,0,w,h).data;
        let ink=0,left=210,top=297,right=0,bottom=0;
        for(let i=0;i<d.length;i+=4){
          if(d[i+3]!==255)return false;
          if(d[i]===255)continue;
          const x=(i/4%w)*210/w,y=Math.floor(i/4/w)*297/h;
          if(x<6.8||x>203.2||y<4.8||y>144.7||d[i]!==d[i+2])return false;
          left=Math.min(left,x);top=Math.min(top,y);right=Math.max(right,x);bottom=Math.max(bottom,y);
          ink++;
        }
        // Synthetic fixture through printer.py a4_sheet at 240 dpi, in mm.
        return ink>500&&Math.abs(left-18)<1&&Math.abs(top-27)<1&&Math.abs(right-146.8)<1&&Math.abs(bottom-71.6)<1;
      }));
    }
    const reload=dialog.getByRole('button',{name:'重新加载预览'});
    await reload.waitFor({timeout:8000});
    assert.ok(await dialog.getByRole('button',{name:'确认补打一份'}).isDisabled());
    await reload.click();
    await checkSheet();
    assert.equal(jobs.length,0);
    const download=page.waitForEvent('download');
    await dialog.getByRole('link',{name:'下载原票 PDF'}).click();
    const file=await download;assert.equal(file.suggestedFilename(),'10000000000000000001.pdf');
    assert.deepEqual(await fs.readFile(await file.path()),original);
    assert.equal(await dialog.locator('input[type=file]').count(),0);
    const confirm=dialog.getByRole('button',{name:'确认补打一份'});
    await page.setViewportSize({width:360,height:540});
    assert.ok((await dialog.boundingBox()).width<=360);
    await dialog.getByRole('button',{name:'展示下载二维码'}).click();
    await code.getByText('¥ 30.00').waitFor();
    await code.getByRole('button',{name:'保存二维码'}).scrollIntoViewIfNeeded();
    assert.ok((await code.boundingBox()).width<=360);
    await page.keyboard.press('Escape');
    assert.ok(await dialog.isVisible());
    await confirm.click();
    await page.getByText(/本机打印服务未返回回执/).waitFor();
    await dialog.getByRole('button',{name:'浏览器打印'}).click();
    await dialog.getByText(/请在浏览器中确认打印/).waitFor();
    assert.equal(jobs.length,1);
    await confirm.click();
    await page.getByText(/Windows 作业号 31/).waitFor();
    assert.equal(jobs.length,2);assert.equal(jobs[0],jobs[1]);
    await page.reload();
    await open.click();await page.getByText(/Windows 作业号 31/).waitFor();
    await page.getByRole('button',{name:'准备再补打一份'}).click();
    await confirm.click();await page.getByText(/Windows 作业号 31/).waitFor();
    assert.notEqual(jobs[1],jobs[2]);assert.equal(writes,0);
    await page.keyboard.press('Escape');
    await page.reload();
    await row.getByRole('button',{name:'详情',exact:true}).click();
    await progress.getByText('发票打印已发送',{exact:true}).first().waitFor();
    assert.equal(await progress.locator('.receipt-steps li.done').count(),5);
    assert.equal(await progress.getByText('PMS 收款已完成',{exact:true}).count(),1);
    assert.match(await progress.innerText(),/08:02:10/);
    await page.goto(origin+base+'/invoices');
    await page.getByRole('heading',{name:'发票查询'}).waitFor();
    await page.getByRole('button',{name:'下一页'}).click();
    await page.getByText(/2 \/ 2/).first().waitFor();
    await page.getByLabel('每页条数').selectOption('50');
    await page.getByRole('button',{name:'打印预览',exact:true}).click();
    await page.getByRole('link',{name:'下载原票 PDF'}).waitFor();
    await checkSheet();
    await dialog.getByRole('button',{name:'放大预览'}).click();
    await dialog.getByRole('button',{name:'整页预览'}).click();
    assert.equal(jobs.length,3);
    await page.keyboard.press('Escape');
    await page.getByRole('button',{name:'PMS 开票订单'}).click();
    await page.getByText('隔离物业客户').waitFor();
    await page.getByRole('button',{name:'打印预览',exact:true}).click();
    await checkSheet();
    assert.equal(jobs.length,3);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    assert.equal(writes,0);
  } finally {await browser.close();await new Promise(ok=>server.close(ok))}
});
