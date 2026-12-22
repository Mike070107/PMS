const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname,'../../..');
const types = [{repairType:'menjing',label:'智能化相关',keywords:['闭门器']},{repairType:'door',label:'门窗相关',keywords:['锁芯']}];
function fixture(app,page) {
  const calls=[], notices=[];
  let def;
  const base=path.join(root,'apps/miniapp-'+app,'miniprogram');
  const load = file=>{
    const exports={};
    const code=ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
    vm.runInNewContext(code,{exports,Page:x=>def=x,requirePlugin(){throw Error('offline')},setTimeout(){},clearTimeout(){},
      wx:{showModal:e=>notices.push(e.content),getStorageSync:()=>'',pageScrollTo(){},showToast:e=>notices.push(e.title)},
      require:id=>{
        if(id==='@pms/shared-types')return {REPAIR_TYPE_OPTIONS:[],DEFAULT_CONTENT_SUGGESTIONS:[],DEFAULT_LOCATION_SUGGESTIONS:[],
          extractContact:()=>({}),extractFaultDescription:t=>t,...load(path.join(root,'packages/shared-types/src/repair-classify.ts'))};
        if(id==='@pms/api-client')return {repairs:{buildRepairAiAssist:()=>undefined,create:async payload=>{calls.push(payload);return {workOrder:{id:7}}}}};
        if(id.endsWith('/place-scope'))return load(path.join(base,'utils/place-scope.ts'));
        return {swipeBackHandlers:()=>({}),guideHandlers:()=>({}),composeDetectedAddress:d=>d.addressText,askSubscribeAfterSubmit:()=>notices.push('subscribe')};
      }});
    return exports;
  };
  load(path.join(base,'pages',page,page+'.ts'));
  const ctx={...def,types,setData(p){Object.assign(this.data,p)},place:{communityId:1,buildingId:2,houseId:3}};
  Object.assign(ctx.data,{communityId:1,buildingId:2,houseId:3,scope:'community',placeText:'示例小区大门',
    typeIndex:0,typeOptions:types.map(t=>({label:t.label,value:t.repairType})),typeLabels:types.map(t=>t.label),
    content:'示例小区大门闭门器坏',description:'闭门器坏',contactName:'',contactPhone:'',media:[],attachments:[],urgent:false});
  if(app==='staff'&&page==='quick-repair')ctx.data.detected={matched:true,communityId:1,addressText:'示例小区大门'};
  return {ctx,calls,notices};
}
for(const app of ['owner','staff'])for(const page of ['repair-create','quick-repair']){
  test(app+' '+page+'：核对不写入，识别变动需重新确认，保留渠道和订阅时机',async()=>{
    const {ctx,calls,notices}=fixture(app,page);
    await ctx.onReview();
    assert.equal(ctx.data.panelMode,'review');assert.equal(calls.length,0);assert.equal(notices.length,0);
    ctx.data.urgent=true;await ctx.onSubmit();assert.equal(calls.length,0);
    assert.equal(ctx.data.reviewRows.find(r=>r.label==='紧急程度').value,'紧急');
    await Promise.all([ctx.onSubmit(),ctx.onSubmit()]);
    assert.equal(calls.length,1);assert.equal(calls[0].urgent,true);
    assert.equal(calls[0].entryMode,page==='quick-repair'?'quick_ai':'form');
    assert.equal(notices.filter(n=>n==='subscribe').length,app==='owner'?1:0);
    if(app==='owner'){assert.equal(calls[0].houseId,undefined);assert.equal(calls[0].buildingId,undefined)}
  });
}
test('业主入户无门牌需电话，公共区域不强制，手动类型可恢复识别',async()=>{
  const {ctx,calls}=fixture('owner','repair-create');
  Object.assign(ctx.data,{mode:'self',scope:'home',houseId:null,roomNo:'',content:'闭门器坏'});
  await ctx.onReview();assert.ok(ctx.data.errors.phone);assert.equal(calls.length,0);
  ctx.data.scope='community';ctx.openTypes();ctx.pickFromPanel({detail:{value:1}});
  ctx.suggestType('闭门器坏');assert.equal(ctx.data.typeIndex,1);
  ctx.restoreType();assert.equal(ctx.data.typeIndex,0);
  await ctx.onReview();assert.equal(ctx.data.panelMode,'review');
});
test('随手拍仅附件仍可核对提交，上传中不得送单',async()=>{
  const {ctx,calls}=fixture('owner','quick-repair');
  Object.assign(ctx.data,{content:'',media:[{url:'photo.jpg'}],uploading:true});
  await ctx.onReview();assert.equal(ctx.data.panelMode,'');ctx.data.uploading=false;
  await ctx.onReview();await ctx.onSubmit();assert.equal(calls[0].attachments[0],'photo.jpg');
});

test('随手拍手选类型优先于迟到的 AI 和后续输入，恢复后重新匹配',()=>{
  const {ctx}=fixture('owner','quick-repair');
  ctx.pickFromPanel({detail:{value:1}});
  ctx.guess('闭门器坏');
  ctx.applyAiType('闭门器坏',{ai:{sampleMatched:true,repairType:ctx.types[0].repairType}});
  assert.equal(ctx.data.typeIndex,1);
  ctx.restoreType();
  assert.equal(ctx.data.typeIndex,0);
});
test('业主更换描述后清除过期的自动类型',()=>{
  const {ctx}=fixture('owner','repair-create');
  ctx.suggestType('闭门器坏');
  ctx.suggestType('');
  assert.equal(ctx.data.typeIndex,-1);
});

test('员工语音报修问号和录音提示均指向绿色按钮', () => {
  const {ctx, notices} = fixture('staff', 'quick-repair');
  ctx.onHelp();
  assert.match(notices[0], /绿色.*按住说话/);
  const view = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/quick-repair/quick-repair.wxml'), 'utf8');
  assert.match(view, /按住.*绿色按钮/);
  assert.doesNotMatch(notices[0] + view, /蓝色按钮/);
});
