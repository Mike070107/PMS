import {useEffect,useRef,useState} from 'react';
import {flushSync} from 'react-dom';
import {request} from '@pms/api-client';
import {can} from '@/lib/perm';
import {useSession} from '@/lib/auth';
import BaiwangProductPicker,{type ListedProduct} from '@/components/cashier/BaiwangProductPicker';
import BaiwangSmsLogin from '@/components/cashier/BaiwangSmsLogin';
import './invoice-account.css';

const url='/fees/baiwang/account';
const projects=[['01','物业管理费'],['14','车辆管理费'],['04','泊位费'],['access_card','IC卡']];
type TaxRow=Omit<ListedProduct,'id'> & {id?:string};
const defaults:Record<string,string>={'01':'物业管理费','14':'车库管理费','04':'泊位费',access_card:'IC卡'};

// 旧草稿没有商品 ID，分类简称会随百旺更新。仅用完整商品名称匹配，禁止按包含关系取首行。
async function lookupProduct(key:string,previous?:TaxRow){
  const name=previous?.id?previous.spmc:defaults[key];
  const rows=await request<ListedProduct[]>({url:url+'/products',query:{term:name},timeout:20000});
  const exact=rows.filter(row=>row.spmc===name && (!previous?.id||row.id===previous.id));
  if(exact.length!==1)throw new Error(exact.length?'有多个同名商品，请从列表选择':'未找到「'+name+'」，请从列表选择');
  const row=exact[0];
  if((previous?.spbm&&previous.spbm!==row.spbm)||(previous?.rateBps&&previous.rateBps!==row.rateBps))
    throw new Error('分类编码或税率已变化，请核对后从列表选择');
  return row;
}
type Account={loginPhone:string;sellerTaxId:string;issuingEnabled?:boolean;catalog:Record<string,TaxRow>};
type RecordView={account:Account;revision:string;stored:boolean;tenantName:string;connected:boolean;connectionUnknown?:boolean};
type Fields=Record<string,string>;
const errorText=(e:unknown)=>e instanceof Error?e.message:'请求失败，请重试';
function hydrate(account:Account):Fields {
  const fields:Fields={phone:account.loginPhone,tax:account.sellerTaxId};
  for(const [key] of projects){
    const item=account.catalog[key];
    fields[key+'-name']=item?.spmcJc||'';fields[key+'-code']=item?.spbm||'';
    fields[key+'-rate']=item?.rateBps?String(item.rateBps/100):'';
  }
  return fields;
}
export default function InvoiceAccount(){
  const session=useSession();
  return <AccountForm key={JSON.stringify([session.generation,session.actingTenant?.id,session.user?.tenantId])} editable={can('invoice-account','edit')}/>;
}
function AccountForm({editable}:{editable:boolean}){
  const [choices,setChoices]=useState<Record<string,ListedProduct>>({});
  const [record,setRecord]=useState<RecordView|null>(null),[fields,setFields]=useState<Fields>({});
  const [enabled,setEnabled]=useState(false),[dirty,setDirty]=useState(false),[saving,setSaving]=useState(false);
  const [errors,setErrors]=useState<Fields>({}),[note,setNote]=useState(''),[failed,setFailed]=useState(false);
  const [reload,setReload]=useState(0);
  const [matching,setMatching]=useState(false),[summary,setSummary]=useState('');
  const [checking,setChecking]=useState(false);
  const [expanded,setExpanded]=useState(false);
  const busy=saving||matching||checking;
  async function recheck(){
    setChecking(true);
    try{
      const next=await request<RecordView>({url,timeout:30000});
      if(!alive.current)return;
      if(next.revision!==record?.revision)throw new Error('配置已变更，请核对后重新读取');
      setRecord(next);setFailed(false);setNote('');
    }catch(e){if(alive.current){setFailed(true);setNote(errorText(e))}}
    finally{if(alive.current)setChecking(false)}
  }
  const alive=useRef(true),form=useRef<HTMLFormElement>(null),submitting=useRef(false);
  function accept(v:RecordView){
    setExpanded(false);setChoices({});setSummary('');setRecord(v);setFields(hydrate(v.account));setEnabled(!!v.account.issuingEnabled);setDirty(false);setErrors({});
  }
  useEffect(()=>{
    alive.current=true;let current=true;
    request<RecordView>({url}).then(v=>{if(current){accept(v);setFailed(false);setNote('')}})
      .catch(e=>{if(current){setFailed(true);setNote(errorText(e))}});
    return ()=>{current=false;alive.current=false};
  },[reload]);
  async function matchProducts(){
    if(!record?.connected||identityChanged||!editable||submitting.current)return;
    submitting.current=true;setMatching(true);setNote('');setSummary('');
    const found:Record<string,ListedProduct>={},issues:Fields={};
    try{
      await Promise.all(projects.map(async ([key])=>{
        try{found[key]=await lookupProduct(key,choices[key]??record.account.catalog[key])}
        catch(e){issues[key+'-name']=errorText(e)}
      }));
      if(!alive.current)return;
      setChoices(v=>({...v,...found}));
      setErrors(issues);
      if(Object.keys(issues).length)setExpanded(true);
      const count=Object.keys(found).length;
      if(count)setDirty(true);
      setSummary('已匹配 '+count+' 项'+(count===projects.length?'，请核对后保存。':'，请核对下方标红的项目。'));
    }finally{
      submitting.current=false;
      if(alive.current)setMatching(false);
    }
  }
  function edit(key:string,value:string){
    setChoices({});setSummary('');
    setDirty(true);setNote('');setFields(v=>({...v,[key]:value}));setErrors(v=>({...v,[key]:''}));
  }
  async function save(){
    if(!record||submitting.current||!editable)return;
    const invalid:Fields={};
    if((enabled||fields.phone)&&!/^1\d{10}$/.test(fields.phone))invalid.phone='请输入 11 位登录手机号';
    if((enabled||fields.tax)&&!/^(?:[0-9A-Z]{15}|[0-9A-Z]{17,18}|[0-9A-Z]{20})$/i.test(fields.tax))invalid.tax='请核对销方税号';
    for(const [key] of projects){
      if(enabled&&record.connected&&!identityChanged&&(errors[key+'-name']||(!choices[key]&&!record.account.catalog[key]?.id)))
        invalid[key+'-name']=errors[key+'-name']||'请从百旺匹配或选择商品';
    }
    if(enabled&&(!record.connected||identityChanged)){setNote('请先关闭正式开票，保存账号并完成短信登录。');setFailed(false)}
    if(Object.keys(invalid).length){
      flushSync(()=>{setErrors(invalid);if(Object.keys(invalid).some(k=>k.endsWith('-name')))setExpanded(true)});
      form.current?.querySelector<HTMLElement>('[aria-invalid=true]:not(:disabled)')?.focus();return;
    }
    if(enabled&&(!record.connected||identityChanged))return
    setErrors({});
    submitting.current=true;setSaving(true);setNote('');
    try{
      const v=await request<RecordView>({url,method:'PUT',timeout:60000,data:{revision:record.revision,loginPhone:fields.phone,sellerTaxId:fields.tax.toUpperCase(),issuingEnabled:enabled,selections:Object.fromEntries(Object.entries(choices).map(([key,row])=>[key,{id:row.id,term:row.spmc}]))}});
      if(alive.current){accept(v);setNote(v.account.issuingEnabled?'配置已保存，正式开票已启用':'配置已保存，正式开票已关闭');setFailed(false)}
    }catch(e){if(alive.current){setNote(errorText(e));setFailed(true)}}
    finally{submitting.current=false;if(alive.current)setSaving(false)}
  }
  const field=(key:string,label:string,max:number,mode?:'numeric'|'decimal'|'tel')=><label className="ia-field" htmlFor={'ia-'+key}>
    <span>{label}</span><input id={'ia-'+key} value={fields[key]||''} onChange={e=>edit(key,e.target.value)} maxLength={max} inputMode={mode}
    aria-invalid={!!errors[key]} aria-describedby={errors[key]?'ia-error-'+key:undefined}/>{errors[key]&&<small id={'ia-error-'+key}>{errors[key]}</small>}</label>;
  const identityChanged=!!record&&(fields.phone!==record.account.loginPhone||fields.tax!==record.account.sellerTaxId);
  const loginHint=!editable?'需要「开票账号配置」的办理权限才能重新登录。':
    (!record?.account.loginPhone||!record.account.sellerTaxId||identityChanged)?'保存手机号和销方税号后，可获取登录验证码。':'';
  const missing=projects.filter(([key])=>errors[key+'-name']).length;
  return <main className="invoice-account">
    <div className="card ia-panel">
    <header className="ia-header">
      <span className="ia-icon" aria-hidden="true"><svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M5 3h14v18l-3.5-2-3.5 2-3.5-2L5 21zM9 8h6M9 12h6"/></svg></span>
      <div><h1>开票账号配置</h1>{record&&<p>{record.tenantName}</p>}</div>
      {record&&<span className={'ia-state '+(record.account.issuingEnabled?'ia-on':'')}>{record.account.issuingEnabled?'正式开票已启用':'正式开票未启用'}</span>}
    </header>
    {!record?<div className="ia-block" role="status">{note||'正在读取账号配置…'} {failed&&<button className="btn" onClick={()=>setReload(n=>n+1)}>重新读取</button>}</div>:
    <form ref={form} onSubmit={e=>{e.preventDefault();void save()}}>
      <fieldset className="ia-block ia-identity" aria-label="百旺登录与销方" disabled={!editable||busy}>
        {field('phone','百旺登录手机号',11,'tel')}{field('tax','销售方纳税人识别号',20)}
      </fieldset>
      <fieldset className="ia-block ia-auth" aria-label="百旺短信登录">
        <div className="ia-connect">
        <span className={record.connected?'ia-on':''}>{record.connected?'PMS 后台已连接百旺':record.connectionUnknown?'暂时无法核实百旺连接，请先重新检测。':'百旺尚未连接'}</span>
        {record.connectionUnknown&&<button type="button" className="btn" disabled={busy} onClick={()=>void recheck()}>{checking?'检测中…':'重新检测'}</button>}</div>
        {!record.connectionUnknown&&<BaiwangSmsLogin compact key={JSON.stringify([record.account.loginPhone,record.account.sellerTaxId,identityChanged])}
          connected={record.connected} disabledReason={loginHint} disabled={busy}
          onConnected={()=>{setRecord(v=>v?{...v,connected:true,connectionUnknown:false}:v);setNote('')}}/>}
      </fieldset>
      <div className="ia-block ia-enable-row"><div><label className="ia-enable"><input type="checkbox" checked={enabled} disabled={!editable||busy} onChange={e=>{
        setEnabled(e.target.checked);setDirty(true);setNote('');
        if(e.target.checked&&record.connected&&!identityChanged)void matchProducts();
        else if(!e.target.checked){setSummary('');setErrors(v=>Object.fromEntries(Object.entries(v).filter(([k])=>!k.endsWith('-name'))))}
        }}/>启用正式开票</label>
        <p>收款后提示开票，由收费员确认开具。</p></div></div>
      <div className="ia-block ia-catalog">
        <button type="button" className="ia-disclosure" aria-expanded={expanded} aria-controls="ia-products" onClick={()=>setExpanded(!expanded)}>
          <span>开票项目</span><span className={missing?'ia-danger':''}>{matching?'正在核对百旺商品…':missing?missing+' 项需确认':summary?'已完成核对，待保存':record.account.issuingEnabled?'已绑定百旺商品':'启用时自动匹配百旺商品'}</span><span aria-hidden="true">{expanded?'收起 ▴':'查看 ▾'}</span>
        </button>
        <fieldset id="ia-products" hidden={!expanded} disabled={!editable||busy} aria-label="收费项目对应的百旺商品">
        {editable&&<div className="ia-match">
          <button type="button" className="btn" disabled={!!loginHint||!record.connected||busy} onClick={()=>void matchProducts()}>
            {matching?'正在查询百旺…':'从百旺匹配商品'}
          </button>
          <span role="status">{matching?'正在核对商品名称、分类编码和税率。':summary||
            (!record.connected||identityChanged?'保存账号并完成短信登录后，再匹配商品。':'已选商品按原档案核对，重名或税率变化时需确认。')}</span>
        </div>}
        {projects.map(([key,label])=><div key={key} className="ia-row" role="group" aria-label={label}><b>{label}</b>
          <BaiwangProductPicker url={url+'/products'} label={label+'对应的百旺商品'} current={choices[key]?.spmcJc||fields[key+'-name']} error={errors[key+'-name']} disabled={!editable||!record.connected||fields.phone!==record.account.loginPhone||fields.tax!==record.account.sellerTaxId}
            onSelect={item=>{setSummary('');setChoices(v=>({...v,[key]:item}));setDirty(true);setNote('');setErrors(v=>({...v,[key+'-name']:''}))}}/>
          <div>税收分类编码<small>{choices[key]?.spbm||fields[key+'-code']||'—'}</small></div><div>税率<small>{choices[key]?choices[key].rateBps/100+'%':fields[key+'-rate']?fields[key+'-rate']+'%':'—'}</small></div></div>)}
        </fieldset>
      </div>
      <div className="ia-block ia-actions">
        {note&&<div className="ia-message" role={failed?'alert':'status'}>{note} {failed&&<button type="button" className="btn" onClick={()=>setReload(n=>n+1)}>读取已保存配置</button>}</div>}
        {editable&&<button className="btn p" disabled={busy||!dirty} type="submit">{saving?'正在保存…':'保存配置'}</button>}
      </div>
    </form>}</div></main>;
}
