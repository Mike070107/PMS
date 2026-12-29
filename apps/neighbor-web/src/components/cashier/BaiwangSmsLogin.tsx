import {useEffect,useRef,useState} from 'react';
import {request} from '@pms/api-client';
import './baiwang-sms-login.css';

interface Props {
  compact?:boolean;
  connected?:boolean;
  disabledReason?:string;
  disabled?:boolean;
  onConnected:()=>void;
}

export default function BaiwangSmsLogin({compact,connected,disabledReason,disabled,onConnected}:Props){
  const [sent,setSent]=useState(false),[code,setCode]=useState(''),[busy,setBusy]=useState(false);
  const [message,setMessage]=useState(''),[error,setError]=useState(false);
  const input=useRef<HTMLInputElement>(null),pending=useRef(false),mounted=useRef(false);
  useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false}},[]);
  useEffect(()=>{if(sent&&!busy)input.current?.focus()},[sent,busy]);
  const blocked=Boolean(disabledReason||disabled||busy);
  const valid=/^\d{4,8}$/.test(code);
  async function connect(login:boolean){
    if(blocked||pending.current||(login&&(!sent||!valid)))return;
    pending.current=true;setBusy(true);setMessage('');setError(false);
    try{
      const result=await request<{sessionSaved?:boolean}>({method:'POST',url:'/fees/baiwang/connection/'+(login?'login':'sms'),data:login?{code}:{}});
      if(!mounted.current)return;
      setCode('');setSent(!login);
      if(login&&result?.sessionSaved===false){
        setError(true);setMessage('百旺已连接，但认证未能保存。请联系管理员检查服务端存储，当前仍可开票。');
      }else setMessage(login?'百旺已连接':'验证码已发往已保存的百旺登录手机号');
      if(login)onConnected();
    }catch(e){
      if(mounted.current){setError(true);setMessage(e instanceof Error?e.message:'请求失败，请重试')}
    }finally{pending.current=false;if(mounted.current)setBusy(false)}
  }
  return <div className="bw-sms">
    {disabledReason?<p>{disabledReason}</p>:!compact&&connected&&!sent&&<p>点击「重新登录」会向百旺登录手机号发送验证码。</p>}
    <div className="bw-sms-controls">
      <button type="button" className="btn" disabled={blocked} onClick={()=>void connect(false)}>{sent?'重新获取验证码':connected?'重新登录':'获取登录验证码'}</button>
      {(!compact||sent)&&<><label>短信验证码<input ref={input} autoComplete="one-time-code" inputMode="numeric" maxLength={8}
        disabled={blocked||!sent} value={code} onChange={e=>setCode(e.target.value)}
        onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();if(valid)void connect(true)}}}/></label>
      <button type="button" className="btn p" disabled={blocked||!sent||!valid} onClick={()=>void connect(true)}>连接百旺</button></>}
    </div>
    {message&&<p role={error?'alert':'status'}>{message}</p>}
  </div>;
}
