const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const app = path.resolve(__dirname, '..');
const esbuild = createRequire(require.resolve('vite/package.json'))('esbuild');
const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const evidenceDir = process.env.ACCESS_EVIDENCE_DIR || path.resolve(app, '../../outputs/omission-release-20261117/access-status-browser');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const DOOR_MESSAGE = '当前小区控制器回执来自上次检查，可点「重新检查在线状态」刷新。';
const LABELS = {
  cardWrite: '写卡工作站未接入',
  legacy: '.80 捷顺库在线',
  access: '.88 门禁网关在线',
};

function buildFixture() {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const build = esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'access-status-browser.tsx')],
    bundle: true,
    format: 'iife',
    jsx: 'automatic',
    write: false,
    outfile: path.join(evidenceDir, 'fixture.js'),
    alias: {
      '@/lib/auth': path.join(__dirname, 'access-status-browser-auth.ts'),
      '@/lib/perm': path.join(__dirname, 'access-status-browser-auth.ts'),
      '@': path.join(app, 'src'),
      '@pms/api-client': path.join(__dirname, 'access-status-browser-api.ts'),
      '@pms/shared-types': path.join(app, '../../packages/shared-types/src/index.ts'),
    },
    define: {
      'process.env.NODE_ENV': '"development"',
      'import.meta.env.VITE_LEGACY_BASE': '""',
      'import.meta.env.BASE_URL': '"/"',
    },
  });
  for (const file of build.outputFiles) fs.writeFileSync(file.path, file.contents);
  fs.writeFileSync(
    path.join(evidenceDir, 'fixture.html'),
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<link rel="stylesheet" href="fixture.css"><div id="root"></div><script src="fixture.js"></script>',
  );
}

/** 起静态服务 + 无头 Chrome，把 CDP 辅助函数交给用例；结束后一律关闭。 */
async function withPage(run, query = '') {
  buildFixture();
  const server = http.createServer((request, response) => {
    const name = request.url.split('?')[0].slice(1);
    if (!['fixture.html', 'fixture.css', 'fixture.js'].includes(name)) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.setHeader('Content-Type', name.endsWith('js') ? 'text/javascript' : name.endsWith('css') ? 'text/css' : 'text/html;charset=utf-8');
    response.end(fs.readFileSync(path.join(evidenceDir, name)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/fixture.html${query}`;
  const profile = path.join(evidenceDir, 'chrome-' + Date.now() + '-' + Math.random().toString(16).slice(2));
  const child = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', url], { stdio: 'ignore' });
  let socket;
  try {
    // Chrome 刚写出 DevToolsActivePort 时文件可能仍被占用（EBUSY），重试到能读出端口为止。
    const portFile = path.join(profile, 'DevToolsActivePort');
    let port = 0;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        const parsed = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0].trim());
        if (Number.isInteger(parsed) && parsed > 0) { port = parsed; break; }
      } catch { /* 文件还没写完/被锁，稍后重试 */ }
      await pause(100);
    }
    assert.ok(port > 0, 'Chrome 没有暴露 DevTools 端口');
    let tabs;
    for (let attempt = 0; attempt < 150; attempt += 1) {
      tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      if (tabs.find((tab) => tab.url === url)) break;
      await pause(100);
    }
    const tab = tabs.find((item) => item.url === url);
    assert.ok(tab, 'Chrome 没有打开合成夹具页面');
    socket = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((resolve) => socket.addEventListener('open', resolve, { once: true }));

    let nextId = 0;
    const pending = new Map();
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    });
    const call = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => reject(Error(method + ' 超时')), 15000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        message.error ? reject(Error(JSON.stringify(message.error))) : resolve(message.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
    const js = async (expression) => {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      assert.ok(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const waitFor = async (expression, label, timeout = 15000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (await js(expression)) return;
        await pause(80);
      }
      assert.fail('等待超时：' + label);
    };
    const dispatchClick = async (point) => {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await call('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
      }
      await pause(220);
    };
    const click = async (selector) => {
      const point = await js(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        if (!element) throw Error('missing ' + ${JSON.stringify(selector)});
        element.scrollIntoView({ block: 'center', behavior: 'instant' });
        const rect = element.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      })()`);
      await dispatchClick(point);
    };
    const clickText = async (selector, needle) => {
      const point = await js(`(() => {
        const element = [...document.querySelectorAll(${JSON.stringify(selector)})]
          .find((item) => item.textContent.replace(/\\s/g, '').includes(${JSON.stringify(needle.replace(/\s/g, ''))}));
        if (!element) throw Error('missing ' + ${JSON.stringify(needle)});
        element.scrollIntoView({ block: 'center', behavior: 'instant' });
        const rect = element.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      })()`);
      await dispatchClick(point);
    };
    const screenshot = async (name) => {
      const shot = await call('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(evidenceDir, name), Buffer.from(shot.data, 'base64'));
    };
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
    await waitFor("!!document.getElementById('show-devices')", '隔离应用首次挂载', 45000);
    await run({ js, call, click, clickText, waitFor, screenshot });
  } finally {
    socket?.close();
    child.kill();
    await new Promise((resolve) => server.close(resolve));
  }
}

/** 通过真实 Cascader 选一户：一期 198 弄 6 号 502；选完后发卡历史才会渲染。 */
async function pickHouse({ click, clickText, waitFor }) {
  await waitFor("!!document.querySelector('.findBar .ant-select-selector')", '房号选择器');
  await click('.findBar .ant-select-selector');
  await waitFor("!!document.querySelector('.ant-cascader-menu')", '地址下拉');
  await clickText('.ant-cascader-menu:nth-child(1) .ant-cascader-menu-item', '枫桦景苑一期');
  await waitFor("document.querySelectorAll('.ant-cascader-menu').length >= 2", '楼栋列');
  await clickText('.ant-cascader-menu:nth-child(2) .ant-cascader-menu-item', '6号楼');
  await waitFor("document.querySelectorAll('.ant-cascader-menu').length >= 3", '室号列');
  await clickText('.ant-cascader-menu:nth-child(3) .ant-cascader-menu-item', '502');
  await waitFor("!!document.querySelector('[data-testid=history-block] .ac-history-table') && document.querySelectorAll('[data-testid=history-block] tbody tr[data-card-id]').length >= 1", '发卡历史');
}

test('助手在线且读卡器已识别时指出发卡模板未就绪', async () => {
  await withPage(async ({js,waitFor,click,clickText}) => {
    await waitFor("!!document.getElementById('show-devices')",'设备管理入口');
    await js("window.__readerWithoutProfile=true;document.getElementById('show-devices').click()");
    await waitFor("!!document.querySelector('.door-panel')",'切换设备页');
    await js("document.getElementById('show-cards').click()");
    await waitFor("[...document.querySelectorAll('.ph .act .tag')].some(el=>el.textContent.includes('发卡模板未就绪'))",'显示工作站已连接和缺少的写卡条件');
    await pickHouse({js,waitFor,click,clickText});
    await waitFor("document.querySelector('[aria-label=写卡工作站] option:disabled')?.textContent.includes('已绑定电脑 · 请升级助手')",'查卡也标明旧版工作站');
    assert.equal(await js("document.querySelector('[aria-label=写卡工作站]').value"),'');
  });
});

test('门禁发卡页能力分项 + 设备管理独立页（控制器/在线/无二期小区不误报离线）', { timeout: 120000 }, async () => {
  await withPage(async ({ js, call, click, waitFor, screenshot }) => {
    await waitFor("!!document.querySelector('.findBar')", '门禁发卡页挂载');
    assert.equal(await js("document.querySelector('h1')?.textContent.trim()"), '门禁发卡');
    await waitFor("document.querySelectorAll('.ph .act .tag').length >= 3", 'readiness 能力标签');
    const tags = await js("[...document.querySelectorAll('.ph .act .tag')].map((item) => item.textContent.trim())");
    assert.ok(tags.includes(LABELS.cardWrite), '缺少写卡工作站未接入：' + JSON.stringify(tags));
    assert.ok(tags.includes(LABELS.legacy), '缺少 .80 捷顺库在线：' + JSON.stringify(tags));
    assert.ok(tags.includes(LABELS.access), '缺少 .88 门禁网关在线：' + JSON.stringify(tags));
    assert.equal(await js("!!document.querySelector('.door-panel')"), false, '门禁发卡页不再包含远程门禁/设备面板');
    await screenshot('access-cards-1280.png');

    // 设备管理独立页：默认二期小区、助手在线、控制器列表与开门按钮。
    await js("document.getElementById('show-devices').click()");
    await waitFor("!!document.querySelector('.door-panel')", '设备管理页挂载');
    assert.equal(await js("document.querySelector('h1')?.textContent.trim()"), '设备管理');
    await waitFor("document.querySelector('.door-panel select')?.value === '2'", '设备默认二期小区');
    assert.equal(await js("document.querySelector('.door-panel select')?.selectedOptions?.[0]?.textContent"), '枫桦景苑二期');
    await waitFor("document.querySelector('.door-panel')?.textContent.includes('助手在线')", '设备助手在线');
    const doorText = await js("document.querySelector('.door-panel').textContent");
    assert.ok(!doorText.includes('助手离线'), 'agentOnline:true 时不得显示助手离线');
    assert.ok(doorText.includes(DOOR_MESSAGE), 'data.message 应作为说明显示');
    i18n: {
      // 控制器列表与操作按钮来自设备管理
      assert.equal(await js("document.querySelectorAll('.door-table tbody tr').length"), 2);
      assert.ok(doorText.includes('6号大门') && doorText.includes('7号大门'));
      assert.ok(doorText.includes('立即开门') && doorText.includes('常开'));
    }
    const calls = await js('window.__calls');
    const doorCalls = calls.filter((item) => item.url === '/access-card-issuance/door/controllers');
    assert.ok(doorCalls.length > 0);
    assert.equal(Number(doorCalls[0].query?.communityId), 2, '设备管理首次请求必须用二期小区 communityId=2');
    await screenshot('access-devices-1280.png');
    await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: false });
    await pause(400);
    assert.ok(await js('document.documentElement.scrollWidth <= innerWidth + 1'), '设备管理 390 出现横向溢出');
    await screenshot('access-devices-390.png');
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
    await pause(300);

    // 没有二期小区：明确提示，不渲染助手离线，也不再请求控制器列表。
    const doorCallCount = doorCalls.length;
    await js("document.getElementById('scenario-nodoor').click()");
    await waitFor("document.body.textContent.includes('当前范围内没有二期联网门禁小区')", '无二期小区提示');
    await pause(400);
    const bodyText = await js('document.body.textContent');
    assert.ok(!bodyText.includes('助手离线'), '没有二期小区时不得显示助手离线');
    assert.equal(
      (await js('window.__calls')).filter((item) => item.url === '/access-card-issuance/door/controllers').length,
      doorCallCount,
      '没有二期小区时不应再请求控制器列表',
    );
    await screenshot('access-devices-no-door-scope.png');
  });
});

test('最近 30 笔：进页即显示、10 条/页、添加到二期门禁系统无需确认、授权楼栋来自 grant-options', { timeout: 120000 }, async () => {
  await withPage(async ({ js, call, click, waitFor, screenshot }) => {
    await waitFor("!!document.querySelector('.findBar')", '门禁发卡页挂载');
    // 不选房也应显示最近 30 笔区块；默认折叠，展开后才加载 recent。
    assert.ok(await js("!!document.querySelector('[data-testid=recent-block]')"), '最近 30 笔不做选房前置');
    assert.equal(await js("window.__calls.filter((item) => item.url === '/access-card-issuance/cards/recent').length"), 0, '默认折叠不请求 recent');
    await js("document.querySelector('[data-testid=recent-toggle]').click()");
    await waitFor("!!document.querySelector('[data-testid=recent-block] tbody tr[data-card-id]') || document.body.textContent.includes('助手回传中…')", '展开后加载最近记录');
    await waitFor("document.body.textContent.includes('助手回传中…')", 'pending 提示', 5000);
    let bodyText = await js('document.body.textContent');
    assert.ok(bodyText.includes('OLD00001'), 'pending 时应先显示旧行');
    assert.ok(!bodyText.includes('暂无最近做卡记录'), 'pending 时不得显示暂无记录');
    // 接口级 fieldsIncomplete=true（旧助手快照）：pending 旧行的空字段仍要提示升级。
    assert.ok(bodyText.includes('需升级现场助手（.80）'), '接口级 fieldsIncomplete=true 时旧行空字段应提示升级');
    assert.equal(await js("document.querySelector('[data-testid=swipe-source-note]')"), null);

    await screenshot('access-recent-pending.png');

    // ready 30 条：第 1 页 10 条、序号 1..10；分页到第 2/3 页。
    await waitFor("document.querySelectorAll('[data-testid=recent-block] tbody tr[data-card-id]').length === 10", 'ready 第 1 页 10 行', 9000);
    bodyText = await js('document.body.textContent');
    assert.ok(bodyText.includes('NEWA0001') && bodyText.includes('NEWA0010'), '第 1 页应显示最新 10 条');
    assert.ok(!bodyText.includes('OLD00001'), 'ready 后旧行应被替换');
    assert.ok(!bodyText.includes('暂无最近做卡记录'));
    assert.deepEqual(
      await js("[...document.querySelectorAll('[data-testid=recent-block] tbody tr[data-card-id]')].map((row) => row.children[0].textContent.trim().replace(/[▸▾]/g, ''))"),
      ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
      '最近记录第 1 页序号 1..10',
    );
    assert.ok((await js("document.querySelector('[data-testid=recent-pager]').textContent")).includes('共 30 条'));
    assert.deepEqual(
      await js("[...document.querySelectorAll('[data-testid=recent-block] thead th')].map((th) => th.textContent.trim())"),
      ['序号', '编号', '房号', '人事资料添加时间', 'IC卡号', 'WG卡号', '发卡时间', '操作'],
      '最近记录 8 列与发卡历史一致',
    );
    // 只有人事资料缺失且 fieldsIncomplete 才提示升级。
    const recentCells = async (id) => js(`[...document.querySelectorAll('[data-testid=recent-block] tbody tr[data-card-id="${id}"] td')].map((td) => ({ text: td.textContent.trim(), title: td.querySelector('[title]')?.getAttribute('title') || '', upgrade: !!td.querySelector('[data-upgrade-hint]') }))`);
    const swipeRow = await recentCells(1);
    assert.equal(swipeRow.length, 8);

    const incompleteRow = await recentCells(2);

    assert.ok(incompleteRow[3].upgrade, '行级 fieldsIncomplete=true 时人事资料添加时间为空也应提示升级');
    const noRecordRow = await recentCells(3);

    assert.ok(!noRecordRow.some((cell) => cell.text.includes('需升级现场助手')), '字段已回传时无刷卡记录不得提示升级');
    await screenshot('access-recent-fields.png');
    await js("(() => { const buttons = [...document.querySelectorAll('[data-testid=recent-pager] button')]; buttons.find((b) => b.textContent.trim() === '2').click(); })()");
    await waitFor("document.querySelector('[data-testid=recent-block] tbody tr[data-card-id] td')?.textContent.trim().startsWith('11')", '最近记录第 2 页');
    assert.ok((await js('document.body.textContent')).includes('NEWA0011'));
    await screenshot('access-recent-page2.png');
    await js("(() => { const buttons = [...document.querySelectorAll('[data-testid=recent-pager] button')]; buttons.find((b) => b.textContent.trim() === '1').click(); })()");
    await waitFor("document.querySelector('[data-testid=recent-block] tbody tr[data-card-id] td')?.textContent.trim().startsWith('1')", '回到最近记录第 1 页');

    // 添加到二期门禁系统：无二次确认、直接 POST 正确 URL、成功按钮变绿不可点。
    const beforeApply = (await js('window.__calls')).filter((item) => item.method === 'POST').length;
    await js("document.querySelector('[data-card-id=\"2\"] .ac-apply-btn').click()");
    await waitFor("window.__calls.some((item) => item.method === 'POST' && item.url === '/access-card-issuance/cards/2/apply-mdb')", 'apply-mdb 请求');
    await waitFor("document.querySelector('[data-card-id=\"2\"]')?.textContent.includes('已添加二期门禁系统')", '成功行内绿色状态');
    assert.equal(await js("!!document.querySelector('.sheet')"), false, '添加到二期门禁系统不应弹二次确认');
    assert.equal((await js('window.__calls')).filter((item) => item.method === 'POST').length, beforeApply + 1);
    const applyCall = (await js('window.__calls')).find((item) => item.url === '/access-card-issuance/cards/2/apply-mdb');
    assert.deepEqual(applyCall.data.systems, ['iccard']);
    assert.equal(await js("document.querySelector('[data-card-id=\"2\"] [data-testid=apply-btn]').disabled"), true);
    await screenshot('access-recent-applied.png');

    // 授权楼栋：来自 grant-options，默认勾选本房楼栋 6。
    await click('[data-card-id="1"] .ac-grant-btn');
    await waitFor("!!document.querySelector('.sheet')", '授权楼栋抽屉');
    await waitFor("document.querySelectorAll('[data-grant-building]').length === 3", '二期门禁门栋选项');
    assert.deepEqual(
      await js("[...document.querySelectorAll('[data-grant-building]')].map((el) => el.getAttribute('data-grant-building'))"),
      ['6', '7', '8'],
    );
    assert.equal(await js("document.querySelector('[data-grant-building=\"6\"]').checked"), true, '默认勾选本房所在楼栋 6');
    assert.equal(await js("document.querySelector('[data-grant-building=\"7\"]').checked"), false);
    assert.ok((await js("document.querySelector('.sheet').textContent")).includes('本房所在楼栋'));
    assert.ok((await js('window.__calls')).some((item) => item.url === '/access-card-issuance/cards/1/grant-options'));
    await screenshot('access-grant-options.png');
    await js("document.querySelector('.sheet .x').click()");
    await waitFor("!document.querySelector('.sheet')", '关闭授权抽屉');

    // 旧后端没有 grant-options 时回退设备管理控制器列表：按 buildingNo 去重、默认本楼栋。
    await js("window.__grantFallback = true");
    const beforeFallback = (await js('window.__calls')).length;
    await click('[data-card-id="1"] .ac-grant-btn');
    await waitFor("!!document.querySelector('.sheet')", '授权楼栋抽屉（回退）');
    await waitFor("document.querySelectorAll('[data-grant-building]').length === 2", '回退控制器门栋');
    assert.deepEqual(
      await js("[...document.querySelectorAll('[data-grant-building]')].map((el) => el.getAttribute('data-grant-building'))"),
      ['6', '7'],
      '回退时从 /door/controllers 取 buildingNo 去重',
    );
    assert.equal(await js("document.querySelector('[data-grant-building=\"6\"]').checked"), true, '回退时也默认勾选本楼栋');
    const fallbackCalls = (await js('window.__calls')).slice(beforeFallback);
    assert.ok(fallbackCalls.some((item) => item.url === '/access-card-issuance/door/controllers' && Number(item.query?.communityId) === 2), '回退必须请求门禁控制器列表');
    await js("document.querySelector('.sheet .x').click()");
    await waitFor("!document.querySelector('.sheet')", '关闭授权抽屉（回退）');

    // 390/320 不横向溢出。
    await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: false });
    await pause(400);
    assert.ok(await js('document.documentElement.scrollWidth <= innerWidth + 1'), '390 出现横向溢出');
    await screenshot('access-cards-390.png');
    await call('Emulation.setDeviceMetricsOverride', { width: 320, height: 900, deviceScaleFactor: 1, mobile: false });
    await pause(400);
    assert.ok(await js('document.documentElement.scrollWidth <= innerWidth + 1'), '320 出现横向溢出');
    await screenshot('access-cards-320.png');
  });
});

test('最近 30 笔一直 pending：自动重试 5 次后出现可点的重试入口，不会卡死在助手回传中', { timeout: 120000 }, async () => {
  await withPage(async ({ js, click, waitFor, screenshot }) => {
    await waitFor("!!document.querySelector('.findBar')", '门禁发卡页挂载');
    await js("document.querySelector('[data-testid=recent-toggle]').click()");
    // 用尽 5 次自动重试仍 pending：必须露出「重试」入口，并说明已暂停自动刷新。
    await waitFor("!!document.querySelector('.ac-recent-retry')", '自动重试耗尽后的重试入口', 15000);
    const bodyText = await js('document.body.textContent');
    assert.ok(bodyText.includes('助手回传中'), '仍应显示助手回传中');
    assert.ok(bodyText.includes('助手回传较慢，已暂停自动刷新'), '应说明已暂停自动刷新');
    assert.ok(bodyText.includes('OLD00001'), 'pending 期间保留旧行');
    assert.ok(!bodyText.includes('暂无最近做卡记录'), 'pending 时不得显示暂无记录');
    const beforeCalls = (await js('window.__calls')).filter((item) => item.url === '/access-card-issuance/cards/recent');
    assert.equal(beforeCalls.length, 6, '首次 + 最多 5 次自动重试，实际 ' + beforeCalls.length);
    await screenshot('access-recent-stalled.png');
    await click('.ac-recent-retry');
    await waitFor(
      `window.__calls.filter((item) => item.url === '/access-card-issuance/cards/recent').length > ${beforeCalls.length}`,
      '点击重试后重新查询',
      4000,
    );
    await waitFor("!document.querySelector('.ac-recent-retry')", '重试后重试入口复位', 4000);
  }, '?recent-stall');
});

test('门禁操作区：已添加变绿、授权轮询完成自动关弹窗、最新任务中文+权限核验、失败保持', { timeout: 180000 }, async () => {
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await withPage(async ({ js, call, waitFor, screenshot }) => {
    await waitFor("!!document.querySelector('.findBar')", '门禁发卡页挂载');
    await js("document.querySelector('[data-testid=recent-toggle]').click()");
    await waitFor("document.querySelectorAll('[data-testid=recent-block] tbody tr[data-card-id]').length === 10", '最近记录 ready', 15000);
    // 默认折叠：无详情行/日志，首列 ▸；行内按钮 stopPropagation 不展开。
    assert.equal(await js("!!document.querySelector('.ac-detail-row')"), false, '默认不应展开详情');
    assert.equal(await js("!!document.querySelector('[data-testid=task-log]')"), false, '默认不显示日志');
    assert.ok((await js("document.querySelector('[data-card-id=\"2\"]').children[0].textContent")).includes('▸'));
    await js("window.__applyFailed=true;document.querySelector('[data-card-id=\"3\"] [data-testid=apply-btn]').click()");
    await waitFor("document.querySelector('[data-card-id=\"3\"] .ac-apply-error')?.textContent.includes('未找到唯一实体门')", '写入回执失败');
    await waitFor("document.querySelector('[data-card-id=\"3\"] [data-testid=apply-btn]')?.textContent.trim()==='重新添加'", '失败后可重新添加');
    await js("window.__applyFailed=false");
    // 已添加：绿色实心按钮、disabled、状态列不再挂重复 tag。
    const appliedBtn = await js("document.querySelector('[data-card-id=\"1\"] [data-testid=apply-btn]')?.outerHTML");
    assert.ok(appliedBtn.includes('已添加二期门禁系统'), '已添加按钮文案');
    assert.ok(appliedBtn.includes('data-applied=\"true\"'), '已添加按钮标记');
    assert.match(appliedBtn, /ac-applied-btn/);
    assert.match(appliedBtn, /disabled/);
    assert.equal(await js("document.querySelector('[data-card-id]').children.length"),8);

    // 未添加：可点，成功后立即变绿 disabled；点击按钮不触发行展开。
    assert.equal(await js("document.querySelector('[data-card-id=\"2\"] [data-testid=apply-btn]').disabled"), false);
    await js("document.querySelector('[data-card-id=\"2\"] [data-testid=apply-btn]').click()");
    await waitFor("window.__calls.some((item) => item.method === 'POST' && item.url === '/access-card-issuance/cards/2/apply-mdb')", 'apply-mdb 请求');
    await waitFor("document.querySelector('[data-card-id=\"2\"] [data-testid=apply-btn]')?.getAttribute('data-applied') === 'true'", '添加成功后按钮变绿');
    assert.equal(await js("document.querySelector('[data-card-id=\"2\"] [data-testid=apply-btn]').disabled"), true);
    assert.equal(await js("!!document.querySelector('.ac-detail-row')"), false, '点操作按钮不应展开行');
    await screenshot('access-applied-buttons.png');

    // 点击行展开：首次展开请求详情，日志倒序（最新在上），Access 库与控制器回执分开。
    await js("document.querySelector('[data-card-id=\"2\"] td:nth-child(2)').click()");
    await waitFor("!!document.querySelector('[data-testid=task-log]')", '点行展开日志');
    await waitFor("window.__calls.some((item) => item.url === '/access-card-issuance/cards/2')", '首次展开加载详情');
    const logText = await js("document.querySelector('[data-testid=task-log]').textContent");
    assert.doesNotMatch(logText,/CardNO|ConsumerID|权限表|控制器已确认|permission_readback|access_db_written|说明：/);
    const lines=await js("Array.from(document.querySelectorAll('[data-testid=task-log-line]'),e=>e.textContent)");
    assert.match(lines[0],/修改房号.*228\/11\/801\/5.*→.*228\/50\/701\/5.*成功/);
    assert.match(lines[1],/授权.*50 号楼.*成功/);
    assert.match(lines[2],/添加二期门禁系统.*成功/);
    assert.match(lines[3],/51 号楼.*失败.*控制器未响应/);
    await screenshot('access-card-log-expanded.png');

    // 再点行收起；授权成功轮询结束后保持折叠。
    await js("document.querySelector('[data-card-id=\"2\"] td:nth-child(2)').click()");
    await waitFor("!document.querySelector('[data-testid=task-log]')", '再点行收起日志');
    await js("document.querySelector('[data-card-id=\"2\"] .ac-grant-btn').click()");
    await waitFor("!!document.querySelector('.sheet')", '授权弹窗');
    await waitFor("document.querySelectorAll('[data-grant-building]').length === 3", '授权门栋选项');
    await js("document.querySelector('[data-grant-building=\"7\"]').click()");
    await js("document.querySelector('.ac-dialog-foot .btn.p').click()");
    await waitFor("!!document.querySelector('[data-testid=grant-polling]')", '开始轮询控制器回执', 5000);
    assert.equal(await js("!!document.querySelector('.sheet .ac-results .ok')"),false,'已提交不能显示成功');
    assert.match(await js("document.querySelector('[data-testid=grant-polling]').textContent"),/已等待/);
    assert.ok(await js("!!document.querySelector('[data-testid=grant-polling] progress')"));
    await waitFor("window.__calls.filter((item) => item.url.startsWith('/access-card-issuance/history-authorizations/')).length >= 2", '轮询任务');
    await waitFor("!document.querySelector('.sheet')", '全部完成后自动关闭弹窗', 15000);
    assert.equal(await js("!!document.querySelector('.ac-detail-row')"), false, '授权完成后日志仍默认折叠');

    // 点行展开权限读回：重新核验按钮 POST 并展示结果。
    await js("document.querySelector('[data-card-id=\"2\"] td:nth-child(2)').click()");
    await waitFor("!!document.querySelector('[data-testid=permission-block]')", '展开权限读回');
    const permissionText = await js("document.querySelector('[data-testid=permission-block]').textContent");
    assert.doesNotMatch(permissionText,/来源|权限读回|权限表/);

    await js("document.querySelector('.ac-detail-row [data-testid=verify-grant-btn]').click()");
    await waitFor("window.__calls.some((item) => item.method === 'POST' && item.url === '/access-card-issuance/cards/2/verify-grant')", 'verify-grant 请求');

    await waitFor("document.querySelector('.ac-permission-result.ok')?.textContent.includes('6、7')", '真实读回楼号');
    await screenshot('access-grant-permission-1440.png');
    await js("window.__noGrant = true; document.querySelector('.ac-detail-row [data-testid=verify-grant-btn]').click()");
    await waitFor("document.querySelector('.ac-permission-result.dang')?.textContent.includes('未查到') && !document.querySelector('.ac-permission-result.ok')", '无授权提示为失败色');

    // 授权失败：保持弹窗，显示中文逐栋失败与「重新提交」。
    await js("window.__grantMode = 'fail'");
    await js("document.querySelector('[data-card-id=\"3\"] .ac-grant-btn').click()");
    await waitFor("!!document.querySelector('.sheet')", '失败场景授权弹窗');
    await waitFor("document.querySelectorAll('[data-grant-building]').length === 3", '失败场景门栋选项');
    await js("document.querySelector('.ac-dialog-foot .btn.p').click()");
    await waitFor("!!document.querySelector('[data-testid=grant-error]')", '授权失败错误提示', 10000);
    assert.ok(await js("!!document.querySelector('.sheet')"), '有失败/离线时不自动关闭');
    const failText = await js("document.querySelector('.sheet').textContent");
    assert.ok(failText.includes('上传门栋权限失败，门禁控制板离线'), '逐栋中文失败结果');
    assert.equal(failText.includes('controller_failed'), false, '结果中不能出现英文状态');
    assert.ok((await js("document.querySelector('.ac-dialog-foot .btn.p').textContent")).includes('重试失败楼栋'));
    await screenshot('access-grant-failed.png');
    await js("document.querySelector('.sheet .x').click()");
    await waitFor("!document.querySelector('.sheet')", '关闭失败弹窗');

    // 390 无横向溢出。
    await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: false });
    await pause(400);
    assert.ok(await js('document.documentElement.scrollWidth <= innerWidth + 1'), '390 出现横向溢出');
    await screenshot('access-applied-390.png');
  });
});

test('最近30笔默认折叠在发卡历史之后、隐藏记录按普通行展示、1440 表格填满不滚动', { timeout: 120000 }, async () => {
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await withPage(async ({ js, call, click, clickText, waitFor, screenshot }) => {
    await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await waitFor("!!document.querySelector('.findBar')", '门禁发卡页挂载');
    await pickHouse({ click, clickText, waitFor });
    await waitFor("!!document.querySelector('[data-testid=history-block]')", '发卡历史', 15000);
    // 默认折叠、无 recent 请求、位置在发卡历史之后。
    assert.equal(await js("!!document.querySelector('[data-testid=recent-block] tbody tr[data-card-id]')"), false, '最近30笔默认折叠');
    assert.equal(await js("window.__calls.filter((item) => item.url === '/access-card-issuance/cards/recent').length"), 0, '折叠时不得请求 recent');
    assert.ok((await js("document.querySelector('[data-testid=history-block]').getBoundingClientRect().top")) < (await js("document.querySelector('[data-testid=recent-block]').getBoundingClientRect().top")), '最近30笔在发卡历史之后');
    assert.ok((await js("document.querySelector('[data-testid=recent-toggle]').getAttribute('aria-expanded')")) === 'false');
    await js("document.querySelector('[data-testid=recent-block]').scrollIntoView({ block: 'end' })");
    await pause(200);
    await screenshot('access-recent-collapsed-1440.png');
    // 1440 发卡历史 8 列完整显示：容器无横向滚动，表格宽度≈容器。
    const historyFit = await js("(() => { const wrap = document.querySelector('[data-testid=history-block] .t-scroll'); const table = wrap.querySelector('table'); return { scroll: wrap.scrollWidth, client: wrap.clientWidth, table: table.getBoundingClientRect().width }; })()");
    assert.ok(historyFit.scroll <= historyFit.client + 1, '1440 发卡历史不应横向滚动：' + JSON.stringify(historyFit));
    assert.ok(historyFit.table >= historyFit.client - 2, '发卡历史表格应填满容器：' + JSON.stringify(historyFit));
    // 展开后才加载，表格/分页出现。
    await js("document.querySelector('[data-testid=recent-toggle]').click()");
    await waitFor("document.querySelectorAll('[data-testid=recent-block] tbody tr[data-card-id]').length === 10", '展开后加载最近30笔', 15000);
    assert.ok(await js("!!document.querySelector('[data-testid=recent-pager]')"));
    const recentFit = await js("(() => { const wrap = document.querySelector('[data-testid=recent-block] .t-scroll'); return { scroll: wrap.scrollWidth, client: wrap.clientWidth }; })()");
    assert.ok(recentFit.scroll <= recentFit.client + 1, '1440 最近30笔不应横向滚动：' + JSON.stringify(recentFit));
    await js("document.querySelector('[data-testid=recent-block]').scrollIntoView({ block: 'start' })");
    await pause(200);
    await screenshot('access-recent-expanded-1440.png');
    // 隐藏记录保留源姓名，并沿用普通行样式和操作。
    const hiddenRow = await js("(() => { const row = document.querySelector('[data-card-id=\"3\"]'); return { text: row.textContent, cls: row.className, room: row.children[2].textContent.trim(), applyDisabled: row.querySelector('[data-testid=apply-btn]').disabled }; })()");
    assert.equal(hiddenRow.cls.includes('ac-hidden-row'), false);
    assert.equal(hiddenRow.room, '已隐藏228/06/502/3', '最近记录保留捷顺原姓名的前缀、补零和卡片序号');

    assert.equal(hiddenRow.applyDisabled, false, '隐藏记录操作可用');
    // 390 页面不溢出，表格内部可滚动。
    await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: false });
    await pause(400);
    assert.ok(await js('document.documentElement.scrollWidth <= innerWidth + 1'), '390 页面横向溢出');
    assert.ok(await js("(() => { const wrap = document.querySelector('[data-testid=recent-block] .t-scroll'); return wrap && wrap.scrollWidth >= wrap.clientWidth; })()"), '窄屏表格容器内部滚动');
    await screenshot('access-recent-390.png');
  });
});

test('发卡历史：personCreatedAt 倒序、全量倒序序号 30..21/20..11、字段升级提示与列头 title', { timeout: 120000 }, async () => {
  await withPage(async ({ js, call, click, clickText, waitFor, screenshot }) => {
    await waitFor("!!document.querySelector('.findBar')", '门禁发卡页挂载');
    await pickHouse({ click, clickText, waitFor });
    await waitFor("document.querySelectorAll('[data-testid=history-block] tbody tr[data-card-id]').length === 10", '发卡历史第 1 页 10 行');
    for (const [width,height] of [[1440,900],[390,540]]) {
      await call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
      const layout = await js(`(() => {
        const table=document.querySelector('[data-testid=history-block] .ac-history-table'), wrap=table.parentElement;
        const cells=[...table.tHead.rows[0].cells,...table.tBodies[0].rows[0].cells];
        const singleLine=[3,6,11,14].every(i=>getComputedStyle(cells[i]).whiteSpace==='nowrap');
        wrap.scrollLeft=wrap.scrollWidth;
        const end=table.tHead.rows[0].lastElementChild.getBoundingClientRect().right;
        return {singleLine,left:wrap.scrollLeft,endVisible:end<=wrap.getBoundingClientRect().right+1,
          pageFits:document.documentElement.scrollWidth<=innerWidth+1};
      })()`);
      assert.ok(layout.singleLine,'时间列标题和日期时间应单行展示');
      if(width===390) assert.ok(layout.left>0,'窄屏清单可以横向滚动');
      assert.ok(layout.endVisible && layout.pageFits,'可滚到最后一列且页面本身不溢出');
    }
    await call('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    assert.deepEqual(
      await js("[...document.querySelectorAll('[data-testid=history-block] tbody tr[data-card-id]')].map((row) => row.children[0].textContent.trim().replace(/[▸▾]/g, ''))"),
      ['30', '29', '28', '27', '26', '25', '24', '23', '22', '21'],
      '第 1 页序号按全量倒序 30..21',
    );
    assert.ok((await js("document.querySelector('[data-testid=history-block] .ac-history-table').textContent")).includes('10930'), '最新（personCreatedAt 最大）的行在第一页');
    const headers = await js("[...document.querySelectorAll('[data-testid=history-block] thead th')].map((th) => ({ text: th.textContent.trim(), title: th.getAttribute('title') || '' }))");
    assert.equal(headers.length,8);
    assert.ok(headers.every(h=>!['最后刷卡时间','出入口','状态'].includes(h.text)));

    const personCreatedHeader = headers.find((item) => item.text === '人事资料添加时间');
    assert.ok(personCreatedHeader && personCreatedHeader.title.includes('现场助手'), '人事资料添加时间列头应有助手回传说明');
    // 第 1 页混三种行：130 有 2020 年 .80 刷卡记录；129 行级 fieldsIncomplete=true；128 字段已回传但无记录。
    const historyCells = async (id) => js(`[...document.querySelectorAll('[data-testid=history-block] tbody tr[data-card-id="${id}"] td')].map((td) => ({ text: td.textContent.trim(), title: td.querySelector('[title]')?.getAttribute('title') || '', upgrade: !!td.querySelector('[data-upgrade-hint]') }))`);
    const swipeRow = await historyCells(130);
    assert.equal(swipeRow[4].text, '7070EE94');
    assert.equal(swipeRow[2].text, '228/26/1103/10', '房号取捷顺原姓名，表格行号为 30 也应保留 /10');
    assert.equal(swipeRow.length,8);

    const incompleteRow = await historyCells(129);
    assert.equal(incompleteRow[2].text, '198/6/502', '缺源姓名时保留已知房号');

    const noRecordRow = await historyCells(128);

    assert.ok(!noRecordRow.some((cell) => cell.text.includes('需升级现场助手')), '字段已回传时无 .80 记录不得提示升级');
    assert.match(incompleteRow[3].text,/2026-03-01/,'仅缺刷卡字段时仍显示已有的人事资料时间');
    await js("document.querySelector('[data-testid=history-block]').scrollIntoView({ block: 'center' })");
    await js("new Promise((resolve) => setTimeout(resolve, 120))");
    await screenshot('access-history-fields.png');
    await js("scrollTo(0, 0)");
    await js("new Promise((resolve) => setTimeout(resolve, 80))");
    await screenshot('access-history-page1.png');
    await js("(() => { const buttons = [...document.querySelectorAll('[data-testid=history-pager] button')]; buttons.find((b) => b.textContent.trim() === '2').click(); })()");
    await waitFor("document.querySelector('[data-testid=history-block] tbody tr[data-card-id] td')?.textContent.trim().replace(/[▸▾]/g, '') === '20'", '发卡历史第 2 页');
    assert.deepEqual(
      await js("[...document.querySelectorAll('[data-testid=history-block] tbody tr[data-card-id]')].map((row) => row.children[0].textContent.trim().replace(/[▸▾]/g, ''))"),
      ['20', '19', '18', '17', '16', '15', '14', '13', '12', '11'],
      '第 2 页序号 20..11',
    );
    await screenshot('access-history-page2.png');
  });
});

test('查卡与注销：默认工作站、核对原卡、离线重试和窄屏布局', {timeout:90000}, async()=>{
  await withPage(async({js,call,clickText,waitFor,screenshot})=>{
    await waitFor("!!document.querySelector('[aria-label=写卡工作站] option[value=\"desk|\"]')",'工作站列表');
    assert.equal(await js("document.body.textContent.includes('开始发卡')"),false);
    await js("(()=>{const el=document.querySelector('[aria-label=写卡工作站]');el.value='desk|';el.dispatchEvent(new Event('change',{bubbles:true}))})()");
    await clickText('.card-desk button','设为管理处默认');
    await waitFor("window.__savedStation==='desk'",'默认设置已保存');
    await js("document.getElementById('show-devices').click()");await pause(250);
    await js("document.getElementById('show-cards').click()");
    await waitFor("document.querySelector('[aria-label=写卡工作站]')?.value==='desk|'",'重新进入沿用默认工作站');
    await clickText('.card-desk button','查询');
    await waitFor("document.querySelector('.card-desk tr[data-card-id]')?.textContent.includes('228/26/1103/10')",'完整用户姓名');
    assert.match(await js("document.querySelector('.card-desk').textContent"),/7070EE94.*2024-04-10.*添加到二期门禁系统.*授权楼栋.*PMS.*26号楼/);
    await js("document.querySelector('.card-desk tr[data-card-id]').click()");
    await waitFor("document.querySelector('.card-desk [data-testid=task-log]')?.textContent.includes('操作日志')",'实卡记录日志');
    await js("document.querySelector('.card-desk tr[data-card-id]').click()");
    assert.equal(await js("!!document.querySelector('.desk-danger')"),false);
    await clickText('.card-desk button','注销操作');await clickText('.desk-actions button','注销');
    for(const [width,height] of [[1440,850],[390,740],[320,540],[960,480]]){
      await call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<500});
      await pause(170);
      assert.ok(await js("document.querySelector('.card-desk').scrollWidth<=document.querySelector('.card-desk').clientWidth+1"),'width '+width);
      if(width<500) assert.ok(await js("Array.from(document.querySelectorAll('.card-desk .ac-actions button')).every(b=>b.getBoundingClientRect().right<=innerWidth)"),'查卡操作在手机屏内');
      await js("document.querySelector('.desk-actions').scrollIntoView({block:'center'})");
      await screenshot('desk-confirm-'+width+'.png');
    }
    await clickText('.desk-actions button','取消');assert.equal(await js('window.__cancelled'),undefined);
    await clickText('.desk-actions button','注销');await clickText('.desk-actions button','确认注销');
    await waitFor("document.body.textContent.includes('26号楼离线')",'离线可见');
    await clickText('.desk-status button','重试当前步骤');
    await waitFor("document.body.textContent.includes('注销完成')",'完成回读');
    assert.equal(await js("window.__calls.filter(c=>c.url.endsWith('/desk/cancel')).length"),1);
    assert.equal(await js("window.__calls.filter(c=>c.url.endsWith('/batches')).length"),0);
  },'?card-desk');
});

test('旧批次链接保留实卡进度，读取故障后继续到捷顺与楼栋回执完成', {timeout:90000}, async()=>{
  await withPage(async({js,waitFor})=>{
    await waitFor("document.body.textContent.includes('发卡已完成') && window.__batchReads===3",'取得全部回执',20000);
    await pause(3300);
    assert.equal(await js('window.__batchReads'),3);
  },'?standard-route&batchId=905');
});

test('修改房号只变更捷顺人事资料并回读尾号',{timeout:90000},async()=>{
  await withPage(async({js,call,click,clickText,waitFor})=>{
    await waitFor("document.querySelector('.card-desk option[value=\"desk|\"]')!=null",'工作站');
    await js("(()=>{const e=document.querySelector('[aria-label=写卡工作站]');e.value='desk|';e.dispatchEvent(new Event('change',{bubbles:true}))})()");
    await clickText('.card-desk button','查询');
    await waitFor("document.querySelector('.card-desk tr[data-card-id]')?.textContent.includes('修改房号')",'行操作');
    await clickText('.card-desk button','修改房号');
    for(const [width,height] of [[1440,850],[390,740],[960,480]]){
      await call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<500});
      await pause(300);
      assert.ok(await js("document.querySelector('.sheet').scrollWidth<=document.querySelector('.sheet').clientWidth+1"));
    }
    await click('.sheet .ant-select');
    await call('Input.insertText',{text:'502'});
    await waitFor("document.querySelector('.ant-cascader-menu-item')?.textContent.includes('502')",'目标室号');
    await clickText('.ant-cascader-menu-item','502');
    await clickText('.sheet button','确认修改并同步捷顺');
    await waitFor("document.querySelector('.sheet')?.textContent.includes('228/03/502/8')",'新尾号回读');
    assert.match(await js("document.querySelector('.sheet').textContent"),/26 号楼撤权和 3 号楼授权均已确认/);
    assert.deepEqual(await js("window.__calls.filter(x=>x.url.endsWith('/desk/move')).map(x=>x.data.houseId)"),[211]);
    assert.equal(await js("window.__calls.some(x=>/cancel|batches|grant/.test(x.url))"),false);
  },'?card-desk');
});

test('跨楼栋改房号中断后仅重试原楼撤权',{timeout:90000},async()=>{
  await withPage(async({js,call,clickText,waitFor})=>{
    await call('Emulation.setDeviceMetricsOverride',{width:390,height:680,deviceScaleFactor:1,mobile:true});
    await waitFor("document.body.textContent.includes('原楼栋离线')",'原楼栋失败提示');
    assert.match(await js("document.body.textContent"),/原楼栋撤权待确认，新楼栋尚未授权/);
    await clickText('button','重试当前步骤');
    await waitFor("!document.body.textContent.includes('原楼栋离线')",'回查已处理');
    assert.deepEqual(await js("window.__calls.filter(x=>x.url.endsWith('/desk/retryMove')).map(x=>x.data.id)"),['test-transfer']);
    assert.equal(await js("window.__calls.some(x=>/move$|cancel|batches|grant/.test(x.url))"),false);
  },'?card-desk&move-failure');
});

test('门禁授权关闭再查只查询原任务，缺设备回执不得成功',{timeout:90000},async()=>{
  await withPage(async({js,waitFor,call})=>{
    await waitFor("!!document.querySelector('[data-testid=recent-toggle]')",'最近记录');
    await js("window.__grantMode='noack';document.querySelector('[data-testid=recent-toggle]').click()");
    await waitFor("!!document.querySelector('[data-card-id] .ac-grant-btn')",'卡记录');
    await js("document.querySelector('[data-card-id] .ac-grant-btn').click()");
    await waitFor("!!document.querySelector('[data-grant-building]:checked')",'默认楼栋');
    await js("document.querySelector('.ac-dialog-foot .btn.p').click()");
    await waitFor("document.querySelector('[data-testid=grant-polling]')?.textContent.includes('等待设备确认')",'等待中');
    assert.equal(await js("!!document.querySelector('.sheet .ac-results .ok')"),false);
    await js("document.querySelector('.sheet .x').click()");
    await waitFor("!document.querySelector('.sheet')",'关闭');
    await js("document.querySelector('[data-card-id] .ac-grant-btn').click()");
    await waitFor("!document.querySelector('.ac-dialog-foot .btn.p')?.disabled && document.querySelector('.ac-dialog-foot .btn.p')?.textContent.includes('查询进度')",'保留任务');
    await js("document.querySelector('.ac-dialog-foot .btn.p').click()");
    await waitFor("document.querySelector('[data-testid=grant-error]')?.textContent.includes('未收到')",'无回执');
    assert.equal(await js("!!document.querySelector('.sheet .ac-results .ok')"),false);
    assert.equal(await js("window.__calls.filter(x=>x.url.endsWith('/grant-boards')).length"),1);
  },'?cards&card-ops');
});

test('授权逐栋反馈：离线只重试失败栋，超时停止等待',{timeout:90000},async()=>{
  await withPage(async({js,waitFor,call,screenshot})=>{
    await waitFor("!!document.querySelector('[data-testid=recent-toggle]')",'最近记录');
    await js("window.__grantMode='mixed';document.querySelector('[data-testid=recent-toggle]').click()");
    await waitFor("!!document.querySelector('[data-card-id] .ac-grant-btn')",'记录');
    await js("document.querySelector('[data-card-id] .ac-grant-btn').click()");
    await waitFor("!!document.querySelector('[data-grant-building]:checked')",'默认楼栋');
    await call('Emulation.setDeviceMetricsOverride',{width:390,height:680,mobile:false,deviceScaleFactor:1});
    await js("document.querySelectorAll('[data-grant-building]')[1].click();document.querySelector('.ac-dialog-foot .btn.p').click()");
    await waitFor("document.querySelector('.sheet .ac-results .dang')?.textContent.includes('门禁控制板离线')",'离线提示');
    assert.match(await js("document.querySelector('.sheet .ac-results .ok').textContent"),/6 号楼.*成功/);
    assert.ok(await js("document.querySelector('.sheet').scrollWidth<=innerWidth+1"));
    await screenshot('mixed-result-390.png');
    await js("window.__grantMode='delay';document.querySelector('.ac-dialog-foot .btn.p').click()");
    await waitFor("!!document.querySelector('[data-testid=grant-polling] progress')",'进度条');
    assert.deepEqual(await js("window.__calls.filter(c=>c.url.endsWith('/grant-boards')).at(-1).data.buildingNos"),['7']);
    await screenshot('waiting-390.png');
    await waitFor("document.querySelector('[data-testid=grant-error]')?.textContent.includes('15 秒')",'15秒结束等待',21000);
    assert.equal(await js("document.querySelector('.ac-dialog-foot .btn.p').textContent"),'查询进度');
    assert.equal(await js("!!document.querySelector('.sheet .ac-results .ok')"),false);
  });
});

test('提交断网后可以直接核对日志，不重复下发', {timeout:60000}, async()=>{
  await withPage(async({js,waitFor})=>{
    await waitFor("!!document.querySelector('[data-testid=recent-toggle]')",'最近记录');
    await js("window.__grantMode='lost';document.querySelector('[data-testid=recent-toggle]').click()");
    await waitFor("!!document.querySelector('[data-card-id] .ac-grant-btn')",'记录');
    await js("document.querySelector('[data-card-id] .ac-grant-btn').click()");
    await waitFor("!!document.querySelector('[data-grant-building]:checked')",'默认楼栋');
    await js("document.querySelector('.ac-dialog-foot .btn.p').click()");
    await waitFor("document.querySelector('.ac-dialog-foot .btn.p')?.textContent==='查看操作日志'",'转到日志',3000);
    await js("document.querySelector('.ac-dialog-foot .btn.p').click()");
    await waitFor("!!document.querySelector('.ac-detail-row [data-testid=task-log]')",'原卡日志');
    assert.equal(await js("window.__calls.filter(x=>x.url.endsWith('/grant-boards')).length"),1);
  },'?cards&card-ops');
});

test('门禁长回执不撑高行，窄屏可查看完整异常且不会触发控制操作', { timeout: 60000 }, async () => {
  await withPage(async ({ js, call, waitFor, screenshot }) => {
    await waitFor("!!document.getElementById('show-devices')", '设备入口');
    await js("document.getElementById('show-devices').click()");
    await waitFor("document.querySelectorAll('.door-table tbody tr').length===2", '门禁设备列表');
    for(const width of [1050,1280,820,390,320]){
      await call('Emulation.setDeviceMetricsOverride',{width,height:width===820?480:950,deviceScaleFactor:1,mobile:false});
      await js("document.querySelector('.door-panel').scrollIntoView()");
      await screenshot('door-'+width+'.png');
      const size=await js(`(()=>{
        const row=document.querySelector('.door-table tbody tr:last-child'),wrap=document.querySelector('.door-table');
        return {height:row.offsetHeight,overflow:wrap.scrollWidth-wrap.clientWidth,
          actions:[...row.querySelectorAll('.door-actions button')].map(b=>b.getBoundingClientRect().right<=wrap.getBoundingClientRect().right+1)};
      })()`);
      assert.ok(size.height<(width>=1000?125:310)&&size.overflow<=1&&size.actions.length===2&&size.actions.every(Boolean),JSON.stringify({width,...size}));
      await js("document.querySelector('.door-table .cell-detail-toggle').click()");
      await waitFor("document.querySelector('dialog.cell-detail[open]')?.textContent.includes('未收到回包')",'完整回执');
      assert.ok(await js("document.querySelector('.cell-detail').scrollWidth<=document.querySelector('.cell-detail').clientWidth+1"));
      if(width===1050)await screenshot('door-detail.png');
      await js("document.querySelector('.cell-detail button').click()");
      await waitFor("!document.querySelector('.cell-detail[open]')",'关闭详情');
    }
    assert.ok(await js("!document.querySelector('.door-mask') && !window.__calls.some(c=>c.url.includes('/door/') && c.method==='POST')"));
  });
});
