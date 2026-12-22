const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),ts=require('../node_modules/typescript');
const js=ts.transpileModule(fs.readFileSync(require.resolve('../miniprogram/utils/unread.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
function setup(){
  let token='a', me={familyCarPendingTemplate:'approval',subscribeTemplates:['work']};
  const calls=[], api={}, exports={};
  const settings={mainSwitch:true,itemSettings:{approval:'accept'}};
  const wx={getStorageSync:()=> '1',getSetting:({success})=>success({subscriptionsSetting:settings}),
    requestSubscribeMessage:async({tmplIds})=>{calls.push([...tmplIds]);return {approval:'accept'}}};
  api.subscribe=async ids=>calls.push('grant:'+ids.join());
  api.subscribeState=async()=>({approval:2});
  vm.runInNewContext(js,{exports,wx,getApp:()=>({getToken:()=>token}),require:()=>({notifications:api,getSession:async()=>({me})})});
  return {u:exports,calls,wx,api,settings,me,change:()=>{token='b'}};
}
test('预热不请求授权，审批点击同步补一次且回读，连点不重复',async()=>{
  const {u,calls}=setup();await u.primeSubscribeState();assert.equal(calls.length,0);
  const result=u.topUpFamilyQuietly();assert.deepEqual(calls,[['approval']]);
  assert.equal(u.topUpFamilyQuietly(),undefined);
  assert.equal(await result,2);assert.equal(u.topUpFamilyQuietly(),undefined);
  assert.deepEqual(calls,[['approval'],'grant:approval']);
});
test('未记住审批模板、关闭订阅、拒绝、无权限或换账号均不借用工单授权',async()=>{
  for(const mode of ['unset','off','reject','no-role','change']){
    const {u,calls,settings,me,change}=setup();
    if(mode==='unset')delete settings.itemSettings.approval;
    if(mode==='off')settings.mainSwitch=false;
    if(mode==='reject')settings.itemSettings.approval='reject';
    if(mode==='no-role')delete me.familyCarPendingTemplate;
    await u.primeSubscribeState();if(mode==='change')change();
    assert.equal(u.topUpFamilyQuietly(),undefined);assert.deepEqual(calls,[]);
  }
});
test('微信未允许、授权后换账号、额度已满都不写入',async()=>{
  for(const mode of ['reject','change','full']){
    const {u,calls,wx,change,api}=setup();
    if(mode==='full')api.subscribeState=async()=>({approval:20});
    wx.requestSubscribeMessage=async()=>{if(mode==='change')change();return {approval:mode==='reject'?'reject':'accept'}};
    await u.readFamilyReminder('approval');await u.topUpFamilyQuietly();
    assert.deepEqual(calls,[]);
  }
});
test('审批入口优先审批模板，单次点击不同时发起工单授权',async()=>{
  const {u,calls}=setup();await u.primeSubscribeState();u.topUpQuietly(true);
  assert.deepEqual(calls,[['approval']]);
});