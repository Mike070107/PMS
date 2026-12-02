import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parkingAmountCents, planParkingBills } from './mis-parking-bill-plan';

for (const [code, cents] of [['04',15000],['14',6750]] as const) {
  test(code + ' 复用未缴、跳过已缴、只补缺月', () => {
    const plan = planParkingBills(['202612','202701','202702'], [], [
      { period:'202612', id:'10', paid:true, refunded:false, cents },
      { period:'202701', id:'11', paid:false, refunded:false, cents },
    ], () => cents);
    assert.deepEqual(plan.map(b=>b.action), ['paid','reuse','create']);
    assert.equal(plan.reduce((sum,b)=>sum+b.collectCents,0),2*cents);
  });
}
test('同月重复、覆盖月有账或遇到退款均阻止提交', () => {
  const bill={ period:'202701',id:'1',paid:false,refunded:false,cents:15000 };
  assert.throws(()=>planParkingBills(['202701'],[],[bill,{...bill,id:'2'}],()=>15000));
  assert.throws(()=>planParkingBills(['202702'],['202701'],[bill],()=>15000));
  assert.throws(()=>planParkingBills(['202701'],[],[{...bill,refunded:true}],()=>15000));
});

test('精确到分，空费率或非整分不能进入收费', () => {
  assert.equal(parkingAmountCents('67.5000'), 6750);
  assert.equal(parkingAmountCents('150.0000'), 15000);
  assert.throws(()=>parkingAmountCents(null));
  assert.throws(()=>parkingAmountCents('67.5050'));
});
