import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Module, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { PGlite } from '@electric-sql/pglite';
import { DataSource } from 'typeorm';
import { FeesService } from './fees.service';
import { BaiwangClient } from './baiwang-client';
import { readPickup, issuePickup } from './invoice-pickup';
import { InvoicePickupController } from './invoice-pickup.controller';
import { BaiwangAccountController } from './baiwang-account.controller';
import { BaiwangAccounts, environmentAccount } from './baiwang-accounts';
import { BaiwangInvoiceController } from './baiwang-invoice.controller';
import { BaiwangInvoiceService } from './baiwang-invoice.service';
import { InvoicePrintReceipts1798100000000 } from '../../migrations/1798100000000-InvoicePrintReceipts';
import { CashierInvoiceHistory1797500000001 } from '../../migrations/1797500000001-CashierInvoiceHistory';
import { InvoiceSubmitReason1798300000000 } from '../../migrations/1798300000000-InvoiceSubmitReason';
import { BaiwangInvoiceOrders1797500000000 } from '../../migrations/1797500000000-BaiwangInvoiceOrders';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionsGuard } from '../access/permissions.guard';
import { AccessService } from '../access/access.service';

test('PMS HTTP 短信登录、收费预览、并发确认、断线回查、原票读取失败与权限', async () => {
  const db = new PGlite();
  const query = async (sql: string,p?: any[]) => (await db.query(sql,p)).rows;
  await new BaiwangInvoiceOrders1797500000000().up({query} as any);
  await new InvoicePrintReceipts1798100000000().up({query} as any);
  await new CashierInvoiceHistory1797500000001().up({query} as any);
  await new InvoiceSubmitReason1798300000000().up({query} as any);
  const bill = {id:1,houseId:10,communityId:10,feeCode:'repair',amountCents:3000,quantity:'1',unitPriceCents:3000,
    status:'paid',paidAt:new Date(),originalReceiptNo:null,reversalReceiptNo:null,invoiceNo:null,unit:'次'};
  const repo = {find:async ({where}: any) => where.tenantId === 1 && ['TEST','SECOND','REJECT','CHALLENGE'].includes(where.receiptNo) ? [bill] : []};
  const fees = Object.assign(Object.create(FeesService.prototype),{billRepo:repo});
  const source = {query,manager:{query,findOne:async (_:unknown,{where}:any)=>where.id===81&&where.tenantId===1?{id:81,tenantId:1,communityId:10,serviceType:'mis_property'}:null},transaction:(fn: Function) => db.transaction(tx => fn({
    query:async (sql: string,p?: any[]) => (await tx.query(sql,p)).rows,getRepository:()=>repo}))};
  @Module({controllers:[BaiwangAccountController,BaiwangInvoiceController,InvoicePickupController],providers:[BaiwangInvoiceService,BaiwangClient,JwtAuthGuard,PermissionsGuard,
    {provide:BaiwangAccounts,useValue:{
      read:async (id:number)=>({account:environmentAccount(id),revision:'1'}),tenantName:async()=>'隔离测试',
    }},
    {provide:FeesService,useValue:fees},{provide:DataSource,useValue:source},
    {provide:AccessService,useValue:{hasAnyPermission:AccessService.prototype.hasAnyPermission,hasPermission:AccessService.prototype.hasPermission}}]})
  class Suite {}
  const app = await NestFactory.create(Suite,{logger:false});
  for (const mod of (app as any).container.getModules().values()) for (const map of [mod.providers,mod.injectables])
    for (const {instance} of map.values()) if (instance instanceof JwtAuthGuard) instance.canActivate = ((ctx: any) => {
      const r = ctx.switchToHttp().getRequest(), edit = r.headers['x-edit'] !== 'no';
      r.user = {id:7,tenantId:Number(r.headers['x-tenant'] ?? 1)};
      r.access = {scopeAll:r.headers['x-area']==='all',communityIds:r.headers['x-area'] === 'other' ? [2] : [10],
        pages:{business:{view:r.headers['x-records']==='yes',edit:false},fees:{view:true,edit},settings:{view:r.headers['x-settings']==='yes',edit:r.headers['x-settings']==='yes'},
          'invoice-account':{view:r.headers['x-account']!=='none',edit:edit&&r.headers['x-account']!=='none'}}};
      return true;
    }) as any;
  app.useGlobalPipes(new ValidationPipe({whitelist:true,transform:true}));
  await app.listen(0,'127.0.0.1');
  const host = await app.getUrl(), old = process.env.BAIWANG_TENANTS, originalFetch = global.fetch;
  const catalog = {repair:{spmc:'维修费',spmcJc:'*测试分类*维修费',spbm:'1000000000000000000',rateBps:100}};
  const seller = {xsfDz:'隔离测试地址',xsfMc:'合成销方',xsfNsrsbh:'SANDBOX-SELLER',qyId:'TEST',sksbh:'TEST'};
  process.env.BAIWANG_TENANTS = JSON.stringify({1:{loginPhone:'13000000000',sellerTaxId:seller.xsfNsrsbh,catalog,issuingEnabled:true}});
  let writes = 0, orders = 0, amount = '30.00', completed = false, sms = 0;
  let pdfAvailable = false;
  const sample = readFileSync(join(__dirname,'../../../test/fixtures/baiwang-synthetic.pdf'));
  const number = '10000000000000000001', day = '2026-01-01', buyer = {kind:'person',name:'合成购方'};
  const ok = (body: object) => Response.json(body);
  global.fetch = async (url,options) => {
    const u = new URL(String(url));
    if (u.origin === host) return originalFetch(url,options);
    if (u.hostname === 'xz.bwfapiao.com') return pdfAvailable ? new Response(new Uint8Array(sample)) : new Response(null,{status:503});
    assert.equal(u.origin,'https://yun.baiwangjs.com');
    if (u.pathname.endsWith('/loginYp.html')) return new Response('sandbox',{headers:{'Set-Cookie':'JSESSIONID=test; Path=/; Secure'}});
    const cookie = new Headers(options?.headers).get('cookie')!;
    assert.match(cookie,/JSESSIONID=test/);
    if (u.pathname.endsWith('/sendSmsCode.do')) { sms++; return ok({code:1}); }
    if (u.pathname.endsWith('/login.do')) return ok({code:1,data:{USERID:'test'}});
    assert.match(cookie,/QX_USER=/);
    switch (u.pathname) {
      case '/ykp/elec/queryElecQyxx.do': return ok({code:0,data:{...seller,xsfDz:undefined,loginid:'test'}});
      case '/ykp/elec/queryElecXhdw.do': return ok({code:0,data:[{qyid:seller.qyId,loginid:'test',mrbs:null,xsfDz:seller.xsfDz,xsfDh:'02100000000',xsfYh:'测试行',xsfZh:'TEST-ACCOUNT'}]});
      case '/ykp/elec/getFpkjid.do': return ok({code:0,data:'id-'+(++orders)});
      case '/ykp/elec/applyElecInvoice.do':
        writes++;
        const doc=JSON.parse(String(options?.body));
        assert.equal(doc.xsfDz,seller.xsfDz);
        assert.equal(doc.xsfDh,'02100000000');
        assert.equal(doc.xsfZh,'TEST-ACCOUNT');
        if(doc.id==='id-4')return ok(doc.tsqrkj!=='1'?{code:-5}:doc.qrkj!=='1'?{code:-4,message:'请核对税率'}:{code:0});
        if(JSON.parse(String(options?.body)).id==='id-3')return ok({code:-1,reason:'商品编码无效',debug:'private'});
        if (JSON.parse(String(options?.body)).id === 'id-2') return ok({code:0});
        assert.equal(JSON.parse(String(options?.body)).id,'id-1');
        throw Error('模拟百旺已受理后连接中断');
      case '/ykp/elec/queryInvRes.do':
        assert.equal(u.searchParams.get('id'),'id-1');
        return completed ? ok({code:0,data:{qdfphm:number,kprq:day}}) : ok({code:1});
      case '/ykp/stats/invoiceComputeList.do': return ok({code:0,data:{data:[{...seller,gmfMc:buyer.name,qdfphm:number,kprq:day,jshj:amount,pdf:'https://xz.bwfapiao.com/test'}]}});
      default: throw Error('意外的百旺请求');
    }
  };
  const post = (action: string, data: any={}, headers={}) => fetch(host+'/fees/baiwang/'+action,{
    method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(data)});
  const base = 'receipts/TEST/';
  const oldSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'isolated-invoice-http-test-signing-secret';
  try {
    const accountUrl = host+'/fees/baiwang/account';
    for (const mode of ['none','view']) {
      const headers = {'x-settings':'yes','x-account':mode,'x-edit':'no'};
      assert.equal((await fetch(accountUrl,{headers})).status, mode==='none'?403:200);
      assert.equal((await fetch(accountUrl+'/products',{headers})).status,403);
      assert.equal((await fetch(accountUrl,{method:'PUT',headers})).status,403);
      assert.equal((await post('connection/sms',{},headers)).status,403);
      assert.equal((await post('connection/login',{code:'123456'},headers)).status,403);
    }
    assert.equal((await fetch(accountUrl)).status,200);
    const timed = issuePickup(1,81,number);
    assert.equal(readPickup(timed.token,timed.expiresAt),null);
    assert.equal((await post('connection/login',{code:'123456'})).status,400);
    assert.equal((await post('connection/sms',{}, {'x-edit':'no'})).status,403);
    assert.equal((await post('connection/sms')).status,201);
    assert.equal((await post('connection/sms')).status,400);
    assert.equal(sms,1);
    assert.equal((await post('connection/login',{code:'123456'})).status,201);
    assert.equal((await post(base+'preview',buyer,{'x-area':'other'})).status,403);
    assert.equal((await post(base+'preview',buyer,{'x-tenant':'2'})).status,404);
    const preview = await (await post(base+'preview',{...buyer,amountCents:1})).json() as any;
    assert.equal(preview.invoice.jshj,'30.00');
    assert.equal(preview.invoice.xsfDz,seller.xsfDz);
    assert.equal(preview.invoice.xsfZh,undefined);
    const body = {...buyer,hash:preview.hash};
    assert.equal((await post(base+'confirm',body,{'x-edit':'no'})).status,403);
    assert.equal((await post(base+'confirm',{...body,hash:'0'.repeat(64)})).status,409);
    const replies = await Promise.all([post(base+'confirm',body),post(base+'confirm',body)]);
    assert.deepEqual(replies.map(r=>r.status),[201,201]);
    assert.equal(orders,1); assert.equal(writes,1);
    const read = async () => (await (await post(base+'reconcile')).json()) as any;
    assert.equal((await read()).state,'review');
    await query("UPDATE baiwang_invoice_orders SET next_check_at=now()-interval '2 seconds' WHERE receipt_no='TEST'");
    await app.get(BaiwangInvoiceService).pendingChecks();
    assert.equal((await query("SELECT next_check_at>now() leased FROM baiwang_invoice_orders WHERE receipt_no='TEST'"))[0].leased,true);
    assert.equal(writes,1);
    completed = true; amount = '29.70';
    assert.equal((await post(base+'reconcile')).status,409);
    amount = '30.00';
    assert.equal((await read()).number,number);
    const pdf = await fetch(host+'/fees/baiwang/'+base+'original.pdf');
    assert.equal(pdf.status,502);
    assert.equal((await read()).state,'issued');
    pdfAvailable = true;
    const original = await fetch(host+'/fees/baiwang/'+base+'original.pdf');
    assert.equal(original.headers.get('content-type'),'application/pdf');
    assert.ok(Buffer.from(await original.arrayBuffer()).equals(sample));
    const sheet = await fetch(host+'/fees/baiwang/'+base+'print-view');
    assert.equal(sheet.status,200);
    assert.match(await sheet.text(),/data:image\/png;base64,/);
    assert.equal((await post(base+'confirm',body)).status,201);
    assert.equal(writes,1);
    assert.equal((await query('SELECT count(*) AS n FROM baiwang_invoice_orders'))[0]['n'],1);
    const next = 'receipts/SECOND/';
    const other = {...buyer,kind:'company',name:'合成公司',taxId:'91310000000000000X',email:'billing@example.invalid'};
    bill.status = 'refunded';
    assert.equal((await post(next+'preview',other)).status,409);
    bill.status = 'paid';
    const company = await (await post(next+'preview',other)).json() as any;
    const accepted = await (await post(next+'confirm',{...other,hash:company.hash})).json() as any;
    assert.equal(accepted.state,'accepted');
    assert.equal(accepted.number,null);
    assert.equal((await fetch(host+'/fees/baiwang/'+next+'original.pdf')).status,400);
    assert.equal((await post(next+'confirm',{...other,hash:company.hash})).status,201);
    assert.equal(writes,2);
    const rejected = 'receipts/REJECT/';
    const draft = await (await post(rejected+'preview',buyer)).json() as any;
    for(let i=0;i<2;i++){
      const result=await (await post(rejected+'confirm',{...buyer,hash:draft.hash})).json() as any;
      assert.equal(result.outcome,'not_accepted');
      assert.match(result.reason,/商品编码无效/);
      assert.doesNotMatch(JSON.stringify(result),/private/);
    }
    assert.equal(writes,3);
    const path='receipts/CHALLENGE/';
    const {hash}=await (await post(path+'preview',buyer)).json() as any;
    assert.equal((await (await post(path+'confirm',{...buyer,hash})).json() as any).challenge,-5);
    assert.equal((await post(path+'approve',{hash,code:-5},{'x-edit':'no'})).status,403);
    for(const code of [-5,-4]){
      const results=await Promise.all([1,2].map(()=>post(path+'approve',{hash,code})));
      assert.deepEqual(results.map(x=>x.status),[201,201]);
    }
    assert.equal(writes,6);assert.equal(orders,4);
    assert.equal((await (await post(path+'approve',{hash,code:-4})).json() as any).state,'accepted');
    assert.equal(writes,6);
    await query('UPDATE baiwang_invoice_orders SET receipt_no=$1 WHERE receipt_no=$2',['@cashier:81','TEST']);
    await db.exec("CREATE TABLE business_transactions(id integer,tenant_id integer,community_id integer,service_type text,txn_no text); INSERT INTO business_transactions VALUES (81,1,10,'mis_property','SYNTHETIC')");
    const dayNow=new Date(Date.now()+28800000).toISOString().slice(0,10);
    const search=(area:string,src:string,date:string)=>fetch(host+'/fees/baiwang/invoices?from='+date+'&to='+date+'&source='+src,{headers:{'x-area':area}});
    assert.equal((await search('other','company',day)).status,403);
    assert.equal((await (await search('other','local',dayNow)).json() as any).total,0);
    assert.equal((await (await search('own','local',dayNow)).json() as any).rows[0].number,number);
    assert.equal((await (await search('all','company',day)).json() as any).rows[0].number,number);
    const remote=host+'/fees/baiwang/invoices/'+number+'/original.pdf?day='+day;
    assert.equal((await fetch(remote)).status,403);
    assert.equal((await fetch(remote,{headers:{'x-area':'all'}})).status,200);
    const recordPdf=(headers:Record<string,string>)=>fetch(host+'/fees/baiwang/cashier/81/original.pdf',{headers:{'x-edit':'no',...headers}});
    pdfAvailable=false; // 百旺下载离线后仍应返回先前核验的原始字节。
    const printed={number,attempt:'a'.repeat(32),kind:'print',state:'sent',job:17};
    const logPrint=(body:object,headers={})=>post('cashier/81/print-receipt',body,headers);
    assert.equal((await logPrint(printed,{'x-edit':'no'})).status,403);
    assert.equal((await logPrint(printed,{'x-area':'other'})).status,404);
    assert.equal((await logPrint({...printed,job:0})).status,400);
    assert.equal((await logPrint({...printed,state:'sending'})).status,201);
    const sent=await (await logPrint(printed)).json();
    assert.ok(sent.receivedAt);assert.equal(sent.job,17);
    assert.deepEqual(await (await logPrint(printed)).json(),sent);
    assert.deepEqual(await (await logPrint({...printed,state:'unknown'})).json(),sent);
    assert.equal((await logPrint({...printed,job:18})).status,409);
    const viewed=await recordPdf({'x-records':'yes'});
    assert.equal(viewed.status,200);assert.deepEqual(Buffer.from(await viewed.arrayBuffer()),sample);
    assert.equal((await recordPdf({'x-records':'yes','x-area':'other'})).status,404);
    assert.equal((await recordPdf({'x-records':'yes','x-tenant':'2'})).status,404);
    assert.equal((await recordPdf({})).status,403);
    const share = (headers: Record<string,string>) => post('cashier/81/pickup',{}, {'x-edit':'no',...headers});
    assert.equal((await share({'x-records':'yes','x-area':'other'})).status,404);
    assert.equal((await share({})).status,403);
    assert.equal((await share({'x-records':'yes','x-tenant':'2'})).status,404);
    const offer = await share({'x-records':'yes'});
    assert.equal(offer.status,201);
    const pickup = await offer.json() as {token:string; number:string; buyer:string; amountCents:number};
    assert.deepEqual([pickup.number,pickup.buyer,pickup.amountCents],[number,buyer.name,3000]);
    const download = (token:string) => post('pickup/pdf',{token});
    const received = await download(pickup.token);
    assert.equal(received.headers.get('content-type'),'application/pdf');
    assert.match(received.headers.get('content-disposition')||'',/attachment/);
    assert.deepEqual(Buffer.from(await received.arrayBuffer()),sample);
    assert.equal((await download(pickup.token+'x')).status,404);
    await query("UPDATE baiwang_invoice_orders SET invoice_no='20000000000000000002' WHERE receipt_no='@cashier:81'");
    assert.equal((await download(pickup.token)).status,404);
    assert.equal((await post('cashier/81/confirm',body,{'x-edit':'no','x-records':'yes'})).status,403);
    assert.equal(writes,6);
  } finally {
    if (oldSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = oldSecret;
    global.fetch = originalFetch;
    if (old === undefined) delete process.env.BAIWANG_TENANTS; else process.env.BAIWANG_TENANTS = old;
    await app.close();
    await db.close();
  }
});

test('收银台按原单业主预填手机，修改或清空备注后重新计算票面哈希',async()=>{
  const {BaiwangInvoiceService}=await import('./baiwang-invoice.service');
  const house={owner_name:'示例业主',owner_phone:'13800000000',room_no:'101'};
  const db={manager:{query:async()=>[]},query:async(sql:string)=>sql.includes('FROM houses')?[house]:[]};
  const service=new BaiwangInvoiceService({} as any,{} as any,db as any);
  const row={txnNo:'TEST',status:'paid',serviceType:'mis_property',amountCents:9900,houseId:1,
    snapshot:{house:{ownerName:'示例业主'},mis:{command:{bills:[{feeCode:'01',period:'202701',amountCents:9900}]}}}};
  (service as any).transaction=async()=>row;
  const defaults=()=>service.defaults(1,{tenantId:1} as any,{} as any);
  assert.equal((await defaults()).phone,'13800000000');
  house.owner_name='其他业主';assert.equal((await defaults()).phone,'');
  const seller={xsfMc:'测试单位',xsfDz:'示例路',xsfNsrsbh:'TEST',sksbh:'TEST',qyId:'TEST'};
  const catalog={'01':{spmc:'物业费',spmcJc:'*测试分类*物业费',spbm:'1000000000000000000',rateBps:100}};
  const draft=(note?:string)=>(service as any).draft(1,{kind:'person',name:'测试购方',note},1,{},seller,catalog);
  const initial=await draft(),changed=await draft('修改后的备注'),empty=await draft('');
  assert.equal(initial.invoice.bz,'202701-202701');assert.equal(changed.invoice.bz,'修改后的备注');
  assert.equal(empty.invoice.bz,undefined);assert.equal(new Set([initial.hash,changed.hash,empty.hash]).size,3);
});
