const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '../../..');
const dir = path.join(root, 'apps/miniapp-staff/miniprogram/pages/order-detail');
const ts = createRequire(path.join(root, 'apps/api/package.json'))('typescript');
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(count = 12) {
  let definition;
  const calls = [], actionErrors = [];
  const warehouses = Array.from({ length: count }, (_, i) => ({ id: i + 1, name: i === 0 ? '智能化维修工仓库' : `第${i + 1}仓库`, own: i === 0, hasStock: i !== 10 }));
  const f = { calls, actionErrors, warehouses, fail: false, wait: null };
  const repairs = { async stockOptions(id, warehouseId) {
    calls.push({ id, warehouseId }); if (f.wait) await f.wait; if (f.fail) throw Error('网络暂不可用');
    const warehouse = warehouses.find(w => w.id === (warehouseId || 1));
    return { warehouseId: warehouse?.id || null, warehouseName: warehouse?.name || '', warehouses, items: warehouse?.hasStock ? [{ materialId: warehouse.id * 10, name: '交换机', spec: '16口 百兆', code: 'ZNH-0003', category: '智能化', qty: warehouse.id, unit: '台' }] : [] };
  } };
  f.repairs = repairs;
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(dir, 'order-detail.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, {
    exports: {}, Page: value => { definition = value; }, requirePlugin: () => { throw Error('isolated fixture'); }, console, setTimeout, clearTimeout,
    require: name => name === '@pms/api-client' ? { repairs } : name.endsWith('/guide') ? { guideHandlers: () => ({}) } : name.endsWith('/navigation') ? { swipeBackHandlers: () => ({}), goBack: () => { f.back = true; } } : {},
    wx: { showToast() {}, switchTab() {}, async showModal() { return { confirm: true }; }, showActionSheet(options) { // WeChat itemList has a six-item upper bound.
      if (options.itemList.length > 6) { const err = { errMsg: 'showActionSheet:fail itemList.length should not be larger than 6' }; actionErrors.push(err); options.fail?.(err); }
      else options.success?.({ tapIndex: 0 });
    } },
  });
  f.ctx = { ...definition, data: { ...JSON.parse(JSON.stringify(definition.data)), id: 'isolated-order', skuOpen: true, panel: 'material' }, setData(patch, done) { Object.assign(this.data, patch); done?.(); } };
  return f;
}
const pick = value => ({ detail: { value: String(value) } });

test('超过六个仓库：选择第12仓后确实按该仓请求库存并刷新标题/数量，不再静默失败', async () => {
  const f = fixture(); await f.ctx.loadSkus(); f.ctx.data.skuKeyword = '旧搜索';
  await f.ctx.onSwitchWarehouse(pick(11)); await tick();
  assert.equal(f.actionErrors.length, 0, 'must not hit showActionSheet six-item limit');
  assert.equal(f.calls.at(-1).warehouseId, 12);
  assert.equal(f.ctx.data.skuWarehouseId, 12); assert.equal(f.ctx.warehouseId, 12);
  assert.equal(f.ctx.data.skuTitle, '第12仓库库存'); assert.equal(f.ctx.data.skuList[0].qty, 12);
  assert.equal(f.ctx.data.skuKeyword, ''); assert.equal(f.ctx.data.skuWarehouseIndex, 11);
  assert.equal(f.ctx.data.skuWarehouseNames.length, 12);
  assert.match(f.ctx.data.skuWarehouseNames[0], /本单默认/); assert.match(f.ctx.data.skuWarehouseNames[10], /暂无库存/);
});

test('原生选择器两个入口均支持完整列表和当前仓库定位，无仓/加载时禁用', () => {
  const wxml = fs.readFileSync(path.join(dir, 'order-detail.wxml'), 'utf8');
  const pickers = [...wxml.matchAll(/<picker\b[^>]*bindchange="onSwitchWarehouse"[^>]*>[\s\S]*?<\/picker>/g)].map(m => m[0]);
  assert.equal(pickers.length, 2, 'header change and no-warehouse choose must share native selector');
  for (const picker of pickers) { assert.match(picker, /range="\{\{skuWarehouseNames\}\}"/); assert.match(picker, /value="\{\{skuWarehouseIndex\}\}"/); assert.match(picker, /disabled="\{\{[^}]*skuLoading/); }
  assert.doesNotMatch(wxml, /bindtap="onSwitchWarehouse"/);
});

test('少量仓库、同仓、非法索引、空仓库和加载中：不误请求/不丢用料草稿', async () => {
  const f = fixture(2); await f.ctx.loadSkus();
  const draft = [{ name: '已选材料', qty: '3' }]; f.ctx.data.materialRows = draft;
  for (const value of [0, -1, 99, 'not-a-number']) await f.ctx.onSwitchWarehouse(pick(value));
  assert.equal(f.calls.length, 1);
  f.ctx.data.skuLoading = true; await f.ctx.onSwitchWarehouse(pick(1)); assert.equal(f.calls.length, 1);
  f.ctx.data.skuLoading = false; await f.ctx.onSwitchWarehouse(pick(1)); await tick(); assert.equal(f.calls.at(-1).warehouseId, 2);
  assert.equal(f.ctx.data.materialRows, draft);
  f.ctx.onCloseSku(); assert.equal(f.ctx.data.skuOpen, false); assert.equal(f.ctx.data.panel, 'material');
  assert.equal(f.ctx.data.materialRows, draft);
  const empty = fixture(0); await empty.ctx.loadSkus(); await empty.ctx.onSwitchWarehouse(pick(0)); assert.equal(empty.calls.length, 1);
});

test('等待与请求失败可见；失败不更改已选仓库/用料，重试成功可刷新；空仓提示正确', async () => {
  const f = fixture(); await f.ctx.loadSkus();
  let release; f.wait = new Promise(resolve => { release = resolve; });
  f.fail = true; const pending = f.ctx.onSwitchWarehouse(pick(7));
  assert.equal(f.ctx.data.skuLoading, true); release(); await pending; await tick();
  assert.equal(f.ctx.data.skuLoading, false); assert.equal(f.ctx.data.skuError, '网络暂不可用'); assert.equal(f.ctx.data.skuWarehouseId, 1);
  f.fail = false; f.wait = null; await f.ctx.onSwitchWarehouse(pick(7)); await tick();
  assert.equal(f.ctx.data.skuWarehouseId, 8); assert.equal(f.ctx.data.skuError, '');
  await f.ctx.onSwitchWarehouse(pick(10)); await tick();
  assert.equal(f.ctx.data.skuWarehouseId, 11); assert.equal(f.ctx.data.skuList.length, 0); assert.match(f.ctx.data.skuEmptyHint, /暂无库存/);
});
module.exports = { fixture };

test('全库含无货、超过200项、别名搜索，完工中领用回读并保留填写内容', async () => {
  const {ctx, repairs} = fixture();
  const items = Array.from({length: 230}, (_,i) => ({materialId:i+1, name:'配件'+i, code:'SKU'+i, qty:i===0?3:0, unit:'件', aliases:['别名'+i]}));
  repairs.stockOptions = async () => ({warehouseId:1, warehouseName:'一仓', items});
  repairs.saveMaterialDraft = async (_,data) => ({draftId:8, version:1, rows:data.rows.map(r=>({...r,stockQty:r.qty}))});
  let issued = 0;
  repairs.issueMaterialDraft = async (_,draftId,version) => { assert.equal(draftId,8); assert.equal(version,1); issued++; return {version:2}; };
  repairs.detail = async () => ({materialUsages:[{id:5,qty:1}]});
  ctx.materialDraftReady=true;
  Object.assign(ctx.data,{panel:'complete',feeYuan:'28',skuOpen:false,actionNote:'更换配件',resultAttachments:['photo.jpg']});
  ctx.onOpenPanel({currentTarget:{dataset:{panel:'material'}}});
  await ctx.loadSkus();
  assert.equal(ctx.data.skuTotal,230);
  assert.equal(ctx.data.skuList[1].qty,0);
  ctx.onSkuKeyword(pick('别名229'));
  assert.equal(ctx.data.skuList[0].materialId,230);
  ctx.onSkuKeyword(pick('SKU0'));
  ctx.onPickSku({currentTarget:{dataset:{index:0}}});
  await Promise.all([ctx.onMaterialPrimaryAction(),ctx.onMaterialPrimaryAction()]);
  assert.equal(issued,1);
  assert.equal(ctx.data.panel,'complete');
  assert.equal(ctx.data.feeYuan,'28');
  assert.equal(ctx.data.actionNote,'更换配件');
  assert.equal(ctx.data.resultAttachments[0],'photo.jpg');
  assert.equal(ctx.data.completeAnchor,'materialsStep');
  assert.equal(ctx.data.issuedMaterials.length,1);
  assert.equal(ctx.data.materialRows.length,0);
});
test('库存不足按预留量分拆，手填新材料只申购',async()=>{
  const {ctx,repairs}=fixture();
  ctx.materialDraftReady=true;
  repairs.saveMaterialDraft=async(_,data)=>({draftId:7,version:1,rows:data.rows.map(r=>({...r,stockQty:r.materialId?2:0}))});
  let payload;
  repairs.needMaterial=async(_,data)=>{payload=data;};
  const base={name:'弯头',qty:'5',spec:'',note:'',unit:'件',photoUrls:[]};
  ctx.setMaterialRows([{...base,materialId:8,warehouseId:1,stockQty:2},{...base,name:'定制垫片',qty:'1',stockQty:0}]);
  await ctx.onMaterialPrimaryAction();
  assert.equal(payload.usedMaterials[0].qty,2);
  assert.equal(payload.missingMaterials[0].qty,3);
  assert.equal(payload.missingMaterials[1].name,'定制垫片');
  assert.ok(payload.note);
});

test('全仓零库存也能从完工页选 SKU，确认仅申购一次，保留材料和仓库编号', async () => {
  const {ctx, repairs} = fixture();
  ctx.materialDraftReady = true;
  Object.assign(ctx.data, {panel:'complete', skuOpen:false, canComplete:true});
  repairs.stockOptions = async () => ({warehouseId:4, warehouseName:'工程仓',
    items:[{materialId:23,name:'闭门器',spec:'45kg',code:'BM-1',qty:0,unit:'只'}]});
  repairs.saveMaterialDraft = async (_,data) => ({draftId:5,version:7,rows:data.rows.map(r=>({...r,stockQty:0}))});
  const sent = [];
  repairs.needMaterial = async (_,data) => { sent.push(data); };
  ctx.onOpenPanel({currentTarget:{dataset:{panel:'material'}}});
  await tick();
  assert.equal(ctx.data.skuOpen,true);
  ctx.onPickSku({currentTarget:{dataset:{index:0}}});
  await Promise.all([ctx.onMaterialPrimaryAction(),ctx.onMaterialPrimaryAction()]);
  assert.equal(sent.length,1);
  assert.equal(sent[0].usedMaterials.length,0);
  assert.equal(sent[0].missingMaterials[0].materialId,23);
  assert.equal(sent[0].missingMaterials[0].warehouseId,4);
  assert.equal(sent[0].missingMaterials[0].qty,1);
  assert.equal(sent[0].draftVersion,7);
});
test('完工页用料保存失败可留在原处重试，返回后定位本单用料',async()=>{
  const {ctx,repairs}=fixture();
  Object.assign(ctx.data,{panel:'complete',skuOpen:false,materialRows:[],issuedMaterials:[{id:1}]});
  ctx.materialDraftReady=true;
  ctx.onOpenPanel({currentTarget:{dataset:{panel:'material'}}});
  ctx.materialDraftDirty=true;
  repairs.materialDraft=async()=>null;
  repairs.saveMaterialDraft=async()=>{throw Error('保存失败')};
  await ctx.onClosePanel();
  assert.equal(ctx.data.panel,'material');
  assert.match(ctx.data.materialError,/保存失败/);
  repairs.saveMaterialDraft=async()=>({draftId:2,version:1,rows:[]});
  await ctx.onClosePanel();
  assert.equal(ctx.data.panel,'complete');
  assert.equal(ctx.data.completeAnchor,'materialsStep');
});
