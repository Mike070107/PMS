// 本地收银台使用真实 Cashier、Nest 开票 API 及隔离税务服务。
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createInterface} = require('node:readline');
const esbuild = require('node:module').createRequire(require.resolve('vite'))('esbuild');
const root = path.resolve(__dirname,'../../..'), app=path.join(root,'apps/neighbor-web');
const accountTest=process.env.BAIWANG_EMPTY_TEST_ACCOUNT==='1';
const port=Number(process.env.CASHIER_SANDBOX_PORT)||(accountTest?18760:18758), origin='http://127.0.0.1:'+port;
const names={'01':'物业管理费','04':'泊位费','14':'车辆管理费'};
const bills=Object.entries(names).flatMap(([code,name])=>Array.from({length:12},(_,i)=>({
  id:String(Number(code)*100+i+1),feeCode:code,feeName:name,period:'2026'+String(i+1).padStart(2,'0'),
  amountCents:i===0?317:313,status:'unpaid'
})));
async function main(){
  const output=await esbuild.build({entryPoints:[path.join(__dirname,'cashier-invoice-sandbox.tsx')],bundle:true,
    outfile:'cashier.js',format:'esm',jsx:'automatic',write:false,loader:{'.woff2':'dataurl','.png':'dataurl','.svg':'dataurl'},
    alias:{'@':path.join(app,'src'),'@pms/api-client':path.join(root,'packages/api-client/src/index.ts'),
      '@pms/shared-types':path.join(root,'packages/shared-types/src/index.ts')},
    define:{'import.meta.env':'{}','process.env.NODE_ENV':'"production"','import.meta.env.BASE_URL':'"/"','import.meta.env.VITE_API_BASE_URL':'"/api/v1"'}});
  const assets=Object.fromEntries(output.outputFiles.map(f=>['/'+path.basename(f.path),f.contents]));
  assets['/pdfjs-dist/build/pdf.worker.min.mjs']=fs.readFileSync(require.resolve('pdfjs-dist/build/pdf.worker.min.mjs'));
  const data=process.env.BAIWANG_SANDBOX_DATA||path.join(process.env.LOCALAPPDATA,'PMS','CashierInvoiceSandbox');
  fs.mkdirSync(data,{recursive:true});
  const child=spawn(process.execPath,['-r','ts-node/register/transpile-only','test/baiwang-workbench-sandbox.ts'],{
    cwd:path.join(root,'apps/api'),env:{...process.env,BAIWANG_SANDBOX_DATA:data},stdio:['pipe','pipe','inherit'],windowsHide:true});
  const lines=createInterface({input:child.stdout});
  const [ready]=await Promise.race([once(lines,'line'),once(child,'exit').then(()=>{throw Error('隔离后台未启动')})]);
  const {api,token}=JSON.parse(ready);
  async function backend(url,method,body){
    return fetch(api+url,{method,headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},
      body,signal:AbortSignal.timeout(60000)});
  }
  const postings=new Map(),byKey=new Map();
  const server=http.createServer(async(req,res)=>{
    const json=(status,obj)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(obj))};
    try{
      const u=new URL(req.url,origin), p=u.pathname.replace(/^\/api\/v1/,'');
      if(req.headers.host!=='127.0.0.1:'+port || (p!=='/fees/baiwang/pickup/pdf' && ['POST','PUT'].includes(req.method) && req.headers.origin!==origin))return json(403,{});
      if(req.method==='GET'&&assets[p]){res.setHeader('Content-Type',p.endsWith('js')?'text/javascript':'text/css');return res.end(assets[p])}
      if(req.method==='GET'&&['/','/invoice-account','/cashier','/staff'].includes(p)){res.setHeader('Content-Type','text/html;charset=utf-8');return res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/cashier.css"><div id="root"></div><script type="module" src="/cashier.js"></script></html>')}
      let body='';for await(const buf of req){body+=buf;if(body.length>16384)return json(413,{})}
      if(p==='/fees/baiwang/pickup'||p==='/fees/baiwang/pickup/pdf'){
        const r=await fetch(api+p,{method:req.method,headers:{'Content-Type':req.headers['content-type']||'text/plain'},body:body||undefined});
        for(const key of ['content-type','content-disposition','cache-control','content-security-policy','referrer-policy']){
          if(r.headers.has(key))res.setHeader(key,r.headers.get(key));
        }
        res.statusCode=r.status;return res.end(Buffer.from(await r.arrayBuffer()));
      }
      if(['/fees/baiwang/account','/fees/baiwang/account/products','/fees/baiwang/connection/sms','/fees/baiwang/connection/login','/fees/baiwang/availability'].includes(p)||/^\/fees\/baiwang\/cashier\/\d+(\/(preview|confirm|approve|reconcile|print-receipt|original\.pdf|customers|products|pickup))?$/.test(p)){
        const r=await backend(p+u.search,req.method,body||undefined);
        res.writeHead(r.status,{'Content-Type':r.headers.get('Content-Type'),'Cache-Control':'no-store'});return res.end(Buffer.from(await r.arrayBuffer()));
      }
      const cmd=body?JSON.parse(body):{};
      if(p==='/business/estimate')return json(200,{amountCents:3760*(JSON.parse(body).quantity||1)});
      if(req.method==='POST'&&(p==='/fees/mis/postings'||p==='/business/complete')){
        if(p==='/fees/mis/postings'&&byKey.has(cmd.idempotencyKey))return json(200,byKey.get(cmd.idempotencyKey));
        const selected=bills.filter(b=>cmd.billIds?.includes(b.id));
        if(p==='/fees/mis/postings'&&(selected.length!==12||selected.some(b=>b.feeCode!==selected[0].feeCode)||cmd.amountCents!==3760))return json(400,{message:'隔离测试收款需选择该项目全年账单，共 37.60 元'});
        if(p==='/business/complete'&&cmd.serviceType!=='access_card')return json(400,{});
        const r=await backend('/fees/baiwang/sandbox/cashier-payment','POST',JSON.stringify({code:selected[0]?.feeCode??'access_card',periods:selected.map(b=>b.period),quantity:cmd.quantity,free:cmd.free}));
        const row=await r.json();if(!r.ok)return json(r.status,row);
        if(cmd.serviceType==='access_card')row.snapshot={cardIssue:{batchId:row.id}};
        postings.set(row.id,row);if(cmd.idempotencyKey)byKey.set(cmd.idempotencyKey,row);
        return json(201,row);
      }
      if(req.method!=='GET')return json(404,{});
      if(p==='/business/household-parking')return json(200,{deliyun:[],targets:[],localDatabases:[],propertySpaces:[],boundPlates:[],supersededPlates:[]});
      if(p==='/address-tree')return json(200,[{id:1,name:'联调小区',buildings:[{id:1,lane:'88',buildingNo:'6',houses:[{id:1,roomNo:'301'}]}]}]);
      if(p==='/fees/mis/parking/requests')return json(200,[{id:'1',house_id:1,plate:'联调',state:'ready',fee_code:'14',bills:bills.map(b=>({billId:b.id,action:'reuse'}))}]);
      if(p==='/fees/mis/bills')return json(200,{rows:u.searchParams.get('status')==='unpaid'?bills:[],total:0});
      if(p==='/fees/mis/postings/preflight')return json(200,{ok:true,collectorName:'隔离测试收款员',collectorPrefilled:true});
      if(p==='/fees/mis/postings/readiness')return json(200,{enabled:true,methods:['cash'],reason:'隔离测试收费'});
      if(p==='/fees/mis/postings/lookup'){const posting=byKey.get(u.searchParams.get('key'));return json(200,{found:!!posting,posting})}
      if(/^\/fees\/mis\/postings\/\d+$/.test(p))return json(200,postings.get(Number(p.split('/').pop()))??{});
      if(/^\/access-card-issuance\/batches\/\d+$/.test(p))return json(200,{id:Number(p.split('/').pop()),status:'completed',deliverable:true,quantity:1,projectPhase:'phase2',addressSnapshot:'88/6/301',items:[{id:1,sequence:1,cardStatus:'card_completed',icCardNo:'ABCD1234',cardCompletedAt:'2026-12-21',legacySyncStatus:'synced',controllerResults:[{buildingNo:'6',status:'controller_uploaded'}]}]});
      if(p==='/access-card-issuance/readiness')return json(200,{agents:[{id:'fixture',name:'隔离测试发卡电脑',kind:'issuer',status:'online',capabilities:{cardWrite:true}}]});
      if(p==='/business/rules')return json(200,[3760,0].map((unitPriceCents,i)=>({id:i+1,name:'测试卡费',unitPriceCents,serviceType:'access_card',billingUnit:'card',enabled:true})));
      return json(200,[]);
    }catch(e){if(!res.headersSent)json(500,{message:'本机联调失败'});else res.end();console.error(e.message)}
  });
  process.on('exit',()=>child.kill());server.on('close',()=>child.stdin.end());
  server.listen(port,'127.0.0.1',()=>console.log('收银隔离测试页 '+origin));
}
main().catch(e=>{console.error(e.message);process.exit(1)});
