const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
test('后台暂停、慢响应不叠加、恢复可见立即刷新、卸载不再请求', async () => {
  const document = Object.assign(new EventTarget(), { hidden: true });
  let tick, release, count = 0;
  const window = Object.assign(new EventTarget(), {
    setTimeout(fn) { tick = fn; return 1; }, clearTimeout() { tick = undefined; },
  });
  const exports = {};
  vm.runInNewContext(ts.transpile(fs.readFileSync(require.resolve('../src/lib/visible-polling.ts'), 'utf8'),
    {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}), { window, document, exports });
  const stop = exports.startVisiblePolling(() => new Promise(done => { count++; release = done; }), 15);
  assert.equal(count, 0);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('focus'));
  assert.equal(count, 1);
  assert.equal(tick, undefined);
  release();
  await new Promise(setImmediate);
  assert.equal(typeof tick, 'function');
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(tick, undefined);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(count, 2);
  stop();
  release();
  await new Promise(setImmediate);
  window.dispatchEvent(new Event('focus'));
  assert.equal(tick, undefined);
  assert.equal(count, 2);
});
