/** 仅供本机测试台运行。进程内的税务传输全部由隔离数据响应。 */
import 'reflect-metadata';
import { Body, Controller, Module, Post, UseGuards, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, QueryResult } from 'typeorm';
import { Broadcaster } from 'typeorm/subscriber/Broadcaster';
import { PGlite } from '@electric-sql/pglite';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { BusinessTransaction, FeeBill, Tenant, TenantConfig, User } from '../src/entities';
import { JwtStrategy } from '../src/modules/auth/jwt.strategy';
import { JwtAuthGuard } from '../src/modules/auth/jwt-auth.guard';
import { PermissionsGuard } from '../src/modules/access/permissions.guard';
import { AccessService } from '../src/modules/access/access.service';
import { FeesService } from '../src/modules/fees/fees.service';
import { BaiwangAccounts } from '../src/modules/fees/baiwang-accounts';
import { BaiwangAccountController } from '../src/modules/fees/baiwang-account.controller';
import { BaiwangClient } from '../src/modules/fees/baiwang-client';
import { BaiwangInvoiceController } from '../src/modules/fees/baiwang-invoice.controller';
import { InvoicePickupController } from '../src/modules/fees/invoice-pickup.controller';
import { BaiwangInvoiceService } from '../src/modules/fees/baiwang-invoice.service';
import { InvoicePrintReceipts1798100000000 } from '../src/migrations/1798100000000-InvoicePrintReceipts';
import { CashierInvoiceHistory1797500000001 } from '../src/migrations/1797500000001-CashierInvoiceHistory';
import { InvoiceSubmitReason1798300000000 } from '../src/migrations/1798300000000-InvoiceSubmitReason';
import { BaiwangInvoiceOrders1797500000000 } from '../src/migrations/1797500000000-BaiwangInvoiceOrders';

const seller = {xsfDz:'隔离测试地址',xsfMc:'本机联调销方',xsfNsrsbh:process.env.BAIWANG_EMPTY_TEST_ACCOUNT==='1'?'913100000000000001':'SANDBOX-SELLER',qyId:'sandbox',sksbh:'sandbox'};
const escape = (s:string) => String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
async function makeOriginal(number:string, doc:any) {
  const executablePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
  if (!executablePath) throw Error('需要本机 Chrome 或 Edge 生成隔离测试件');
  const browser = await chromium.launch({executablePath,headless:true});
  try {
    const page = await browser.newPage();
    await page.setContent('<meta charset="utf-8"><style>@page{size:190mm 115mm;margin:8mm}body{font:16px sans-serif}.row{margin:12px 0;display:grid;grid-template-columns:1fr 1fr}</style>'+
      '<h2>开票联调测试件</h2><p>模拟百旺回执 · 无税务效力</p><div class="row"><span>'+number+'</span><span>'+escape(doc.xsfNsrsbh)+'</span></div>'+
      '<div class="row"><span>'+escape(doc.gmfMc)+'</span><span>'+escape(doc.gmfNsrsbh)+'</span></div>'+
      '<div class="row"><span>'+escape(doc.detailParam.map((item:any)=>item.spmcJc||item.spmc).join('、'))+'</span><span>'+escape(doc.jshj)+'</span></div><div class="row"><span>价税合计（大写）</span><span>（小写）</span></div>'+
      '<div class="row"><span>叁拾柒圆陆角整</span><span>¥37.60</span></div>');
    return await page.pdf({preferCSSPageSize:true});
  } finally { await browser.close(); }
}
async function main() {
  const dir = process.env.BAIWANG_SANDBOX_DATA;
  if (!dir) throw Error('缺少隔离数据目录');
  const db = process.env.BAIWANG_EMPTY_TEST_ACCOUNT==='1'?new PGlite():new PGlite(join(dir,'pg'));
  const query = async (sql:string, p?:any[]) => (await db.query(sql,p)).rows as any[];
  if (!(await query("SELECT to_regclass('baiwang_invoice_orders') AS t"))[0].t)
    await new BaiwangInvoiceOrders1797500000000().up({query} as any);
    await new InvoicePrintReceipts1798100000000().up({query} as any);
    await new CashierInvoiceHistory1797500000001().up({query} as any);
    await new InvoiceSubmitReason1798300000000().up({query} as any);
  await db.exec('CREATE TABLE IF NOT EXISTS sandbox_vendor (id text PRIMARY KEY, n bigint GENERATED ALWAYS AS IDENTITY UNIQUE, doc jsonb NOT NULL, day date NOT NULL DEFAULT CURRENT_DATE)');
  await db.exec('ALTER TABLE sandbox_vendor ADD COLUMN IF NOT EXISTS original bytea');
  await db.exec(`CREATE TABLE IF NOT EXISTS tenants(id integer PRIMARY KEY,name text);
    INSERT INTO tenants VALUES(1,'隔离测试物业公司') ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS tenant_configs(id serial PRIMARY KEY,tenant_id integer,key text,value jsonb,created_by integer,updated_by integer,updated_at timestamptz DEFAULT now(),UNIQUE(tenant_id,key));`);
  const accountRepo={query,findOne:async({where}:any)=>(await query('SELECT value FROM tenant_configs WHERE tenant_id=$1 AND key=$2',[where.tenantId,where.key]))[0]};
  const source = new DataSource({type:'postgres',entities:[FeeBill,BusinessTransaction],synchronize:false});
  await (source as any).buildMetadatas();
  const runner=(connection:any,active=false):any=>{
    const qr:any={connection:source,isReleased:false,isTransactionActive:active,data:{},release:async()=>{},
      query:async(sql:string,params:any[]=[],structured=false)=>{
        const out=await connection.query(sql,params);
        if(!structured)return out.rows;
        const result=new QueryResult();result.records=out.rows;result.raw=out.rows;result.affected=out.affectedRows;return result;
      }};
    qr.broadcaster=new Broadcaster(qr);qr.manager=source.createEntityManager(qr);return qr;
  };
  (source as any).isInitialized=true;
  source.createQueryRunner=()=>runner(db);
  source.transaction=((fn:Function)=>db.transaction(tx=>fn(runner(tx,true).manager))) as any;
  const columnsFor=(entity:typeof FeeBill|typeof BusinessTransaction)=>source.getMetadata(entity).columns.map(c=>{
    const type=c.type===Number?'integer':c.type===String?'varchar':c.type;
    return '"'+c.databaseName+'" '+(c.isPrimary?'serial PRIMARY KEY':type)+(c.isNullable||c.isPrimary?'':' NOT NULL')+
      (['created_at','updated_at'].includes(c.databaseName)?' DEFAULT now()':'');
  });
  await db.exec('CREATE TABLE IF NOT EXISTS fee_bills('+columnsFor(FeeBill).join(',')+', UNIQUE(tenant_id,receipt_no))');
  await db.exec('CREATE TABLE IF NOT EXISTS business_transactions('+columnsFor(BusinessTransaction).join(',')+', UNIQUE(tenant_id,txn_no))');
  await db.exec(`CREATE TABLE IF NOT EXISTS houses(id integer PRIMARY KEY,tenant_id integer,building_id integer,unit_id integer,room_no text);
    CREATE TABLE IF NOT EXISTS buildings(id integer PRIMARY KEY,tenant_id integer,lane text,building_no text);
    CREATE TABLE IF NOT EXISTS units(id integer PRIMARY KEY,tenant_id integer,unit_no text);
    ALTER TABLE houses ADD COLUMN IF NOT EXISTS full_address text, ADD COLUMN IF NOT EXISTS road_name text;
    CREATE TABLE IF NOT EXISTS users(id int primary key,tenant_id int,house_id int,name text,role text,status text);
    ALTER TABLE users ADD COLUMN IF NOT EXISTS phone text, ADD COLUMN IF NOT EXISTS contact_phones jsonb,
      ADD COLUMN IF NOT EXISTS phone_reverification_required boolean DEFAULT false;
    CREATE TABLE IF NOT EXISTS owner_property_links(tenant_id int,house_id int,owner_id int);
    INSERT INTO buildings VALUES(1,1,'88','6') ON CONFLICT DO NOTHING;
    INSERT INTO houses(id,tenant_id,building_id,unit_id,room_no) VALUES(1,1,1,NULL,'301') ON CONFLICT DO NOTHING;`);
  if(process.env.BAIWANG_EMPTY_TEST_ACCOUNT==='1'){
    await db.query("UPDATE houses SET full_address='测试路88弄6号301室' WHERE id=1");
    await db.query("INSERT INTO users(id,tenant_id,house_id,name,role,status) VALUES(1,1,1,'测试住户','owner','active') ON CONFLICT DO NOTHING");
  }
  const projects:Record<string,string>={'01':'物业管理费','14':'车辆管理费','04':'泊位费','16':'泊位费',access_card:'IC卡',repair:'维修费'};
  const seed=async(r:string)=>query("INSERT INTO fee_bills (tenant_id,community_id,house_id,fee_code,fee_name,period,amount_cents,quantity,unit_price_cents,unit,status,paid_at,receipt_no,source,created_by,updated_by) VALUES(1,1,1,'repair','维修费',to_char(current_date,'YYYYMM'),3760,2,1880,'次','paid',now(),$1,'manual',1,1) ON CONFLICT (tenant_id,receipt_no) DO NOTHING",[r]);
  for(const row of await query('SELECT receipt_no FROM baiwang_invoice_orders WHERE tenant_id=1')){
    if(/^DEMO-[A-F0-9]{16}$/.test(row.receipt_no))await seed(row.receipt_no);
  }
  const fees=Object.assign(Object.create(FeesService.prototype),{billRepo:source.getRepository(FeeBill)});
  @Controller('fees/baiwang/sandbox') @UseGuards(JwtAuthGuard)
  class SandboxReceipts{
    @Post('cashier-payment') async payment(@Body() body:{code:string,quantity?:number,free?:boolean,periods?:string[]}) {
      if(!['01','14','04','16','access_card'].includes(body.code))throw Error('测试类别无效');
      const code=body.code,card=code==='access_card',amount=body.free?0:3760;
      const months=body.periods??[];
      const bills=months.map((period,i)=>({id:String(i+1),feeCode:code,period,amountCents:Math.floor(amount/months.length)+(i===0?amount%months.length:0)}));
      const [row]=await query(`INSERT INTO business_transactions
        (tenant_id,txn_no,service_type,status,community_id,house_id,quantity,amount_cents,external_sync_status,invoice_status,snapshot)
        VALUES(1,$1,$2,'paid',1,1,$3,$4,$6,'pending',$5) RETURNING id,created_at AS "createdAt",txn_no AS "txnNo",status,amount_cents AS "amountCents",external_sync_status AS "externalSyncStatus"`,
        ['TEST-'+randomBytes(8).toString('hex'),card?'access_card':code==='01'?'mis_property':'mis_berth',card?(body.quantity??1):months.length,amount,JSON.stringify(card?{}:{mis:{command:{bills}}}),card?'mocked':'synced']);
      return row;
    }
    @Post('receipt') async create(@Body() body:{receipt?:string}){
      const r=body.receipt&&/^DEMO-[A-F0-9]{16}$/.test(body.receipt)?body.receipt:'DEMO-'+randomBytes(8).toString('hex').toUpperCase();
      await seed(r);return {receipt:r};
    }
  }
  const secret = randomBytes(48).toString('hex');
  process.env.JWT_SECRET = secret;
  process.env.BAIWANG_TENANTS=JSON.stringify({1:{loginPhone:'13000000000',sellerTaxId:seller.xsfNsrsbh,issuingEnabled:true,
    catalog:Object.fromEntries(Object.entries(projects).map(([key,spmc])=>[key,{spmc,spmcJc:'*测试服务*'+spmc,spbm:'1000000000000000000',rateBps:100}]))}});
  const json = (data:any) => Response.json(data);
  global.fetch = async (url,options) => {
    const u=new URL(String(url));
    const nOf=(row:any)=>'99000000'+String(row.n).padStart(12,'0');
    if (u.origin==='https://xz.bwfapiao.com' && /^\/test\/[0-9]{20}$/.test(u.pathname)) {
      const [row]=await query('SELECT * FROM sandbox_vendor WHERE n=$1',[Number(u.pathname.slice(-12))]);
      if (!row || nOf(row)!==u.pathname.slice(6)) return new Response(null,{status:404});
      if (row.original) return new Response(new Uint8Array(row.original));
      const bytes=await makeOriginal(nOf(row),row.doc);
      const [stored]=await query('UPDATE sandbox_vendor SET original=coalesce(original,$2) WHERE id=$1 RETURNING original',[row.id,bytes]);
      return new Response(new Uint8Array(stored.original));
    }
    if (u.origin!=='https://yun.baiwangjs.com') throw Error('仅接受隔离百旺传输');
    if (u.pathname.endsWith('/loginYp.html')) return new Response('test');
    if (u.pathname.endsWith('/sendSmsCode.do')) return json({code:1});
    if (u.pathname.endsWith('/login.do')) return json({code:1,data:{USERID:'sandbox'}});
    const body=options?.body ? JSON.parse(String(options.body)) : {};
    switch(u.pathname) {
      case '/ykp/order/autoCompleteProductInfo.do': {
        const regular=Object.entries(projects).map(([id,name])=>({id:'builtin-'+id,spmc:name,spmcJc:'*测试服务*'+name,spbm:'1000000000000000000',slv:'0.01'})).filter(r=>r.id!=='builtin-16');
        const originals=[['145','物业管理','物业费'],['159','车库管理费','车库管理费'],['143','泊位费','泊位费'],['130','IC卡','IC卡'],['999','其他测试商品','其他测试商品']].map(([id,spmc,name])=>({id:'demo-'+id,spmc,spmcJc:'*现代服务*'+name,spbm:'3079900000000000000',slv:id==='999'?'0.03':'0.06'}));
        const term=u.searchParams.get('term')??'';
        return json([...regular,...originals].filter(row=>row.spmc.includes(term)||row.spmcJc.includes(term)));
      }
      case '/ykp/khgl/queryKhList.do': return json({code:0,data:{data:[
        {khmc:'上海联调物业有限公司',nsrsbh:'913100000000000001'},
        {khmc:'上海联调设备有限公司',nsrsbh:'913100000000000002'}
      ].filter(r=>r.khmc.includes(body.khmc))}});
      case '/ykp/elec/queryElecQyxx.do': return json({code:0,data:seller});
      case '/ykp/elec/getFpkjid.do': return json({code:0,data:randomUUID()});
      case '/ykp/elec/applyElecInvoice.do':
        if(body.gmfMc==='隔离二次确认'&&!body.gmfEmail&&!body.gmfMobile){
          if(body.tsqrkj!=='1')return json({code:-5,message:'缺少推送方式'});
          if(body.qrkj!=='1')return json({code:-4,message:'请确认税率'});
        }
        if (body.jshj!=='37.60') return json({code:2});
        await query('INSERT INTO sandbox_vendor(id,doc) VALUES ($1,$2)',[body.id,JSON.stringify(body)]);
        return json({code:0});
      case '/ykp/elec/queryInvRes.do': {
        const [r]=await query('SELECT n, day::text FROM sandbox_vendor WHERE id=$1',[u.searchParams.get('id')]);
        return r?json({code:0,data:{qdfphm:nOf(r),kprq:r.day}}):json({code:1});
      }
      case '/ykp/stats/invoiceComputeList.do': {
        const [r]=await query('SELECT n,doc,day::text FROM sandbox_vendor WHERE n=$1',[Number(String(body.qdfphm).slice(-12))]);
        return json({code:0,data:{data:r?[{...r.doc,kprq:r.day,qdfphm:nOf(r),pdf:'https://xz.bwfapiao.com/test/'+nOf(r)}]:[]}});
      }
      default: throw Error('隔离百旺不支持此操作');
    }
  };
  @Module({imports:[PassportModule],controllers:[BaiwangAccountController,BaiwangInvoiceController,InvoicePickupController,SandboxReceipts],providers:[BaiwangAccounts,{provide:getRepositoryToken(TenantConfig),useValue:accountRepo},BaiwangInvoiceService,BaiwangClient,JwtStrategy,JwtAuthGuard,PermissionsGuard,
    {provide:ConfigService,useValue:new ConfigService({JWT_SECRET:secret})},
    {provide:getRepositoryToken(User),useValue:{findOne:async({where}:any)=>where.id===1?{id:1,tenantId:1,role:'staff',status:'active'}:null}},
    {provide:getRepositoryToken(Tenant),useValue:{findOne:async()=>({enabled:true})}},
    {provide:AccessService,useValue:{getAccess:async()=>({scopeAll:false,communityIds:[1],pages:{fees:{view:true,edit:true},business:{view:true,edit:true},'invoice-account':{view:true,edit:true}}}),
      hasPermission:AccessService.prototype.hasPermission,hasAnyPermission:AccessService.prototype.hasAnyPermission}},
    {provide:FeesService,useValue:fees},{provide:DataSource,useValue:source}]})
  class Sandbox {}
  const app=await NestFactory.create(Sandbox,{logger:false});
  app.useGlobalPipes(new ValidationPipe({transform:true,whitelist:true}));
  const client=app.get(BaiwangClient);
  if(process.env.BAIWANG_EMPTY_TEST_ACCOUNT==='1')process.env.BAIWANG_TENANTS='{}';
  else{await client.sendCode(1,1);await client.login(1,1,'000000')}
  await app.listen(0,'127.0.0.1');
  // 仅写入父进程的专用管道。测试台持有临时 PMS 身份，浏览器只收票面数据。
  process.stdout.write(JSON.stringify({api:await app.getUrl(),token:new JwtService({secret}).sign({sub:1})})+'\n');
  process.stdin.on('end',()=>void app.close().then(()=>db.close()).then(()=>process.exit(0)));
  process.stdin.resume();
}
main().catch(()=>{process.stderr.write('隔离 PMS 启动失败\n');process.exit(1);});
