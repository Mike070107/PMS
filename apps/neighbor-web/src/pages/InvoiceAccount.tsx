import {useEffect,useRef,useState} from 'react';
import {request} from '@pms/api-client';
import {can} from '@/lib/perm';
import {useSession} from '@/lib/auth';
import {BaiwangLogin} from '@/components/cashier/CashierInvoice';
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
  const [record,setRecord]=useState<RecordView|null>(null),[fields,setFields]=useState<Fields>({});
  const [enabled,setEnabled]=useState(false),[dirty,setDirty]=useState(false),[saving,setSaving]=useState(false);
  const [errors,setErrors]=useState<Fields>({}),[note,setNote]=useState(''),[failed,setFailed]=useState(false);
  const [reload,setReload]=useState(0);
  const alive=useRef(true),form=useRef<HTMLFormElement>(null),submitting=useRef(false);
  function accept(v:RecordView){
    setRecord(v);setFields(hydrate(v.account));setEnabled(!!v.account.issuingEnabled);setDirty(false);setErrors({});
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
    const invalid:Fields={},catalog:Account['catalog']={};
    if((enabled||fields.phone)&&!/^1\d{10}$/.test(fields.phone))invalid.phone='请输入 11 位登录手机号';
    if((enabled||fields.tax)&&!/^(?:[0-9A-Z]{15}|[0-9A-Z]{17,18}|[0-9A-Z]{20})$/i.test(fields.tax))invalid.tax='请核对销方税号';
    for(const [key] of projects){
      const name=fields[key+'-name'].trim(),code=fields[key+'-code'].trim(),rate=fields[key+'-rate'].trim();
      if(enabled&&!name)invalid[key+'-name']='请填写百旺带分类简称的商品名';
      if((enabled||code)&&!/^\d{19}$/.test(code))invalid[key+'-code']='请输入 19 位税收分类编码';
      if((enabled||rate)&&(!/^\d{1,3}(\.\d{1,2})?$/.test(rate)||Number(rate)<=0||Number(rate)>100))invalid[key+'-rate']='请输入大于 0 且不超过 100 的税率';
      catalog[key]={spmcJc:name,spbm:code,rateBps:Math.round(Number(rate)*100)};
    }
    setErrors(invalid);
    if(Object.keys(invalid).length){form.current?.querySelector<HTMLInputElement>('#ia-'+Object.keys(invalid)[0])?.focus();return}
    submitting.current=true;setSaving(true);setNote('');
    try{
      const v=await request<RecordView>({url,method:'PUT',data:{revision:record.revision,loginPhone:fields.phone,sellerTaxId:fields.tax.toUpperCase(),issuingEnabled:enabled,catalog}});
      if(alive.current){accept(v);setNote(v.account.issuingEnabled?'配置已保存，正式开票已启用':'配置已保存，正式开票已关闭');setFailed(false)}
    }catch(e){if(alive.current){setNote(errorText(e));setFailed(true)}}
    finally{submitting.current=false;if(alive.current)setSaving(false)}
  }
  const field=(key:string,label:string,max:number,mode?:'numeric'|'decimal'|'tel')=><label className="ia-field" htmlFor={'ia-'+key}>
    <span>{label}</span><input id={'ia-'+key} value={fields[key]||''} onChange={e=>edit(key,e.target.value)} maxLength={max} inputMode={mode}
    aria-invalid={!!errors[key]} aria-describedby={errors[key]?'ia-error-'+key:undefined}/>{errors[key]&&<small id={'ia-error-'+key}>{errors[key]}</small>}</label>;
  return <div className="invoice-account"><header className="ph"><div><h1>开票账号配置</h1>{record&&<span>{record.tenantName}</span>}</div>
    {record&&<strong className={'tag '+(record.account.issuingEnabled?'ok':'mute')}>{record.account.issuingEnabled?'正式开票已启用':'正式开票未启用'}</strong>}</header>
    {!record?<div className="card ia-block" role="status">{note||'正在读取账号配置…'} {failed&&<button className="btn" onClick={()=>setReload(n=>n+1)}>重新读取</button>}</div>:
    <form ref={form} onSubmit={e=>{e.preventDefault();void save()}}>
      <fieldset className="card ia-block" disabled={!editable||saving}><legend>百旺登录与销方</legend>
        <div className="ia-identity">{field('phone','百旺登录手机号',11,'tel')}{field('tax','销售方纳税人识别号',20)}</div>
        <div className="ia-connect"><span>{record.connected?'PMS 后台已连接百旺':'百旺尚未连接'}</span></div>
      </fieldset>
      {editable&&record.account.loginPhone&&record.account.sellerTaxId&&!dirty&&<div className="card ia-auth"><BaiwangLogin onConnected={()=>setReload(n=>n+1)}/></div>}
      <fieldset className="card ia-block" disabled={!editable||saving}><legend>收费项目对应的百旺商品</legend>
        {projects.map(([key,label])=><div key={key} className="ia-row" role="group" aria-label={label}><b>{label}</b>
          {field(key+'-name','带分类简称的商品名称',100)}{field(key+'-code','税收分类编码',19,'numeric')}{field(key+'-rate','税率（%）',6,'decimal')}</div>)}
      </fieldset>
      <div className="card ia-actions"><div><label className="ia-enable"><input type="checkbox" checked={enabled} disabled={!editable||saving} onChange={e=>{setEnabled(e.target.checked);setDirty(true);setNote('')}}/>启用正式开票</label>
        <p>关闭时可保存草稿。启用后，收款成功会提示开票。</p></div>
        {editable&&<button className="btn p" disabled={saving||!dirty} type="submit">{saving?'正在保存…':'保存配置'}</button>}
      </div>{note&&<div className="ia-message" role={failed?'alert':'status'}>{note} {failed&&<button type="button" className="btn" onClick={()=>setReload(n=>n+1)}>读取已保存配置</button>}</div>}
    </form>}</div>;
}
