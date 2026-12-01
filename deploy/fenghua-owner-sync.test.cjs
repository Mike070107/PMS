const assert = require('node:assert/strict');
const test = require('node:test');
const { changesFor } = require('./fenghua-owner-sync.cjs');

const owner = { name: '现场姓名', phone: '13900000001' };
const source = { identity: '1/2/3', name: 'MIS姓名', phones: ['13800000001'] };
test('首次基线、匹配身份变化和 MIS 未变均保留 PMS 的单独修改', () => {
  for (const old of [undefined, { ...source, identity: 'old' }, source])
    assert.deepEqual(changesFor(owner, old, source), {});
});
test('逐字段同步；源为空保留现场值，有效零差异不写', () => {
  assert.deepEqual(changesFor(owner, source, { ...source, name: '新姓名' }), { name: '新姓名' });
  assert.deepEqual(changesFor(owner, source, { ...source, phones: ['13800000002'] }), { phone: '13800000002' });
  assert.deepEqual(changesFor(owner, source, { ...source, name: '', phones: [] }), {});
  assert.deepEqual(changesFor(owner, source, { ...source, phones: [owner.phone, ...source.phones] }), {});
});
