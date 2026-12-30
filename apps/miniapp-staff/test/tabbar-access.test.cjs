const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const apiRequire = createRequire(path.resolve(__dirname, '../../api/package.json'));
const ts = apiRequire('typescript');

function fixture() {
  const cache = new Map();
  const storage = new Map();
  let definition;
  const navigations = [];
  const wx = {
    navigateTo: options => navigations.push({ method: 'navigateTo', ...options }),
    switchTab: options => navigations.push({ method: 'switchTab', ...options }),
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key),
  };
  function load(relative) {
    const filename = path.resolve(__dirname, relative);
    if (cache.has(filename)) return cache.get(filename);
    const exports = {};
    cache.set(filename, exports);
    const code = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    vm.runInNewContext(code, {
      exports, wx, console,
      Component: value => { definition = value; },
      require: name => {
        if (name === '@pms/shared-types') return load('../../../packages/shared-types/src/pages.ts');
        if (name === '@pms/api-client') return { auth: {} };
        if (name.endsWith('/unread')) return { topUpQuietly() {} };
        if (name.startsWith('.')) return load(path.relative(__dirname, path.resolve(path.dirname(filename), name + '.ts')));
        throw new Error('Unexpected runtime dependency: ' + name);
      },
    }, { filename });
    return exports;
  }
  const pages = load('../../../packages/shared-types/src/pages.ts');
  const roles = load('../miniprogram/utils/roles.ts');
  const tabbar = load('../miniprogram/utils/tabbar.ts');
  load('../miniprogram/custom-tab-bar/index.ts');
  const component = { data: { ...definition.data }, setData(change) { Object.assign(this.data, change); } };
  for (const [name, method] of Object.entries(definition.methods)) component[name] = method.bind(component);
  const remember = permissions => {
    tabbar.rememberAccess({ getTabBar: () => component }, permissions);
    return tabbar.readCachedAccess();
  };
  return { pages, roles, tabbar, component, storage, remember, navigations, session: load('../miniprogram/utils/session.ts') };
}

test('服务端已授予抄表：刷新旧缓存后权限保留，从更多进入而非底部入口', () => {
  const f = fixture();
  f.storage.set('pms.staff.pages', { 'app:pool': true });
  const access = f.remember({ 'app:pool': { view: true }, 'app:meters': { view: true } });
  assert.equal(access.pages['app:meters'], true);
  assert.equal(f.roles.canSeeTab('meters', access), true);
  assert.equal(f.component.data.tabs.some(tab => tab.key === 'meters'), false);
  assert.equal(f.component.data.tabs.some(tab => tab.key === 'more'), true);
});

test('员工权限缓存与共用注册表完整一致，包含仅有抄表权限的账号', () => {
  const f = fixture();
  assert.deepEqual([...f.tabbar.STAFF_APP_PAGE_KEYS].sort(), [...f.pages.STAFF_APP_PAGE_KEYS].sort());
  const access = f.remember({ 'app:meters': { view: true } });
  assert.equal(f.roles.hasPmsAppAccess(access.pages), true);
  assert.deepEqual(Array.from(f.component.data.tabs, tab => tab.key), ['more', 'me']);
  const session = f.session.buildSession({ access: { pages: { 'app:meters': { view: true, edit: true } } } });
  assert.equal(session.hasPmsAppAccess, true);
  assert.equal(session.canSeeMeters, true);
  assert.equal(session.canSubmitReading, true);
});

test('逐项单独授权：派单、在手、养护、库存、各类审批、收费入口完整保留', () => {
  const grants = {
    'app:dispatch': 'dispatch', 'app:pool': 'pool', 'app:my-repairs': 'pool',
    'app:my-orders': 'mine', 'app:maintenance-sign': 'more', 'app:maintenance-inspect': 'more',
    'app:inventory': 'materials', 'app:materials': 'materials', 'app:stocktakes': 'materials',
    'app:approve-manager': 'approvals', 'app:approve-purchase-manager': 'approvals',
    'app:approve-business-manager': 'approvals', 'app:approve-purchaser': 'approvals',
    'app:family-car-approve': 'approvals', 'app:apartment-cashier': 'cashier',
  };
  const f = fixture();
  for (const [key, tab] of Object.entries(grants)) {
    f.remember({ [key]: { view: true } });
    assert.equal(f.component.data.tabs.some(item => item.key === tab), true, key);
  }
  const session = f.session.buildSession({ access: { pages: { 'app:order-rollback': { view: true }, 'app:order-void': { view: true } } } });
  assert.equal(session.hasPmsAppAccess, true);
  assert.equal(session.canRollback, true);
  assert.equal(session.canVoid, true);
});

test('所有底部入口都能通过服务端授权→缓存→组件显示，原生路由均已注册', () => {
  const f = fixture();
  f.remember(Object.fromEntries(f.pages.STAFF_APP_PAGE_KEYS.map(key => [key, { view: true }])));
  const keys = Array.from(f.component.data.tabs, tab => tab.key);
  assert.deepEqual(keys, ['dispatch', 'pool', 'mine', 'materials', 'approvals', 'cashier', 'more', 'me']);
  const app = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../miniprogram/app.json'), 'utf8'));
  for (const tab of f.component.data.tabs) assert.ok(app.pages.includes(tab.pagePath.slice(1).split('?')[0]), tab.key);
  const metersRoute = 'pages/meters/meters';
  assert.ok(app.pages.includes(metersRoute));
  assert.equal(app.tabBar.list.some(tab => tab.pagePath === metersRoute), false);
  assert.equal(app.tabBar.list.some(tab => /approvals/.test(tab.pagePath)), false);
});

test('审批底栏用显式审批模式入栈；养护待办角标移到更多而不丢失', () => {
  const f = fixture();
  f.remember({ 'app:approve-manager': { view: true }, 'app:maintenance-sign': { view: true } });
  f.tabbar.rememberApprovalMode('maintenance');
  const approvalIndex = f.component.data.tabs.findIndex(tab => tab.key === 'approvals');
  f.component.onTap({ currentTarget: { dataset: { index: approvalIndex } } });
  assert.deepEqual(f.navigations[0], { method: 'navigateTo', url: '/pages/approvals/approvals?mode=approvals' });
  assert.equal(f.tabbar.cachedApprovalMode(), 'approvals');
  const moreIndex = f.component.data.tabs.findIndex(tab => tab.key === 'more');
  f.component.setBadge('maintenance', 7);
  assert.equal(f.component.data[`tabs[${moreIndex}].badge`], '7');
  f.component.setBadge('maintenance', 120);
  assert.equal(f.component.data[`tabs[${moreIndex}].badge`], '99+');
});

test('无抄表授权不显示；撤销授权清旧缓存；外部应用专用账号仍无 PMS 入口', () => {
  const f = fixture();
  f.remember({ 'app:meters': { view: true } });
  f.remember({ 'app:pool': { view: true }, 'app:meters': { view: false } });
  assert.equal(f.component.data.tabs.some(tab => tab.key === 'meters'), false);
  const access = f.remember({ 'app:external-app': { view: true } });
  assert.equal(f.roles.hasPmsAppAccess(access.pages), false);
  assert.equal(f.component.data.tabs.length, 0);
});

test('全权限底栏至多五项，展开后每项仅出现一次，收起仍提示待办', () => {
  const f = fixture();
  f.remember(Object.fromEntries(f.pages.STAFF_APP_PAGE_KEYS.map(key => [key, { view: true }])));
  const c = f.component;
  assert.equal(c.data.primary.length, 5);
  assert.equal(c.data.primary[4].key, 'me');
  const items = [...c.data.primary.filter(i => i.key !== 'menu'), ...c.data.overflow];
  assert.deepEqual(items.map(i => i.key).sort(), Array.from(c.data.tabs, t => t.key).sort());
  for (const i of items) assert.equal(c.data.tabs[i.index].key, i.key);
  c.setBadge('maintenance', 122);
  assert.equal(c.data.primary.find(i => i.key === 'menu').dot, true);
  assert.equal(c.data.overflow.find(i => i.key === 'more').badge, '99+');
  c.toggleMenu();
  assert.equal(c.data.menuOpen, true);
  c.onTap({ currentTarget: { dataset: { index: c.data.overflow.find(i => i.key === 'cashier').index } } });
  assert.equal(c.data.menuOpen, false);
  assert.equal(f.navigations[0].url, '/pages/apartment-cashier/apartment-cashier');
  c.setActive('cashier');
  assert.ok(c.data.primary.find(i => i.key === 'menu').active);
  c.toggleMenu();
  c.setHidden(true);
  assert.equal(c.data.menuOpen, false);
  c.setHidden(false);
  c.toggleMenu();
  f.remember({ 'app:my-repairs': { view: true } });
  assert.equal(c.data.menuOpen, false);
  assert.equal(c.data.overflow.length, 0);
  assert.equal(c.data.primary[0].label, '我的报修');
});

test('不同岗位组合下所有授权项可达，更多菜单不会重复或漏掉入口', () => {
  const f = fixture();
  const grants = ['dispatch', 'pool', 'my-orders', 'materials', 'approve-manager', 'apartment-cashier', 'meters'];
  for (let mask = 0; mask < 2 ** grants.length; mask++) {
    f.remember(Object.fromEntries(grants.flatMap((name, i) => mask & (1 << i) ? [['app:' + name, { view: true }]] : [])));
    const { primary, overflow, tabs } = f.component.data;
    assert.equal(primary.length, Math.min(tabs.length, 5));
    assert.equal(primary.some(i => i.key === 'menu'), tabs.length > 5);
    const all = [...primary.filter(i => i.key !== 'menu'), ...overflow];
    assert.deepEqual(all.map(i => i.key).sort(), Array.from(tabs, t => t.key).sort());
    for (const i of all) assert.equal(tabs[i.index].key, i.key);
  }
});

test('更多功能直接打开抄表，保持底栏原位，撤权或未取得权限时不跳转', () => {
  const f = fixture();
  const c = f.component;
  const grants = Object.fromEntries(f.pages.STAFF_APP_PAGE_KEYS.map(key => [key, { view: true }]));
  assert.equal(c.data.canSeeMeters, false);
  f.remember(grants);
  assert.equal(c.data.canSeeMeters, true);
  const keys = c.data.primary.map(item => item.key);
  c.toggleMenu();
  c.onOpenMeters();
  assert.equal(c.data.menuOpen, false);
  assert.equal(f.navigations.length, 1);
  assert.equal(f.navigations[0].method, 'navigateTo');
  assert.equal(f.navigations[0].url, '/pages/meters/meters');
  c.toggleMenu();
  f.remember({ ...grants, 'app:meters': { view: false } });
  assert.equal(c.data.canSeeMeters, false);
  assert.deepEqual(c.data.primary.map(item => item.key), keys);
  c.onOpenMeters();
  assert.equal(f.navigations.length, 1);
  const template = fs.readFileSync(path.join(__dirname, '../miniprogram/custom-tab-bar/index.wxml'), 'utf8');
  const tray = template.slice(template.indexOf('更多功能'), template.indexOf('<view class="tabbar">'));
  assert.match(tray, /wx:if="{{canSeeMeters}}"[^>]*bindtap="onOpenMeters"/);
  assert.match(tray, /<text>抄表<\/text>/);
});
