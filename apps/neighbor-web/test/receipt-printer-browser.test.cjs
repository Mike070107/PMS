const test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs'),
  path = require('node:path');
const { chromium } = require('playwright-core');
const dist = path.resolve(__dirname, '../dist');
test('系统与设备登记打印机、授权与隐藏绑定码，桌面及手机', async () => {
  const browser = await chromium.launch({
    executablePath:
      process.env.PMS_TEST_CHROME ||
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
  });
  try {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.setDefaultTimeout(6000);
      const user = { id: 3, tenantId: 1, name: '合成管理员' },
        access = {
          isTenantAdmin: true,
          scopeAll: true,
          pages: {},
          communityIds: [],
        };
      const printers = [];
      let granted = false;
      let removeCalls = 0;
      const revision = '2026-12-30T01:00:00.000Z';
      const offline = {kind:'issuer',name:'测试电脑发卡器',id:'issuer-off',status:'offline',revision,capabilities:{}};
      await page.addInitScript(
        ({ user, access }) => {
          sessionStorage.setItem(
            'pms.admin.token',
            'test.' +
              btoa(JSON.stringify({ exp: Date.now() / 1000 + 300 })) +
              '.test',
          );
          sessionStorage.setItem('pms.admin.user', JSON.stringify(user));
          sessionStorage.setItem('pms.admin.access', JSON.stringify(access));
        },
        { user, access },
      );
      await page.route('**/*', async (r) => {
        const u = new URL(r.request().url());
        if (u.origin !== 'https://isolated.test') return r.abort();
        const endpoint = u.pathname.split('/api/v1/')[1];
        if (endpoint) {
          if(endpoint==='access-card-issuance/agents/issuer-off/remove'){
            assert.equal(r.request().method(),'POST');
            assert.deepEqual(r.request().postDataJSON(),{revision});
            removeCalls++;
            return width===390 ? r.abort() : r.fulfill({json:{removed:true}});
          }
          if(endpoint==='access-card-issuance/readiness')return r.fulfill({json:{
            agents:[{kind:'issuer',name:'合成发卡助手',id:'a',status:'online',revision,capabilities:{}},...(removeCalls?[]:[offline])],
            features:{cardWrite:true},doorControlBuildings:Array.from({length:13},(_,i)=>({id:i+1,buildingNo:'楼栋'+(i+1),accessSystem:'合成门禁',routeReady:i!==12}))
          }});
          if (endpoint === 'auth/me')
            return r.fulfill({ json: { user, access } });
          if (endpoint === 'receipt-printers/manage')
            return r.fulfill({
              json: { printers, employees: [{ id: 7, name: '合成收费员' }] },
            });
          if (endpoint === 'receipt-printers/register') {
            printers.push({id:3,name:r.request().postDataJSON().name,bound:false,online:false,grants:[]});
            return r.fulfill({json:{code:'standalone-only'}});
          }
          if (endpoint === 'receipt-printers/hosts') {
            printers.push({
              id: 2,
              name: r.request().postDataJSON().name,
              grants: [],
              online: false,
              bound: true, host_id: 1, host_name:'隔离电脑', queue_name:'合成热敏队列',
            });
            return r.fulfill({ json: { code: 'synthetic-pairing-only' } });
          }
          if(endpoint==='staff') return r.fulfill({json:[{id:7,name:'合成收费员',status:'active',assignments:[],roles:[],roleIds:[]}]});
          if(endpoint==='receipt-printers/employees/7') return r.fulfill({json:printers.map(p=>({id:p.id,name:p.name,allowed:granted}))});
          if (endpoint === 'receipt-printers/2/grants') {
            granted = r.request().postDataJSON().allow;
            printers[0].grants = granted ? [7] : [];
            return r.fulfill({ json: { ok: true } });
          }
          return r.fulfill({
            status: 503,
            json: { message: '隔离测试未连接其他设备' },
          });
        }
        const key = u.pathname.replace(/^\/beta\//, '/');
        const file = path.join(dist, ['/devices','/staff'].includes(key) ? 'index.html' : key);
        return fs.existsSync(file) && fs.statSync(file).isFile()
          ? r.fulfill({ path: file })
          : r.fulfill({ status: 404, body: '' });
      });
      const base = fs
        .readFileSync(path.join(dist, 'index.html'), 'utf8')
        .includes('/beta/assets/')
        ? '/beta'
        : '';
      await page.goto('https://isolated.test' + base + '/devices');
      const doors=page.getByRole('button',{name:/门禁系统.*1 条路由不可达/});
      assert.equal(await doors.getAttribute('aria-expanded'),'false');
      await doors.click();
      await page.getByText('合成发卡助手').waitFor();
      assert.equal(await page.getByLabel('移除合成发卡助手').count(),0);
      const remove = page.getByRole('button',{name:'移除测试电脑发卡器'});
      await remove.scrollIntoViewIfNeeded();
      if(process.env.DEVICE_PREVIEW) await page.screenshot({path:process.env.DEVICE_PREVIEW+'/device-list-'+width+'.png'});
      await remove.click();
      const dialog = page.getByRole('dialog',{name:'移除离线助手'});
      await dialog.getByText(/历史办理记录保留/).waitFor();
      if(process.env.DEVICE_PREVIEW) await page.screenshot({path:process.env.DEVICE_PREVIEW+'/device-confirm-'+width+'.png'});
      assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth));
      if(width===390) await page.setViewportSize({width,height:280});
      for(const button of ['取消','确认移除']){
        const control=dialog.getByText(button,{exact:true});
        await control.scrollIntoViewIfNeeded();
        assert.ok(await control.evaluate(el=>{
          const r=el.getBoundingClientRect();
          return r.bottom<=innerHeight && el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
        }));
      }
      const edges=await dialog.locator('h2,.dv-remove-info,footer').evaluateAll(nodes=>nodes.map(n=>{
        const r=n.getBoundingClientRect();
        return [r.left,r.right];
      }));
      assert.deepEqual(edges,[edges[0],edges[0],edges[0]]);
      await dialog.getByText('取消').click();
      if(width===390) await page.setViewportSize({width,height:900});
      assert.equal(removeCalls,0);
      await remove.click();
      await dialog.getByText('确认移除').click();
      await dialog.waitFor({state:'hidden'});
      await page.getByText('合成发卡助手').waitFor();
      assert.equal(await page.getByText('测试电脑发卡器',{exact:true}).count(),0);
      assert.equal(removeCalls,1);
      await page.getByText('楼栋13',{exact:true}).waitFor();
      await page.getByLabel('只看不可达').check();
      assert.equal(await page.getByText('楼栋1',{exact:true}).count(),0);
      await doors.click();
      await page.getByRole('button',{name:'添加设备与配对'}).click();
      await page.getByLabel('接入类型').selectOption('printer');
      await page.getByRole('button', { name: '生成绑定码' }).click();
      const name = page.getByLabel('助手电脑名称');
      await page.getByText('请输入助手所在电脑的名称').waitFor();
      assert.ok(await name.evaluate((el) => el === document.activeElement));
      await name.fill('合成收银台');
      await page.getByRole('button', { name: '生成绑定码' }).click();
      await page.getByText('synthetic-pairing-only').waitFor();
      await page.getByRole('button', { name: '隐藏绑定码' }).click();
      await page.getByText('合成收银台 · 离线').click();
      await page.getByText('隔离电脑 · 合成热敏队列').waitFor();
      assert.equal(await page.getByText('允许打印的员工').count(),0);
      await page.locator('[data-printer-status="2"]').getByText('等待首次连接').waitFor();
      await page.getByLabel('接入类型').selectOption('receipt');
      await page.getByRole('link',{name:'下载 Windows 小票打印助手'}).waitFor();
      await page.getByLabel('小票打印机名称').fill('大堂独立小票');
      await page.getByRole('button',{name:'生成绑定码'}).click();
      await page.getByText('standalone-only').waitFor();
      const device=page.locator('[data-printer-status="3"]');
      await device.getByText('待配对',{exact:true}).waitFor();
      Object.assign(printers[1],{bound:true,online:true,queue_name:'XP-80C',seen_at:new Date().toISOString()});
      await page.getByRole('button',{name:'刷新打印机状态'}).click();
      await device.getByText('在线',{exact:true}).waitFor();
      assert.match(await device.innerText(),/XP-80C/);
      printers[1].online=false;
      await page.getByRole('button',{name:'刷新打印机状态'}).click();
      await device.getByText('离线',{exact:true}).waitFor();
      assert.ok(await device.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      const openEmployee=async()=>{
        await page.goto('https://isolated.test'+base+'/staff');
        await page.getByText('合成收费员',{exact:true}).click();
        await page.getByText('打印服务',{exact:true}).click();
      };
      granted=true;await openEmployee();
      await page.getByRole('checkbox',{name:'合成收银台',checked:true}).waitFor();
      await page.getByRole('checkbox',{name:'合成收银台'}).click();
      await page.getByRole('checkbox',{name:'合成收银台',checked:false}).waitFor();
      assert.equal(granted,false);
      await openEmployee();
      const emp = page.getByRole('checkbox',{name:'合成收银台'});
      await emp.click();
      await page.waitForFunction(
        () =>
          [...document.querySelectorAll('label')]
            .find((el) => el.textContent.includes('合成收银台'))
            ?.querySelector('input')?.checked,
      );
      assert.ok(granted);
      await emp.click();
      await page.waitForFunction(
        () =>
          [...document.querySelectorAll('label')]
            .find((el) => el.textContent.includes('合成收银台'))
            ?.querySelector('input')?.checked === false,
      );
      assert.equal(granted, false);
      await page.close();
    }
  } finally {
    await browser.close();
  }
});
