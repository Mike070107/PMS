const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');const vm=require('node:vm');const {createRequire}=require('node:module');const req=createRequire(path.resolve(__dirname,'../../api/package.json'));const ts=req('typescript');
function fixture({canReview=true,fail=false}={}){let config;let calls=0;let map;let refresh=0;const row={id:9,status:'pending',readingValueText:'02410',readingValue:2410,unit:'m³',readAt:'2026-10-31T00:00:00+08:00',latitude:0,longitude:0,gpsAccuracy:10,reviewNote:'',photoUrl:'original.jpg'};
 const wx={pageScrollTo:()=>{},showToast:()=>{},openLocation:point=>map=point};const client={METER_READING_STATUS_LABELS:{pending:'待复核',confirmed:'已复核',void:'已作废'},meters:{reviewReading:async(id,payload)=>{calls++;if(fail)throw Error('网络失败');return {reading:{...row,readingValue:payload.readingValue,readingValueText:'02411',status:'confirmed'},charge:null};},reading:async()=>({reading:row})}};
 vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.resolve(__dirname,'../miniprogram/pages/meter-detail/meter-detail.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,{exports:{},Page:x=>config=x,wx,console,require:name=>name==='@pms/shared-types'?req(path.resolve(__dirname,'../../../packages/shared-types/src/meter-capture.ts')):name==='@pms/api-client'?client:name.endsWith('/meter')?req(path.resolve(__dirname,'../miniprogram/utils/meter.ts')):{}});
 const page={...config,data:{...config.data,canSubmit:canReview,detail:{readings:[row],meter:{latitude:31,longitude:121}}},setData(x,callback){Object.assign(this.data,x);callback?.();},load:async()=>{refresh++;}};
 return {page,row,get calls(){return calls;},get map(){return map;},get refresh(){return refresh;},open:()=>page.onReview({currentTarget:{dataset:{id:9}}})};}
test('小程序复核：确认后变为已复核详情，重复点击不重复复核',async()=>{const f=fixture();f.open();f.page.onReviewValue({detail:{value:'02411'}});await f.page.onSubmitReview();assert.equal(f.calls,1);assert.equal(f.page.data.reviewTarget.status,'confirmed');assert.equal(f.page.data.reviewTarget.statusLabel,'已复核');assert.equal(f.refresh,1);await f.page.onSubmitReview();assert.equal(f.calls,1);});
test('小程序复核：空读数就近错误，失败保留输入，无编辑权限不调用',async()=>{const f=fixture({fail:true});f.open();f.page.onReviewValue({detail:{value:''}});await f.page.onSubmitReview();assert.ok(f.page.data.reviewValueError);assert.equal(f.calls,0);f.page.onReviewValue({detail:{value:'02411'}});await f.page.onSubmitReview();assert.equal(f.page.data.reviewValue,'02411');assert.match(f.page.data.reviewError,/网络/);const g=fixture({canReview:false});g.open();await g.page.onSubmitReview();assert.equal(g.calls,0);});
test('小程序定位图标打开该次抄表坐标，不使用档案坐标，0坐标合法',()=>{const f=fixture();f.page.onReadingLocation({currentTarget:{dataset:{id:9}}});assert.equal(f.map.latitude,0);assert.equal(f.map.longitude,0);});

test('切换档案页与待复核筛选时保留编辑中的表单', () => {
  const { page } = fixture();
  page.data.canEditArchive = true;
  const form = {name: '南区表位', latitude: 31, longitude: 121};
  page.data.form = form;
  page.onEditArchive();
  assert.equal(page.data.editingArchive, true);
  page.onTab({currentTarget: {dataset: {tab: 'readings'}}});
  page.onPendingOnly();
  assert.equal(page.data.pendingOnly, true);
  page.onEditArchive();
  assert.equal(page.data.tab, 'archive');
  assert.equal(page.data.form, form);
  page.onCancelArchive();
  assert.equal(page.data.editingArchive, false);
  assert.equal(page.data.form.name, '');
});
