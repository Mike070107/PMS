const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function fixture() {
  let config;
  const requests = [], urls = [];
  const meters = {
    list: query => new Promise(resolve => requests.push({ query, resolve })),
    summary: async () => ({ meters: { active: 4, due: 1 }, charges: { outstanding: 100 } }),
  };
  const code = ts.transpileModule(fs.readFileSync(__dirname + '/../miniprogram/pages/meters/meters.ts', 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  vm.runInNewContext(code, {
    exports: {}, Page: page => config = page, wx: { navigateTo: ({url}) => urls.push(url) },
    require: () => ({ meters, getSession: async () => ({canSeeMeters: true, canSubmitReading: true}) }),
  });
  config.setData = patch => Object.assign(config.data, patch);
  return { page: config, requests, urls };
}

test('未抄清单清除旧筛选，慢请求不覆盖新清单，翻页沿用已提交的搜索', async () => {
  const { page, requests } = fixture();
  Object.assign(page.data, { type: 'water', keyword: 'W', appliedKeyword: 'W' });
  const pending = page.load();
  await new Promise(setImmediate);
  page.onDueList();
  await new Promise(setImmediate);
  const next = requests[1];
  assert.equal(next.query.due, true);
  assert.equal(next.query.meterType, undefined);
  assert.equal(next.query.keyword, undefined);
  assert.equal(next.query.pageSize, 10);
  next.resolve({rows: [{id: 2, unpaidCents: 0}], total: 12});
  await new Promise(setImmediate);
  requests[0].resolve({rows: [], total: 0});
  await pending;
  assert.equal(page.data.rows[0].id, 2);
  assert.equal(page.data.coverage, 75);
  page.onKeyword({ detail: {value: '未搜索'} });
  page.onReachBottom();
  await new Promise(setImmediate);
  assert.equal(requests[2].query.keyword, undefined);
  assert.equal(requests[2].query.page, 2);
  requests[2].resolve({rows: [], total: 1});
});

test('扫码按权限和启停状态打开档案或抄表', () => {
  const { page, urls } = fixture();
  page.openScanned({id: 1, status: 'active'});
  page.data.canSubmit = true;
  page.openScanned({id: 2, status: 'inactive'});
  page.openScanned({id: 3, status: 'active'});
  assert.deepEqual(urls, ['/pages/meter-detail/meter-detail?id=1', '/pages/meter-detail/meter-detail?id=2', '/pages/meter-read/meter-read?id=3']);
});

test('日常列表只查启用表，停用档案可查；未抄和重置恢复启用范围', async () => {
  const { page, requests } = fixture();
  async function check(run, status, due = false) {
    const index = requests.length;
    run();
    await new Promise(setImmediate);
    const { query, resolve } = requests[index];
    assert.equal(query.status, status);
    assert.equal(query.due, due);
    assert.equal(query.page, 1);
    resolve({ rows: [], total: 0 });
    await new Promise(setImmediate);
  }
  await check(() => page.onShow(), 'active');
  const choose = scope => page.onScope({currentTarget: {dataset: {scope}}});
  await check(() => choose('disabled'), 'disabled');
  await check(() => page.onSearch(), 'disabled');
  await check(() => page.onDueList(), 'active', true);
  await check(() => choose('all'), undefined);
  await check(() => page.onClearKeyword(), 'active');
});
