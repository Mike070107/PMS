const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {createRequire}=require('node:module');
const apiRequire=createRequire(path.resolve(__dirname,'../../api/package.json'));
const ts=apiRequire('typescript');
const crop=apiRequire(path.resolve(__dirname,'../miniprogram/utils/crop.ts'));
const meter=apiRequire(path.resolve(__dirname,'../miniprogram/utils/meter.ts'));
function fixture({render=async()=>'/crop.png',locate=async()=>({latitude:31.2,longitude:121.4,accuracy:8,capturedAt:Date.now()}),metadata=async()=>({status:'missing',photoTakenAt:null,photoTakenAtIso:null})}={}) {
 const stack=[];
 let definition, request, submission, submissions = 0;
 const originalKey='uploads/original.jpg';
 const client={upload:{uploadTempFile:async()=>({objectKey:'uploads/crop.png'})},meters:{
   ocr:async(_id,data)=>{request=data;return {ok:true,provider:'llm',value:881,digits:'00881',confidence:80,needsReview:true,candidates:[{digits:'00881',value:881,score:.8}],texts:'raw'};},
   createReading:async(_id,data)=>{submissions++;submission=data;return {reading:{readingValueText:'00881'}};},
 }};
 const wx={showToast:()=>{},pageScrollTo:()=>{},showModal:async()=>({confirm:true}),vibrateShort:()=>{},getFileSystemManager:()=>({unlink:()=>{}})};
 const source=fs.readFileSync(path.resolve(__dirname,'../miniprogram/pages/meter-read/meter-read.ts'),'utf8');
 const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
 vm.runInNewContext(code,{exports:{},getCurrentPages:()=>stack,Page:config=>definition=config,wx,setTimeout,clearTimeout,console,require:name=>{
   if(name==='@pms/api-client')return client;
   if(name==='@pms/shared-types')return {...apiRequire(path.resolve(__dirname,'../../../packages/shared-types/src/geo.ts')),...apiRequire(path.resolve(__dirname,'../../../packages/shared-types/src/meter-capture.ts'))};
   if(name.endsWith('/meter-photo-metadata'))return {readPhotoMetadata:metadata};
   if(name.endsWith('/crop'))return crop;
   if(name.endsWith('/meter'))return meter;
   if(name.endsWith('/meter-location'))return {getMeterLocation:locate};
   if(name.endsWith('/meter-crop'))return {};
   if(name.endsWith('/meter-crop-canvas'))return {renderMeterCrop:render};
   if(name.endsWith('/session'))return {getSession:async()=>({canSeeMeters:true,canSubmitReading:true})};
   throw Error(name);
 }});
 const page={...definition,data:{...definition.data},setData(change,callback){Object.assign(this.data,change);callback?.();}};
 Object.assign(page.data,{id:1,canSubmit:true,photoKey:originalKey,photoPath:'/original.jpg',photoWidth:1200,photoHeight:2000,photoDisplayWidth:300,photoDisplayHeight:500,
   meter:{meterNo:'W-1',integerDigits:5,decimalDigits:0,lastReadingValue:null,initialReading:null,unit:'m³'},cropOpen:true});
 return {page,client,wx,stack,get submissions(){return submissions;},get request(){return request;},get submission(){return submission;}};
}
test('空读数继续：字段错误、焦点，保留原图和弹层',()=>{
 const {page}=fixture();page.onUseCropResult();assert.match(page.data.valueError,/请填写/);assert.equal(page.data.cropValueFocus,true);assert.equal(page.data.cropOpen,true);assert.equal(page.data.photoKey,'uploads/original.jpg');
});
test('修正读数字段只清该字段错误，不清备注和识别失败信息',()=>{
 const {page}=fixture();Object.assign(page.data,{valueError:'必填',error:'AI未识别',note:'过渡字轮'});page.onCropValueInput({detail:{value:'00881'}});
 assert.equal(page.data.valueError,'');assert.equal(page.data.note,'过渡字轮');assert.equal(page.data.error,'AI未识别');assert.equal(page.data.valueText,'00881');
});
test('红框图独立识别，提交和留档保持全景原图',async()=>{
 const f=fixture();await f.page.recognizeRoi();assert.equal(f.request.imageKey,'uploads/original.jpg');assert.equal(f.request.recognitionImageKey,'uploads/crop.png');
 await f.page.submit();assert.equal(f.submission.photoKey,'uploads/original.jpg');assert.equal(f.submission.ocr.raw.recognitionImageKey,'uploads/crop.png');
});
test('取消裁切等待后，迟到结果不会触发上传识别或覆盖输入',async()=>{
 let resolve;const f=fixture({render:()=>new Promise(r=>resolve=r)});const pending=f.page.recognizeRoi();f.page.onCancelRecognition();f.page.onCropValueInput({detail:{value:'00999'}});resolve('/crop.png');await pending;
 assert.equal(f.request,undefined);assert.equal(f.page.data.valueText,'00999');assert.equal(f.page.data.recognizing,false);
});


test('拍照定位：定位中可见，失败清空旧坐标，重试成功保存GCJ02坐标及精度',async()=>{
 let reject;const f=fixture({locate:()=>new Promise((_r,j)=>reject=j)});f.page.data.location={latitude:30,longitude:120};const wait=f.page.initLocation();
 assert.equal(f.page.data.locationStatus,'loading');assert.equal(f.page.data.location.latitude,undefined);reject(Error('定位权限被拒绝'));await wait;
 assert.equal(f.page.data.locationStatus,'failed');assert.match(f.page.data.locationText,/权限/);
});
test('拍照定位：后发定位优先，过期回调不能覆盖新坐标；重拍清空旧坐标',async()=>{
 const callbacks=[];const f=fixture({locate:()=>new Promise(r=>callbacks.push(r))});
 const first=f.page.initLocation();const second=f.page.initLocation();callbacks[1]({latitude:31,longitude:121,accuracy:6,capturedAt:Date.now()});await second;
 callbacks[0]({latitude:30,longitude:120,accuracy:5,capturedAt:Date.now()});await first;assert.equal(f.page.data.location.latitude,31);
 f.page.onRetake();assert.equal(f.page.data.location.latitude,undefined);assert.equal(f.page.data.locationStatus,'idle');
});
test('拍照定位：提交前补取定位，坐标和精度进入原有保存接口',async()=>{
 const f=fixture();f.page.data.valueText='00881';await f.page.submit();assert.equal(f.submission.latitude,31.2);assert.equal(f.submission.longitude,121.4);assert.equal(f.submission.accuracy,8);
});


test('相册有GPS：不请求当前位置，保存照片GPS、来源和拍摄时间，提交前不刷新成设备位置',async()=>{
 let deviceCalls=0;const f=fixture({locate:async()=>{deviceCalls++;throw Error('不得请求');},metadata:async()=>({status:'ready',latitude:31.2,longitude:121.4,accuracy:12,photoTakenAt:'2026-11-03 09:10:11 +08:00',photoTakenAtIso:'2026-11-03T01:10:11.000Z'})});
 await f.page.resolvePhotoEvidence('/original.jpg','album');assert.equal(deviceCalls,0);assert.equal(f.page.data.captureEvidence.locationSource,'photo_exif');assert.equal(f.page.data.captureEvidence.originalLatitude,31.2);assert.notEqual(f.page.data.location.latitude,31.2);
 f.page.data.valueText='00881';await f.page.submit();assert.equal(deviceCalls,0);assert.equal(f.submission.ocr.raw.captureEvidence.locationSource,'photo_exif');assert.equal(f.submission.ocr.raw.captureEvidence.photoTakenAtIso,'2026-11-03T01:10:11.000Z');
});
test('相册无GPS：显示照片无定位，清除旧设备坐标；即使提交/重试也不调用手机定位',async()=>{
 let calls=0;const f=fixture({locate:async()=>{calls++;throw Error('不应获取设备位置');}});f.page.data.location={latitude:30,longitude:120};await f.page.resolvePhotoEvidence('/original.jpg','album');assert.match(f.page.data.locationText,/照片无定位/);assert.equal(f.page.data.location.latitude,undefined);await f.page.initLocation();f.page.data.valueText='00881';await f.page.submit();assert.equal(calls,0);assert.equal(f.submission.latitude,undefined);assert.equal(f.submission.ocr.raw.captureEvidence.locationSource,'none');
});
test('相册元数据迟到不能覆盖新照片；未支持格式不谎报为照片无GPS',async()=>{
 let resolve;const f=fixture({metadata:()=>new Promise(r=>resolve=r)});const pending=f.page.resolvePhotoEvidence('/old.jpg','album');f.page.onRetake();resolve({status:'ready',latitude:31,longitude:121,photoTakenAt:null,photoTakenAtIso:null});await pending;assert.equal(f.page.data.location.latitude,undefined);
 const g=fixture({metadata:async()=>({status:'unsupported',photoTakenAt:null,photoTakenAtIso:null})});await g.page.resolvePhotoEvidence('/image.webp','album');assert.match(g.page.data.locationText,/格式/);assert.equal(g.page.data.captureEvidence.locationStatus,'unsupported');
});

test('连续点击确认提交只登记一次，成功后不重复提交', async () => {
  const f = fixture();
  Object.assign(f.page.data, { valueText: '00881', mode: 'preview', cropOpen: false });
  await Promise.all([f.page.submit(), f.page.submit()]);
  await f.page.submit();
  assert.equal(f.submissions, 1);
  assert.equal(f.page.data.mode, 'done');
});

test('微信扫一扫传入编码的 scene，按设备码定位唯一仪表并显示抄表页',async()=>{
  const {page,client,wx}=fixture();
  wx.setNavigationBarTitle=()=>{};
  client.meters.lookup=async code=>{
    assert.equal(code,'M.42.0015');
    return {rows:[{id:42}]};
  };
  client.meters.detail=async id=>({meter:{id,status:'active',meterNo:'201306075915',meterTypeLabel:'电表'},readings:[]});
  await page.onLoad({scene:encodeURIComponent('m=M.42.0015')});
  assert.equal(page.data.error,'');
  assert.equal(page.data.meter.id,42);
  assert.equal(page.data.canSubmit,true);
});

test('裁剪页主操作始终在滚动内容外，预览按容器实测并保持红框比例',()=>{
 const {page}=fixture();
 const root=__dirname+'/../miniprogram/pages/meter-read/meter-read';
 const markup=fs.readFileSync(root+'.wxml','utf8').split('class="crop-screen"')[1];
 assert.equal(markup.split('class="crop-actions"').length,2);
 assert.ok(markup.lastIndexOf('</scroll-view>')<markup.indexOf('class="crop-actions"'));
 assert.match(fs.readFileSync(root+'.wxss','utf8'),/env\(safe-area-inset-bottom/);
 Object.assign(page.data,{photoDisplayWidth:300,photoDisplayHeight:500,imgX:42,imgY:-32,imgScale:1.5,imgRotate:90});
 const before=page.frameRoi();
 page.fitCropStage(320,250);
 assert.equal(page.data.photoDisplayWidth,150);
 assert.equal(page.data.photoDisplayHeight,250);
 assert.equal(page.data.imgX,21);
 assert.equal(page.data.imgY,-16);
 assert.deepEqual(page.frameRoi(),before);
});

test('确认页操作独立于正文，重新进入收起详情，保留读数和备注',()=>{
 const {page}=fixture();
 const markup=fs.readFileSync(__dirname+'/../miniprogram/pages/meter-read/meter-read.wxml','utf8');
 const panel=markup.split('class="reading-review"')[1].split('<!-- 成功 -->')[0];
 assert.ok(panel.lastIndexOf('</scroll-view>') < panel.indexOf('class="review-footer"'));
 assert.match(panel,/class="review-footer"[\s\S]*bindtap="onRetake"[\s\S]*bindtap="submit"/);
 Object.assign(page.data,{valueText:'00881',note:'核对底数',reviewExpanded:true});
 page.onUseCropResult();
 assert.equal(page.data.reviewExpanded,false);
 assert.equal(page.data.cropOpen,false);
 page.toggleReviewDetails();
 assert.equal(page.data.reviewExpanded,true);
 assert.equal(page.data.note,'核对底数');
 assert.equal(page.data.valueText,'00881');
});

test('键盘打开时抬高操作栏并滚到当前输入项，关闭后释放占位',()=>{
 const {page}=fixture();
 for(const anchor of ['review-values','review-note']){
   page.onReviewKeyboard({type:'keyboardheightchange',detail:{height:298},currentTarget:{dataset:{anchor}}});
   assert.equal(page.data.reviewKeyboard,298);
   assert.equal(page.data.reviewAnchor,anchor);
   page.closeReviewKeyboard();
   assert.equal(page.data.reviewKeyboard,0);
   assert.equal(page.data.reviewAnchor,'');
 }
});

test('成功回执不重复拍照资料，操作栏在滚动正文之外',()=>{
 const wxml=fs.readFileSync(__dirname+'/../miniprogram/pages/meter-read/meter-read.wxml','utf8');
 const receipt=wxml.split('<!-- 成功 -->')[1].split('<view wx:else class="empty-state">')[0];
 assert.ok(receipt.includes('class="receipt-body"'));
 assert.ok(receipt.lastIndexOf('</scroll-view>')<receipt.indexOf('class="review-footer"'));
 assert.match(receipt,/bindtap="onOpenDetail"[\s\S]*bindtap="onContinue"/);
 assert.doesNotMatch(receipt,/自动出账/);
});

test('扫码直达和档案入口可继续抄下一块，已有仪表列表则退回原列表',()=>{
 const {page,wx,stack}=fixture();
 const actions=[];
 wx.navigateBack=({delta})=>actions.push(delta);
 wx.redirectTo=({url})=>actions.push(url);
 stack.push({route:'pages/meter-read/meter-read'});
 page.onContinue();
 stack.unshift({route:'pages/meter-detail/meter-detail'});
 page.onContinue();
 stack.unshift({route:'pages/meters/meters'});
 page.onContinue();
 assert.deepEqual(actions,['/pages/meters/meters','/pages/meters/meters',2]);
});

test('微信扫停用表仅打开档案，不引导提交；成功页查看历史直接打开记录',async()=>{
 const {page,client,wx}=fixture();
 const urls=[];
 wx.redirectTo=({url})=>urls.push(url);
 client.meters.lookup=async()=>({rows:[{id:42}]});
 client.meters.detail=async id=>({meter:{id,status:'disabled'},readings:[]});
 await page.onLoad({scene:'m=M.42.0015'});
 assert.deepEqual(urls,['/pages/meter-detail/meter-detail?id=42']);
 page.onOpenDetail();
 assert.equal(urls[1],'/pages/meter-detail/meter-detail?id=42&tab=readings');
});

test('档案编辑、复核、收款仅正文可滚动，操作区不覆盖字段',()=>{
 const markup=fs.readFileSync(__dirname+'/../miniprogram/pages/meter-detail/meter-detail.wxml','utf8');
 for(const key of ['archive','review','pay']){
   const fields=markup.split('scroll-into-view="{{'+key+'Anchor}}"')[1];
   assert.ok(fields);
   assert.ok(fields.indexOf('</scroll-view>')<fields.indexOf('form-dock'));
 }
});

test('取景补光默认关闭，拍摄防重入，拍完关灯并保留现场来源',()=>{
 const {page,wx}=fixture();
 let shot,photo,count=0;
 wx.createCameraContext=()=>({takePhoto(o){shot=o;count++}});
 page.handlePhoto=(...args)=>photo=args;
 page.openViewfinder();
 assert.equal(page.data.torch,false);
 page.cameraReady();page.toggleTorch();assert.equal(page.data.torch,true);
 page.captureMeter();page.captureMeter();assert.equal(count,1);
 shot.success({tempImagePath:'/meter.jpg'});
 assert.deepEqual(photo,['/meter.jpg','camera']);
 assert.equal(page.data.torch,false);assert.equal(page.data.viewfinder,false);
});
test('切后台、异常和取消释放补光，旧拍照回调不能覆盖新取景',()=>{
 const {page,wx}=fixture();let shot;
 wx.createCameraContext=()=>({takePhoto(o){shot=o}});
 page.handlePhoto=()=>assert.fail('旧照片');
 page.openViewfinder();page.cameraReady();page.toggleTorch();page.captureMeter();
 page.onHide();assert.equal(page.data.torch,false);
 page.openViewfinder();shot.success({tempImagePath:'old.jpg'});assert.equal(page.data.viewfinder,true);
 page.cameraReady();page.toggleTorch();page.cameraError();
 assert.equal(page.data.torch,false);assert.equal(page.data.viewfinder,false);
});
test('核对页仅展示格式化识别值，手改后保留初始识别结果及后台证据',async()=>{
 const f=fixture();
 const raw='{"reading":"00881.20","confidence":80}';
 f.page.data.meter.decimalDigits=2;
 f.client.meters.ocr=async()=>({ok:true,value:881.2,digits:'0088120',texts:raw,candidates:[{digits:'0088120',value:881.2}]});
 await f.page.recognizeRoi();
 f.page.onCropValueInput({detail:{value:'00881.30'}});
 assert.equal(f.page.data.recognizedReading,'00881.20');
 assert.equal(f.page.data.ocr.texts,raw);
 const view=fs.readFileSync(path.resolve(__dirname,'../miniprogram/pages/meter-read/meter-read.wxml'),'utf8');
 assert.doesNotMatch(view,/ocr\.texts|识别原文/);
 assert.match(view,/recognizedReading/);
});
