const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),ts=require('typescript');
function fixture(){const state=[],requests=[],notes=[];let i=0,tree;const jsx=(type,props)=>({type,props}),react={useState(v){const n=i++;if(!(n in state))state[n]=typeof v==='function'?v():v;return[state[n],v=>state[n]=typeof v==='function'?v(state[n]):v]},useCallback:f=>f,useMemo:f=>f(),useEffect:()=>{}};function Modal(){}function Unknown(){}
const load=(filename,extra='')=>{const module={exports:{}};vm.runInNewContext(ts.transpileModule(fs.readFileSync(filename,'utf8')+extra,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText,{module,exports:module.exports,require(n){if(n==='react')return react;if(n==='react/jsx-runtime')return{jsx,jsxs:jsx};if(n==='@pms/api-client')return{request:async o=>{requests.push(o);return[]}};if(n==='@/lib/format')return{money:n=>'¥'+n};if(n==='@/lib/perm')return{can:()=>true};if(n==='@/components/ui')return{toast:s=>notes.push(s),ConfirmModal:Unknown,Loading:Unknown};if(n==='@/components/settings/parts')return{FormModal:Modal,ResultNote:Unknown,Toggle:Unknown};if(n==='@/lib/parking-pricing')return pricing;if(n==='@/lib/parking-fields')return load(path.resolve(__dirname,'../src/lib/parking-fields.ts'));return{default:Unknown}}});return module.exports};const pricing=load(path.resolve(__dirname,'../src/lib/parking-pricing.ts'));const mod=load(path.resolve(__dirname,'../src/pages/Standards.tsx'),'\nexport { GroupsTab };');const rule={id:6,name:'住户车-1',serviceType:'parking_monthly',communityId:2,enabled:true,unitPriceCents:15000,config:{priceMode:'table',vehicleClass:'住户车-1',tiers:[{months:1,amountCents:15000},{months:12,amountCents:150000}],parkingTargets:['local:phase2_parking'],isDefault:true}};const props={groups:[rule],all:[rule],targets:[],communities:[{id:2,name:'合成小区'}],cid:2,setCid:()=>{},counts:{},canEdit:true,reload:async()=>{}};const nodes=n=>!n||typeof n!=='object'?[]:[n,...[n.props?.children].flat(Infinity).flatMap(nodes)];const h={requests,notes,render(){i=0;tree=mod.GroupsTab(props);return nodes(tree)},field(label){return nodes(tree).find(n=>n.type==='input'&&n.props['aria-label']===label)},modal(){return nodes(tree).find(n=>n.type===Modal).props}};h.render().find(n=>n.type==='button'&&JSON.stringify(n.props.children).includes('编辑')).props.onClick();h.render();return h;}
test('收费标准由月单价和满减设置编辑，旧1/12月规则无损带出并保存新模型',async()=>{const h=fixture();assert.ok(h.field('停车月单价'),'应提供月单价输入，不再逐月填表');assert.equal(h.field('停车月单价').props.value,'150');assert.equal(h.field('满减周期月数').props.value,'12');assert.equal(h.field('减免月数').props.value,'2');const text=n=>n==null||typeof n==='boolean'?'':Array.isArray(n)?n.map(text).join(''):typeof n==='object'?text(n.props?.children):String(n);assert.ok(text(h.render()).includes('13个月'));await h.modal().onOk();assert.equal(h.requests.length,1);const d=h.requests[0].data;assert.equal(d.config.priceMode,'monthly');assert.equal(d.config.monthlyPriceCents,15000);assert.equal(d.config.discountCycleMonths,12);assert.equal(d.config.discountMonths,2);assert.deepEqual(Array.from(d.config.parkingTargets),['local:phase2_parking']);});
test('月单价清空不转换成免费，明确0可保存，满减越界拦截',async()=>{const h=fixture();h.field('停车月单价').props.onChange({target:{value:''}});h.render();await h.modal().onOk();assert.equal(h.requests.length,0);h.field('停车月单价').props.onChange({target:{value:'0'}});h.render();await h.modal().onOk();assert.equal(h.requests.at(-1).data.config.monthlyPriceCents,0);const b=fixture();b.field('减免月数').props.onChange({target:{value:'13'}});b.render();await b.modal().onOk();assert.equal(b.requests.length,0);});

test('前后端计价源码逐字节一致',()=>assert.equal(fs.readFileSync(path.resolve(__dirname,'../src/lib/parking-pricing.ts'),'utf8'),fs.readFileSync(path.resolve(__dirname,'../../api/src/modules/business/parking-pricing.ts'),'utf8')));

test('置业泊位按配置月价直乘，旧满减和套餐均不生效',()=>{
 const js=ts.transpileModule(fs.readFileSync(path.resolve(__dirname,'../src/lib/parking-pricing.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const exports={};vm.runInNewContext(js,{exports});
 for(const unit of [15000,16800]) for(const months of [1,12,13,60]){
  const cfg={vehicleClass:'置业泊位',priceMode:'monthly',monthlyPriceCents:unit,discountCycleMonths:12,discountMonths:2};
  assert.equal(exports.priceRule(months,unit,cfg).amountCents,months*unit);
 }
});

test('收费标准快捷新增置业泊位预填150元，修改单价后保存为零减免',async()=>{
 const h=fixture();
 const preset=h.render().find(n=>n.type==='button'&&n.props.title==='新增「置业泊位」车辆类别');
 assert.ok(preset);preset.props.onClick();h.render();
 assert.equal(h.field('停车月单价').props.value,'150');
 assert.equal(h.field('减免月数'),undefined);
 h.field('停车月单价').props.onChange({target:{value:'168'}});
 h.render();await h.modal().onOk();
 const rule=h.requests.at(-1).data;
 assert.equal(rule.config.vehicleClass,'置业泊位');
 assert.equal(rule.config.monthlyPriceCents,16800);
 assert.equal(rule.config.discountMonths,0);
});
