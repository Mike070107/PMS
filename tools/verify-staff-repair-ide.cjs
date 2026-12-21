// 仅在微信开发者工具的独立验收会话运行。只到核对页，不提交工单。
const a = require('miniprogram-automator');
const assert = require('node:assert/strict');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, description) {
  for (let i = 0; i < 60; i++) {
    if (await check()) return;
    await wait(250);
  }
  throw Error('等待超时 ' + description);
}
async function tap(parent, selector) {
  const element = await parent.$(selector);
  assert.ok(element, selector);
  await element.tap();
  await wait(300);
}
async function verify() {
  const port = Number(process.env.AUTO_PORT || 9427);
  const m = await a.connect({wsEndpoint: 'ws://127.0.0.1:' + port});
  const voice = 'pages/quick-repair/quick-repair';
  const form = 'pages/repair-create/repair-create';
  try {
    let p = await m.reLaunch('/pages/pool/pool');
    async function route(path) {
      await until(async () => {
        p = await m.currentPage();
        return p.path === path;
      },path);
      await until(async () => !!await p.$('.intake-tabs button'), '切换入口');
    }
    await until(async () => !!await p.$('.report-entry button'), '工单池报修权限');
    await tap(p,'.report-entry button');
    await route(voice);
    await tap(p,'.intake-tabs button');
    await route(form);
    await until(async () => await p.data('bookReady'),'地址簿');
    const picker = await p.$('#placePicker');
    await tap(p,'.place-entry');
    assert.ok(await picker.data('open'));
    const count = (await picker.data('rows')).length;
    assert.ok(count > 0);
    await tap(picker,'.panel__close');
    await p.setData({detected:{matched:true,communityId:1,addressText:'模拟识别地址',level:'community'},
      content:'闭门器坏',contactName:'示例',contactPhone:'',attachments:[]});
    await tap(p,'.detected-location__close');
    await tap(p,'.place-entry');
    const reopened = await p.$('#placePicker');
    assert.equal((await reopened.data('rows')).length,count);
    await tap(reopened,'.list__item');
    await tap(reopened,'.stay-here');
    assert.ok(await p.data('communityId'));
    assert.ok(!await p.data('houseId'));
    await tap(p,'.place-entry');
    for (let i=0; i<3; i++) await tap(reopened,'.list__item');
    const id = await p.data('houseId');
    assert.ok(id);
    assert.equal(await p.data('pickerOpen'),false);
    const width = (await (await p.$('.intake-select')).size()).width;
    const fieldWidth = (await (await p.$('.place-entry')).size()).width;
    assert.ok(Math.abs(width-fieldWidth)<2);
    await tap(p,'.intake-select');
    const panel = await p.$('#repairPanel');
    const options = await panel.$$('.option');
    assert.ok(options.length>0);
    assert.ok((await options[0].size()).width >= width);
    const index = (await p.data('typeLabels')).findIndex(x=>x.includes('智能化'));
    assert.ok(index>=0);
    await options[index].tap();
    await wait(400);
    await p.setData({attachments:['/assets/brand-icon.png']});
    await tap(p,'.intake-tabs button');
    await route(voice);
    assert.equal(await p.data('content'),'闭门器坏');
    await tap(p,'.intake-tabs button');
    await route(form);
    await until(async()=>await p.data('typeIndex')===index,'恢复类型');
    assert.equal(await p.data('houseId'),id);
    assert.equal(await p.data('content'),'闭门器坏');
    assert.equal((await p.data('attachments')).length,1);
    assert.equal(await p.data('contactName'),'示例');
    await p.setData({attachments:[]});
    await tap(p,'.review-button');
    assert.equal(await p.data('panelMode'),'review');
    await tap(await p.$('#repairPanel'),'.back');
    assert.equal(await p.data('panelMode'),'');
    console.log('PASS', {communities:count, width, types:options.length, roundtrip:true, review:true});
    await m.reLaunch('/pages/pool/pool');
  } finally {
    m.disconnect();
  }
}
verify().catch(error=>{ console.error(error.message.slice(0,180)); process.exitCode=1; });
