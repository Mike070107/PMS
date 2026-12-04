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
type TaxRow={spmcJc:string;spbm:string;rateBps:number};
type Account={loginPhone:string;sellerTaxId:string;issuingEnabled?:boolean;catalog:Record<string,TaxRow>};
type RecordView={account:Account;revision:string;stored:boolean;tenantName:string;connected:boolean};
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
  return <AccountForm key={JSON.stringify([session.generation,session.actingTenant?.id,session.user?.tenantId])} editable={can('settings','edit')}/>;
}
function AccountForm({editable}:{editable:boolean}){
  const [choices,setChoices]=useState<Record<string,ListedProduct>>({});
  const [record,setRecord]=useState<RecordView|null>(null),[fields,setFields]=useState<Fields>({});
  const [enabled,setEnabled]=useState(false),[dirty,setDirty]=useState(false),[saving,setSaving]=useState(false);
  const [errors,setErrors]=useState<Fields>({}),[note,setNote]=useState(''),[failed,setFailed]=useState(false);
  const [reload,setReload]=useState(0);
  const alive=useRef(true),form=useRef<HTMLFormElement>(null),submitting=useRef(false);
  function accept(v:RecordView){
    setChoices({});setRecord(v);setFields(hydrate(v.account));setEnabled(!!v.account.issuingEnabled);setDirty(false);setErrors({});
  }
  useEffect(()=>{
    alive.current=true;let current=true;
    request<RecordView>({url}).then(v=>{if(current){accept(v);setFailed(false);setNote('')}})
      .catch(e=>{if(current){setFailed(true);setNote(errorText(e))}});
    return ()=>{current=false;alive.current=false};
  },[reload]);
  function edit(key:string,value:string){
    setDirty(true);setNote('');setFields(v=>({...v,[key]:value}));setErrors(v=>({...v,[key]:''}));
  }
  async function save(){
    if(!record||submitting.current||!editable)return;
    const invalid:Fields={};
    if((enabled||fields.phone)&&!/^1\d{10}$/.test(fields.phone))invalid.phone='请输入 11 位登录手机号';
    if((enabled||fields.tax)&&!/^(?:[0-9A-Z]{15}|[0-9A-Z]{17,18}|[0-9A-Z]{20})$/i.test(fields.tax))invalid.tax='请核对销方税号';
    for(const [key] of projects){
      if(enabled&&!choices[key]&&!record.account.catalog[key]?.spbm)invalid[key+'-name']='请选择百旺商品';
    }
    if(Object.keys(invalid).length){
      flushSync(()=>setErrors(invalid));
      form.current?.querySelector<HTMLElement>('[aria-invalid=true]:not(:disabled)')?.focus();return;
    }
    setErrors({});
    submitting.current=true;setSaving(true);setNote('');
    try{
      const v=await request<RecordView>({url,method:'PUT',data:{revision:record.revision,loginPhone:fields.phone,sellerTaxId:fields.tax.toUpperCase(),issuingEnabled:enabled,selections:Object.fromEntries(Object.entries(choices).map(([key,row])=>[key,{id:row.id,term:row.spmc}]))}});
      if(alive.current){accept(v);setNote(v.account.issuingEnabled?'配置已保存，正式开票已启用':'配置已保存，正式开票已关闭');setFailed(false)}
    }catch(e){if(alive.current){setNote(errorText(e));setFailed(true)}}
    finally{submitting.current=false;if(alive.current)setSaving(false)}
  }
  const field=(key:string,label:string,max:number,mode?:'numeric'|'decimal'|'tel')=><label className="ia-field" htmlFor={'ia-'+key}>
    <span>{label}</span><input id={'ia-'+key} value={fields[key]||''} onChange={e=>edit(key,e.target.value)} maxLength={max} inputMode={mode}
    aria-invalid={!!errors[key]} aria-describedby={errors[key]?'ia-error-'+key:undefined}/>{errors[key]&&<small id={'ia-error-'+key}>{errors[key]}</small>}</label>;
  const identityChanged=!!record&&(fields.phone!==record.account.loginPhone||fields.tax!==record.account.sellerTaxId);
  const loginHint=!editable?'需要开票账号配置编辑权限才能重新登录。':
    (!record?.account.loginPhone||!record.account.sellerTaxId||identityChanged)?'请先填写百旺登录手机号和销方税号，点击「保存配置」后即可获取验证码。':'';
  return <div className="invoice-account"><header className="ph"><div><h1>开票账号配置</h1>{record&&<span>{record.tenantName}</span>}</div>
    {record&&<strong className={'tag '+(record.account.issuingEnabled?'ok':'mute')}>{record.account.issuingEnabled?'正式开票已启用':'正式开票未启用'}</strong>}</header>
    {!record?<div className="card ia-block" role="status">{note||'正在读取账号配置…'} {failed&&<button className="btn" onClick={()=>setReload(n=>n+1)}>重新读取</button>}</div>:
    <form ref={form} onSubmit={e=>{e.preventDefault();void save()}}>
      <fieldset className="card ia-block" disabled={!editable||saving}><legend>百旺登录与销方</legend>
        <div className="ia-identity">{field('phone','百旺登录手机号',11,'tel')}{field('tax','销售方纳税人识别号',20)}</div>
      </fieldset>
      <fieldset className="card ia-block ia-auth"><legend>百旺短信登录</legend>
        <p className="ia-connect">{record.connected?'PMS 后台已连接百旺':'百旺尚未连接'}</p>
        <BaiwangSmsLogin key={JSON.stringify([record.account.loginPhone,record.account.sellerTaxId,identityChanged])}
          connected={record.connected} disabledReason={loginHint} disabled={saving}
          onConnected={()=>setRecord(v=>v?{...v,connected:true}:v)}/>
      </fieldset>
      <fieldset className="card ia-block" disabled={!editable||saving}><legend>收费项目对应的百旺商品</legend>
        {projects.map(([key,label])=><div key={key} className="ia-row" role="group" aria-label={label}><b>{label}</b>
          <BaiwangProductPicker url={url+'/products'} label={label+'对应的百旺商品'} current={choices[key]?.spmcJc||fields[key+'-name']} invalid={!!errors[key+'-name']} disabled={!record.connected||fields.phone!==record.account.loginPhone||fields.tax!==record.account.sellerTaxId}
            onSelect={item=>{setChoices(v=>({...v,[key]:item}));setDirty(true);setNote('');setErrors(v=>({...v,[key+'-name']:''}))}}/>
          <div>税收分类编码<small>{choices[key]?.spbm||fields[key+'-code']||'—'}</small></div><div>税率<small>{choices[key]?choices[key].rateBps/100+'%':fields[key+'-rate']?fields[key+'-rate']+'%':'—'}</small></div></div>)}
      </fieldset>
      <div className="card ia-actions"><div><label className="ia-enable"><input type="checkbox" checked={enabled} disabled={!editable||saving} onChange={e=>{setEnabled(e.target.checked);setDirty(true);setNote('')}}/>启用正式开票</label>
        <p>关闭时可保存草稿。启用后，收款成功会提示开票。</p></div>
        {editable&&<button className="btn p" disabled={saving||!dirty} type="submit">{saving?'正在保存…':'保存配置'}</button>}
      </div>{note&&<div className="ia-message" role={failed?'alert':'status'}>{note} {failed&&<button type="button" className="btn" onClick={()=>setReload(n=>n+1)}>读取已保存配置</button>}</div>}
    </form>}</div>;
}
