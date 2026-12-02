import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { misParkingPeriod } from './mis-parking-period';

test('首车年度满减仅收最后十个月', () => {
  const period = misParkingPeriod('202701', 12, { kind: 'ordinary', firstCar: true });
  assert.equal(period.chargeMonths[0], '202703');
  assert.equal(period.chargeMonths.length, 10);
  assert.equal(period.endDate, '2027-12-31');
});

test('已审批特批从末月倒排七个月，覆盖月份仅用于PMS', () => {
  const period = misParkingPeriod('202701', 12, { kind: 'approved', paidMonths: 7 });
  assert.deepEqual(period.coveredMonths, ['202701','202702','202703','202704','202705']);
  assert.equal(period.chargeMonths[0], '202706');
  assert.equal(period.endDate, '2027-12-31');
});

test('普通跨年和闰年月底', () => {
  const period = misParkingPeriod('202312', 3, { kind: 'ordinary', firstCar: false });
  assert.deepEqual(period.chargeMonths, ['202312', '202401', '202402']);
  assert.equal(period.endDate, '2024-02-29');
});

test('本次补缴一月时旧停车系统覆盖较晚的原有效期', async () => {
  const { planLocalRenewal } = await import('../business/business-execution.util');
  const { endDate } = misParkingPeriod('202701', 1, { kind: 'ordinary', firstCar: false });
  assert.equal(endDate, '2027-01-31');
  assert.equal(planLocalRenewal({ previousEndDate: '2027-12-31', targetEndDate: endDate }).action, 'renew');
});

for (const [start, expectedMonths, end] of [
  ['202612', ['202612', '202701'], '2027-01-31'],
  ['202701', ['202701', '202702'], '2027-02-28'],
  ['202801', ['202801', '202802'], '2028-02-29'],
] as const) {
  test(start + ' 起续两个月，含起始月，截止 ' + end, () => {
    const period = misParkingPeriod(start, 2, { kind: 'ordinary', firstCar: false });
    assert.deepEqual(period.chargeMonths, expectedMonths);
    assert.equal(period.endDate, end);
  });
}
