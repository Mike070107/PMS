const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '../src');
const source = file => fs.readFileSync(path.join(root, file), 'utf8');
const grants = (view = true, edit = false) => ({ pages: { business: { view, edit } }, communityIds: [22], scopeAll: false });
function harness(access, pathname = '/access-cards', states = {}) {
  let component = '', index = 0;
  const effects = [], requests = [], navigations = [], writes = [];
  const session = { token: 'synthetic', generation: 1, user: { name: '合成账号' }, access };
  const jsx = (type, props) => ({ type, props });
  const react = { Suspense: 'Suspense', lazy: f => ({ lazy: String(f) }), useState(v) { const i = index++; return [states[component]?.[i] ?? (typeof v === 'function' ? v() : v), value => writes.push({ component, index: i, value })]; }, useEffect: f => effects.push(f), useMemo: f => f(), useCallback: f => f, useRef: v => ({ current: v }) };
  const cache = {};
  function load(file) {
    if (cache[file]) return cache[file];
    const module = { exports: {} };
    vm.runInNewContext(ts.transpileModule(source(file).replaceAll('import.meta.env.BASE_URL', JSON.stringify('/')), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
      module, exports: module.exports, URLSearchParams, document: { documentElement: { dataset: {} }, addEventListener() {}, removeEventListener() {} }, sessionStorage: { getItem: () => null }, crypto: { randomUUID: () => 'synthetic-id' },
      window: { location: { pathname, origin: 'http://synthetic.invalid' }, setTimeout: () => 1, clearTimeout() {} },
      require(id) {
        if (id === '@pms/shared-types') return require('./shared-types-fixture.cjs');
        if (id === '@/components/access/card-workstations') return load('components/access/card-workstations.ts');
        if (id === '@/components/cashier/CardIssuance') return load('components/cashier/CardIssuance.tsx');
        if (id === 'react') return react;
        if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx };
        if (id === 'react-router-dom') return { useSearchParams: () => [new URLSearchParams(), () => {}], Route: 'Route', Routes: 'Routes', Navigate: 'Navigate', Outlet: 'Outlet', useLocation: () => ({ pathname }), useNavigate: () => p => navigations.push(p) };
        if (id === '@/lib/auth') return { useSession: () => session, auth: { getAccess: () => access, captureIdentity: () => ({ token: 'synthetic', generation: 1 }), isCurrent: () => true } };
        if (id === '@/lib/perm') return { can: (k, action) => !!access?.pages?.[k]?.[action] };
        if (id === '@/lib/access-card-status') return load('lib/access-card-status.ts');
        if (id === '@/lib/page-access') return load('lib/page-access.ts');
        if (id === '@/components/UiPreferencesProvider') return { useUiPreferences: () => ({ preferences: {}, update() {} }) };
        if (id === '@/lib/address-tree') return { useAddressTree: () => ({ communities: [] }) };
        if (id === '@/lib/parking-fields') return { groupByPlate: () => [], normPlate: x => x };
        if (id === '@pms/api-client') return { request: async o => { requests.push(o); return { accessCards: [] }; }, address: { tree: async () => [] }, accessCardIssuance: new Proxy({}, { get: (_, key) => async (...args) => { requests.push({ key, args }); return key === 'createParkingQuery' ? { id: 1, status: 'completed', rows: [] } : { agents: [], history: [] }; } }) };
        return { default: id, Loading: 'Loading', Btn: 'Btn', Card: 'Card', Sheet: 'Sheet', ErrorNote: 'ErrorNote', Toaster: 'Toaster', toast() {} };
      }
    });
    return cache[file] = module.exports;
  }
  return { load, render(file) { component = path.basename(file, '.tsx'); index = 0; const view=load(file).default(); return file.endsWith('/AccessCards.tsx') ? view.type(view.props) : view; }, effects, requests, navigations, writes };
}
function nodes(n) { if (Array.isArray(n)) return n.flatMap(nodes); if (!n || typeof n !== 'object') return []; return [n, ...nodes(n.props?.children), ...nodes(n.props?.element)]; }
function text(n) { if (Array.isArray(n)) return n.map(text).join(''); if (n == null || typeof n === 'boolean') return ''; return typeof n === 'object' ? text(n.props?.children) : String(n); }

test('access cards menu uses 门禁发卡 and a separate 设备管理 child at its own route', () => {
  const h = harness(grants(), '/access-cards', { Shell: [false, true, '门禁'] });
  const nav = h.load('components/Shell.tsx').NAV.find(n => n.key === 'access-cards');
  assert.equal(nav.name, '门禁发卡'); assert.equal(nav.group, '门禁管理');
  assert.equal(nav.to, '/access-cards');
  const devices = h.load('components/Shell.tsx').NAV.find(n => n.key === 'access-devices');
  assert.equal(devices.name, '设备管理'); assert.equal(devices.group, '门禁管理');
  assert.equal(devices.to, '/access-devices');
  const shell = h.render('components/Shell.tsx');
  const menu = nodes(shell).find(n => n.type === 'nav');
  const group = nodes(menu).find(n => n.type === 'button' && text(n) === '门禁管理');
  assert.ok(group); assert.equal(group.props['aria-expanded'], true);
  const link = nodes(menu).find(n => n.type === 'a' && n.props.href === '/access-cards');
  assert.equal(text(link), '门禁发卡'); assert.equal(link.props['aria-current'], 'page');
  const devicesLink = nodes(menu).find(n => n.type === 'a' && n.props.href === '/access-devices');
  assert.equal(text(devicesLink), '设备管理');
  const command = nodes(shell).find(n => n.props?.className === 'it' && text(n).includes('门禁发卡'));
  assert.ok(command); command.props.onClick(); assert.deepEqual(h.navigations, ['/access-cards']);
  const app = harness(grants(), '/access-cards', { App: [{ token: 'synthetic', generation: 1 }, false, 0] }).render('App.tsx');
  assert.ok(nodes(app).some(n => n.type === 'Route' && n.props.path === '/access-cards'));
  assert.ok(nodes(app).some(n => n.type === 'Route' && n.props.path === '/access-devices'));
});

test('existing business view permission is identical for direct route, sidebar and command search; edit or role name alone never grants view', () => {
  for (const access of [grants(), grants(false, true), { pages: {}, roleNames: ['管理员'] }, { pages: { 'access-cards': { view: true } } }]) {
    const allowed = !!access.pages.business?.view;
    const h = harness(access, '/access-cards', { Shell: [false, true, '门禁'] });
    assert.equal(h.load('lib/page-access.ts').canViewPath('/access-cards', access), allowed);
    const shell = h.render('components/Shell.tsx');
    assert.equal(nodes(shell).some(n => n.type === 'a' && n.props.href === '/access-cards'), allowed);
    assert.equal(nodes(shell).some(n => n.props?.className === 'it' && text(n).includes('门禁发卡')), allowed);
    const app = harness(access, '/access-cards', { App: [{ token: 'synthetic', generation: 1 }, false, 0] }).render('App.tsx');
    assert.equal(nodes(app).some(n => n.type === 'Route' && n.props.path === '/access-cards'), allowed);
  }
});

test('existing card page keeps scoped house selection and business edit guards for device actions', async () => {
  for (const edit of [false, true]) {
    const h = harness(grants(true, edit), '/access-cards', { AccessCards: [[{ id: 22 }, { id: 99 }], { houseId: 3, communityName: '合成小区' }] });
    const ui = h.render('pages/AccessCards.tsx');
    assert.match(text(ui), /门禁发卡/);
    const picker = nodes(ui).find(n => n.type === '@/components/HousePicker');
    assert.deepEqual(Array.from(picker.props.communities, c => c.id), [22]);
    const desk = nodes(ui).find(n => n.type === '@/components/access/CardDesk');
    assert.equal(desk.props.editable, edit);
    assert.doesNotMatch(text(ui), /开始发卡/);
    assert.equal(h.requests.some(r => r.key === 'createBatch'), false);
  }
  for (const edit of [false, true]) {
    const batch = { id: 5, items: [{ id: 6, icCardNo: 'synthetic', accessStatus: 'waiting_retry', legacySyncStatus: 'synced', cardStatus: 'card_completed' }] };
    const h = harness(grants(true, edit), '/access-cards', { AccessCards: [[], { houseId: 3 }, null, '', batch] });
    const ui = h.render('pages/AccessCards.tsx');
    const progress = nodes(ui).find(n => n.type?.name === 'CardIssuanceProgress');
    assert.equal(progress.props.id, batch.id);
    const row = nodes(progress.type(progress.props)).find(n => n.type?.name === 'CardResult');
    const retry = nodes(row.type(row.props)).find(n => n.type === 'button' && text(n).includes('重试下发'));
    assert.equal(!!retry && !retry.props.disabled, edit);
    if (retry) await retry.props.onClick();
    await Promise.resolve();
    assert.equal(h.requests.some(r => r.key === 'retryAccessUpload'), edit);
  }
});

test('issuance removes active-card block and its broad business search request', async () => {
  const h = harness(grants(true, true), '/access-cards', { AccessCards: [[], { houseId: 3, communityId: 22, buildingNo: '6', roomNo: '502' }] });
  const ui = h.render('pages/AccessCards.tsx');
  assert.doesNotMatch(text(ui), /在用门禁卡|这一户还没有在用门禁卡/);
  for (const effect of h.effects) effect();
  await Promise.resolve();
  assert.equal(h.requests.some(r => r.url === '/business/search'), false);
  assert.doesNotMatch(source('pages/AccessCards.tsx'), /interface CardRow|setCards|loadHouse/);
});

test('vehicle search never requests access cards and contains no access-card tab, state or shortcut', async () => {
  const h = harness(grants(), '/vehicles', { Vehicles: [null, '沪ATEST1'] });
  const ui = h.render('pages/Vehicles.tsx');
  assert.doesNotMatch(text(ui), /门禁/);
  const field = nodes(ui).find(n => n.type === '@/components/AddressSearch');
  const search = field.props.renderSubmit(() => field.props.onChange(field.props.value));
  assert.equal(text(search), '查询');
  assert.ok(search); await search.props.onClick(); await Promise.resolve();
  assert.ok(h.requests.some(r => r.key === 'createParkingQuery'));
  assert.equal(h.requests.some(r => r.url === '/business/search'), false);
  assert.doesNotMatch(source('pages/Vehicles.tsx'), /interface AccessCard|loadCards|setCards|cardErr|setTab|serviceType: 'access_card'|\/access-cards|门禁/);
});

test('access card record empty fields: upgrade hint only for fieldsIncomplete rows, hide swipe, entrance and status columns', () => {
  const h = harness(grants(true, true));
  const page = h.render('pages/AccessCards.tsx');
  assert.doesNotMatch(text(page), /最后刷卡时间|出入口/);
  const { CardRecordsTable } = h.load('pages/AccessCards.tsx');
  assert.equal(typeof CardRecordsTable, 'function');
  const record = (id, fieldsIncomplete) => ({ id, roomLabel: '198/6/502', displayNo: id, hidden: false, status: '在用', personCreatedAt: null, issuedAt: null, lastSwipeAt: null, lastDevice: null, fieldsIncomplete });
  const ui = CardRecordsTable({
    rows: [record(1, false), record(2, true)],
    canEdit: false, cardDetails: {}, applyBusyIds: {}, applyState: {}, onApply() {}, onGrant() {},
  });
  const all = nodes(ui);
  const headers = all.filter(node => node.type === 'th');
  assert.deepEqual(headers.map(text), ['序号','编号','房号','人事资料添加时间','IC卡号','WG卡号','发卡时间','操作']);
  const personHeader = headers.find(node => text(node) === '人事资料添加时间');
  assert.ok(personHeader && personHeader.props.title.includes('现场助手'), '人事资料添加时间列头 title 应说明助手回传');
  const trs = all.filter(node => node.props && node.props['data-card-id'] !== undefined);
  assert.equal(trs.length, 2);
  const emptyCells = tr => nodes(tr).filter(node => node.props && node.props['data-empty-field']);
  const complete = emptyCells(trs.find(tr => tr.props['data-card-id'] === 1));
  assert.equal(complete.length, 1);
  for (const cell of complete) {
    assert.equal(text(cell), '—', 'fieldsIncomplete=false 的空字段应显示 —');
    const field = cell.props['data-empty-field'];
    assert.equal(field, 'personCreatedAt');
    assert.ok(cell.props.title.includes('人事资料'), '人事资料添加时间为空应说明 .80 无人事资料记录：' + cell.props.title);
  }
  const incomplete = emptyCells(trs.find(tr => tr.props['data-card-id'] === 2));
  assert.equal(incomplete.length, 1);
  for (const cell of incomplete) {
    assert.ok(text(cell).includes('需升级现场助手（.80）'), 'fieldsIncomplete=true 的空字段应提示升级');
    assert.equal(cell.props['data-upgrade-hint'], 'true');
  }
});

test('查实卡复用记录行，点击行读取详情，操作按钮独立响应', async () => {
  const h = harness(grants(true,true));
  const desk = nodes(h.render('pages/AccessCards.tsx')).find(n=>n.props?.renderRecord);
  const data = {id:111, icCardNo:'7070EE94', roomLabel:'228/26/1103/10', communityId:22};
  const table = desk.props.renderRecord(data);
  const ui = table.type(table.props);
  assert.match(text(ui), /添加到二期门禁系统/);
  assert.match(text(ui), /授权楼栋/);
  const row = nodes(ui).find(n=>n.props?.['data-card-id']===111);
  row.props.onClick();
  assert.ok(h.requests.some(r=>r.url==='/access-card-issuance/cards/111'));
  const expanded = table.type({...table.props,expandedId:111,cardDetails:{111:{latestTasks:[]}}});
  const log = nodes(expanded).find(n=>n.props?.detail?.latestTasks);
  assert.ok(log);
  assert.match(text(log.type(log.props)), /操作日志/);
  assert.equal(nodes(expanded).find(n=>n.props?.colSpan).props.colSpan,8);
});
