import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import {BaiwangClient} from './baiwang-client';

const day='2026-12-26', number='12345678901234567890',id='1234567890123456789';
function fixture(reply: (url:string,body:any)=>any){
  const c=Object.create(BaiwangClient.prototype);
  c.session=async()=>new Map();
  c.settings=async()=>({issuingEnabled:true,sellerTaxId:'seller'});
  c.seller=async()=>({xsfNsrsbh:'seller',tbkp:0,zdsh:1});
  c.json=async(_:unknown,url:string,body:any)=>reply(url,body);
  return c;
}
test('异步订单仅按百旺原号匹配，跨页、生成中、14位日期',async()=>{
 let ready=false;
 const c=fixture((url,body)=>{
  assert.equal(url,'/ykp/order/queryOrder.do');
  return {code:0,data:{total:101,data:body.pageNo===1?Array.from({length:100},()=>({id:'other',qdfphm:number})):
    [{id,kprq:'20261226120009',status:ready?2:1,qdfphm:ready?number:null}]}};
 });
 assert.equal(await c.result(1,id,day),null);
 ready=true;
 assert.deepEqual(await c.result(1,id,day),{number,day});
});
test('二次确认只传已确认的标记，保留同一个申请号，未知结果不按拒绝处理',async()=>{
 const c=fixture((url,p)=>{
  assert.equal(p.id,id);assert.equal(p.tsqrkj,'1');assert.equal(p.qrkj,'0');assert.equal(p.tspz,'00');
  return {code:-4,message:'请确认适用税率'};
 });
 const r=await c.submit(1,id,{xsfNsrsbh:'seller'},[-5]);
 assert.equal(r.challenge,-4);
 await assert.rejects(fixture(()=>({})).submit(1,id,{xsfNsrsbh:'seller'}));
});

test('额度超限只在百旺明确允许且尚未确认时提供继续入口', async()=>{
 for(const flag of [0,1,undefined]){
  const c=fixture(()=>({code:-100,data:{sfcekp:flag,szxe:100,syed:0,zje:100,bzje:20}}));
  assert.equal((await c.submit(1,id,{xsfNsrsbh:'seller'})).challenge,flag===1?-100:undefined);
  assert.equal((await c.submit(1,id,{xsfNsrsbh:'seller'},[-100])).challenge,undefined);
 }
});
