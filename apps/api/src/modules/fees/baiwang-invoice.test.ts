import { BaiwangAccounts } from './baiwang-accounts';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOrdinaryInvoice, verifyInvoiceRecord } from './baiwang-invoice';
import { originalUrl } from './baiwang-original';

const seller = { xsfMc: '隔离测试销方', xsfNsrsbh: 'TESTSELLER', qyId: 'sandbox', sksbh: 'test' };
const catalog = { repair: { spmc: '维修费', spmcJc: '*测试分类*维修费', spbm: '1000000000000000000', rateBps: 100 } };
const bills = [{ feeCode: 'repair', amountCents: 3000, quantity: 1, unitPriceCents: 3000, unit: '次' }];
const buyer = { kind: 'person' as const, name: '隔离测试购方' };
test('税务原票只接受核验过的域名、端口和跳转目标', () => {
  const url = originalUrl('https://dppt.shanghai.chinatax.gov.cn:8443/path/exportDzfpwjEwm?token=test');
  assert.equal(url.port,'8443');
  assert.throws(()=>originalUrl('/other',url));
  assert.throws(()=>originalUrl('https://other.example/path',url));
  assert.throws(()=>originalUrl('https://xz.bwfapiao.com:8443/path/exportDzfpwjEwm'));
});
test('自然人含税收费，百旺的金额、税额和推送字段一致', () => {
  const doc = buildOrdinaryInvoice(bills, buyer, seller, catalog);
  assert.deepEqual([doc.hjje, doc.hjse, doc.jshj], ['29.70','0.30','30.00']);
  assert.equal(doc.gmfzrrbs, 'Y');
  assert.equal(doc.gmfEmail, '');
  assert.equal(doc.detailParam[0].hsbz, 1);
  assert.equal(doc.detailParam[0].spbm, catalog.repair.spbm);
});
test('公司抬头保留税号与推送地址，未映射项目和不一致收费拒绝提交', () => {
  const company = {kind:'company' as const, name:'测试公司', taxId:'91310000000000000X', email:'invoice@example.invalid'};
  const doc = buildOrdinaryInvoice(bills, company, seller, catalog);
  assert.equal(doc.gmfzrrbs, 'N');
  assert.equal(doc.gmfNsrsbh, company.taxId);
  assert.equal(doc.gmfEmail, company.email);
  assert.throws(()=>buildOrdinaryInvoice(bills, {...company,taxId:''}, seller,catalog));
  assert.throws(()=>buildOrdinaryInvoice(bills,buyer,seller,{}));
  assert.throws(()=>buildOrdinaryInvoice([{...bills[0],quantity:2}],buyer,seller,catalog));
});
test('回执须同时匹配票号、日期、抬头、销方税号和价税合计', () => {
  const no = '10000000000000000001', day = '2026-01-01';
  const row = {...seller, qdfphm:no, kprq:day+' 09:00:00', gmfMc:buyer.name, jshj:'30.00'};
  const expected = {number:no,day,sellerTaxId:seller.xsfNsrsbh,buyer:buyer.name,buyerTaxId:'',amountCents:3000};
  assert.equal(verifyInvoiceRecord([row],expected).qdfphm,no);
  for (const change of [{jshj:'30.01'},{gmfMc:'其他'},{xsfNsrsbh:'其他'},{kprq:'2026-01-02'}])
    assert.throws(()=>verifyInvoiceRecord([{...row,...change}],expected));
  assert.throws(()=>verifyInvoiceRecord([row,row],expected));
});
test('含税拆分在半分时先舍入税额，抬头遵循百旺长度规则', () => {
  const doc = buildOrdinaryInvoice([{...bills[0],unitPriceCents:14,amountCents:14}],buyer,seller,
    {repair:{...catalog.repair,rateBps:1200}});
  assert.deepEqual([doc.hjje,doc.hjse],['0.12','0.02']);
  assert.throws(()=>buildOrdinaryInvoice(bills,{kind:'person',name:'王'},seller,catalog));
  assert.throws(()=>buildOrdinaryInvoice(bills,{kind:'company',name:'模拟购方',taxId:'A'.repeat(16)},seller,catalog));
});

test('同一租户保存账号时保留百旺档案原名，允许单独校正档案名',async()=>{
  const product={spmc:'物业管理',spmcJc:'*现代服务*物业费',spbm:'3079900000000000000',rateBps:600};
  let value={loginPhone:'',sellerTaxId:'',issuingEnabled:false,catalog:{'01':product}};
  const repo={findOne:async()=>({value}),query:async(_sql:string,params:any[])=>{value=JSON.parse(params[2]);return [[{id:1}],1]}};
  const service=new BaiwangAccounts(repo as any);
  const {spmc,...visible}=product;
  const draft={loginPhone:'',sellerTaxId:'',issuingEnabled:false,catalog:{'01':visible}};
  await service.save(1,1,{...draft,revision:(await service.read(1)).revision});
  assert.deepEqual(value.catalog['01'],product);
  await service.save(1,1,{...draft,catalog:{'01':{...visible,spmc:'新档案名'}},revision:(await service.read(1)).revision});
  assert.equal(value.catalog['01'].spmc,'新档案名');
});
