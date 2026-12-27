import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import {compareParkingBills,checkSettlement,settleReceipt} from './parking-settlement';

const bills=Array.from({length:6},(_,i)=>({billId:String(i+1),action:'reuse',period:'20270'+(i+1),collectCents:15000}));
const row={id:'20',original:558,amount:90000,first_month:'202701',last_month:'202706',since:'2026-12-25',until:'2027-06-30',bills,
  command:{office:'01',amountCents:90000,database:'parking2'},sync:'synced',snapshot:{parking:{systems:[{database:'parking2'}]},execution:{mode:'on'},
  estimate:{requiresReview:true},review:{decision:'approved',manualAmountCents:90000,endDate:'2027-06-30'}}};
const ids=bills.map(b=>b.billId);
test('已收款但设备尚未确认时不引导收银员寻找审批',()=>{
  const snapshot={...row.snapshot,review:undefined,estimate:{requiresReview:false}};
  assert.doesNotThrow(()=>checkSettlement({...row,snapshot},ids,90000));
  assert.throws(()=>checkSettlement({...row,snapshot,sync:'queued'},ids,90000),/已收款.*核对停车续期.*不要再次收款/);
  assert.throws(()=>checkSettlement({...row,snapshot:{...snapshot,reversedByTxnNo:'R'}},ids,90000),/红冲/);
});
test('已审批停车原单只允许一次关联整组月账单',()=>{
  assert.doesNotThrow(()=>checkSettlement(row,ids,90000));
  for(const change of [{sync:'review'},{amount:300},{since:'2027-03-01'},{until:'2027-07-31'},{snapshot:{...row.snapshot,review:{decision:'rejected'}}},
    {snapshot:{...row.snapshot,reversedByTxnNo:'R'}},{snapshot:{...row.snapshot,parking:{systems:[{database:'parking1'}]}}}]){
    assert.throws(()=>checkSettlement({...row,...change},ids,90000));
  }
  assert.throws(()=>checkSettlement(row,ids.slice(1),90000));
});
test('超时先查原凭证，已销账不重写，未读回不能报成功',async()=>{
  let writes=0,paid=false;
  const connector={inspect:async()=>({state:paid?'synced':'unpaid'}),post:async()=>{writes++;paid=true;throw Error('timeout')}};
  await assert.rejects(()=>settleReceipt(connector,{} as any));
  await settleReceipt(connector,{} as any);
  assert.equal(writes,1);
  await assert.rejects(()=>settleReceipt({inspect:async()=>({state:'unpaid'}),post:async()=>({state:'synced'})},{} as any));
});

test('一通另行销账逐月列示差异，不能视为原凭证成功',()=>{
 const command={ownerId:'1',officeCodes:['01'],paidDate:'20261227',paymentMethodId:2,collectorId:'A',receiptNo:'PMS:ABC',
   bills:bills.map(b=>({period:b.period,amountCents:b.collectCents,id:b.billId,feeCode:'04'}))};
 const rows=command.bills.map(b=>({...b,ownerId:'1',officeCode:'01',amount:'150.0000',paidAt:'20261227',paymentMethodId:1,collectorId:'B',receiptNo:null}));
 const result=compareParkingBills(command as any,rows as any);
 assert.equal(result.length,6);
 assert.ok(result.every(b=>b.paidAt&&b.differences.join(',')==='收款方式编号,收款人编号,缺少凭证号'));
 const missing=rows.map(r=>({...r,collectorId:null,paymentMethodId:null,collectorName:'测试',paymentMethod:'微信'}));
 const named=compareParkingBills({...command,collectorName:'测试',paymentMethod:'微信'} as any,missing as any);
 assert.equal(named[0].differences.join(','),'缺少收款方式编号,缺少收款人编号,缺少凭证号');
 assert.throws(()=>compareParkingBills(command as any,rows.slice(1) as any));
});
