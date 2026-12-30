const test = require('node:test');
const assert = require('node:assert/strict');
const { makeMeterQrLabel } = require('../../admin-web/src/lib/meter-qr-label.ts');

test('表码打印保留完整表号和名称，长字段不会拆出尾号或被裁切', async (t) => {
  const lines = [];
  const ctx = {
    fillRect() {}, drawImage() {},
    measureText(text) { return { width: [...text].reduce((n,c) => n + (c.charCodeAt(0)>127 ? 34 : 21),0) }; },
    fillText(text,x,y) { lines.push({text,x,y}) },
  };
  const canvas = { getContext: () => ctx, toDataURL: () => 'png' };
  const old = {Image:global.Image,document:global.document};
  t.after(() => Object.assign(global,old));
  global.Image = class { set src(value) { this.onload() } };
  global.document = { createElement: () => canvas };
  for (const [meterNo,name] of [['201306075915','26/301电表'],['9'.repeat(64),'表'.repeat(120)]]) {
    lines.length = 0;
    await makeMeterQrLabel({meterNo,name,meterTypeLabel:'电表',shortCode:'7414'});
    assert.deepEqual(lines.map(l=>l.text),['表号：'+meterNo,'名称：'+name,'安装地点：未填写','电表 · 设备码 7414']);
    for (const [i,line] of lines.entries()) {
      assert.equal(line.x,canvas.width/2);
      assert.ok(ctx.measureText(line.text).width <= canvas.width-80);
      if (i) assert.ok(line.y > lines[i-1].y);
    }
  }
});
