import assert from 'node:assert/strict';
import test from 'node:test';
import { cashierCharge } from './cashier-invoice';

test('三个收费页签按账单取项目和期间，IC卡取张数且无期间',()=>{
  for(const [code,name] of [['01','物业费'],['14','车辆管理费'],['04','泊位费'],['16','泊位费']]){
    const periods=Array.from({length:12},(_,i)=>'2026'+String(12-i).padStart(2,'0'));
    const row:any={serviceType:code==='01'?'mis_property':'mis_berth',amountCents:1200,status:'paid',
      snapshot:{mis:{command:{bills:periods.map(period=>({feeCode:code,period,amountCents:100}))}}}};
    const result=cashierCharge(row);
    assert.equal(result.project,name);assert.equal(result.note,'202601-202612');assert.equal(result.items[0].amountCents,1200);
    row.snapshot.mis.command.bills[0].amountCents=110;assert.throws(()=>cashierCharge(row));
  }
  const card:any={status:'paid',serviceType:'access_card',amountCents:6000,quantity:2,snapshot:{}};
  const result=cashierCharge(card);assert.equal(result.project,'IC卡');assert.equal(result.note,'');assert.equal(result.items[0].quantity,2);
  for(const change of [{amountCents:0},{status:'refunded'},{serviceType:'parking_monthly'}])assert.throws(()=>cashierCharge({...card,...change}));
});
test('收费月份有空档时分段展示',()=>{
  const result=cashierCharge({status:'paid',serviceType:'mis_berth',amountCents:200,snapshot:{mis:{command:{bills:[
    {feeCode:'04',period:'202601',amountCents:100},{feeCode:'04',period:'202603',amountCents:100}]}}}} as any);
  assert.equal(result.note,'202601-202601、202603-202603');
});

test('物业费同价按应收月份计数，调价分行，零额月份不计',()=>{
 const bills=[12000,12000,0,13500].map((amountCents,i)=>({period:'20270'+(i+1),amountCents,feeCode:'01'}));
 const charge=cashierCharge({status:'paid',serviceType:'mis_property',amountCents:37500,snapshot:{mis:{command:{bills}}}} as any);
 assert.deepEqual(charge.items.map(x=>[x.unit,x.quantity,x.unitPriceCents,x.amountCents]),[['月',2,12000,24000],['月',1,13500,13500]]);
});
