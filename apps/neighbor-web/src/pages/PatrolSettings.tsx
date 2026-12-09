import { FormEvent, useEffect, useRef, useState } from 'react';
import { request } from '@/lib/api';
import Icon from '@/components/Icon';
import '../styles/patrol.css';

type Settings = { webKey: string; configured: boolean; canEdit: boolean };
const url = '/patrol/map-settings';
export default function PatrolSettings() {
  const [settings, setSettings] = useState<Settings>();
  const [webKey, setKey] = useState('');
  const [code, setCode] = useState('');
  const [errors, setErrors] = useState({key:'',code:''});
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, retry] = useState(0);
  const keyInput = useRef<HTMLInputElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let live = true;
    setProblem('');
    request<Settings>({url}).then(s => {if(live){setSettings(s);setKey(s.webKey);}})
      .catch(e=>{if(live)setProblem(e.message);});
    return () => {live=false};
  },[attempt]);
  async function save(event:FormEvent) {
    event.preventDefault();
    if (!settings?.canEdit || busy) return;
    setNotice('');
    setProblem('');
    const valid = /^[a-f\d]{32}$/i;
    const key = webKey.trim(), secret = code.trim();
    const fields = {
      key: valid.test(key) ? '' : '请输入 32 位高德 Web 端 Key。',
      code: (secret ? valid.test(secret) : settings.configured && key===settings.webKey) ? '' : '请填写与 Web Key 配套的 32 位安全密钥。',
    };
    setErrors(fields);
    if (fields.key || fields.code) {
      (fields.key ? keyInput : codeInput).current?.focus();
      return;
    }
    setBusy(true);
    try {
      const saved = await request<Settings>({url,method:'POST',data:{webKey:key,securityCode:secret}});
      setSettings(saved); setKey(saved.webKey); setCode('');
      setNotice('配置已保存。重新打开巡检计划或报告，即可使用高德卫星图。');
    } catch(e) {setProblem((e as Error).message);}
    finally {setBusy(false);}
  }
  return <main className="patrolPage">
    <header className="patrolHead"><span className="patrolHeroIcon"><Icon name="gear" size={36}/></span><div><h1>巡检配置</h1><small>当前物业公司的路线编辑与报告地图</small></div></header>
    {problem && <p role="alert" className="patrolError">{problem} {!settings && <button onClick={()=>retry(n=>n+1)}>重新读取</button>}</p>}
    {!settings && !problem && <p role="status">正在读取巡检配置…</p>}
    {settings && <section><h2>高德卫星地图</h2>
      <p>配置状态　<strong>{settings.configured?'已配置':'待配置'}</strong>　·　默认位置　上海市闵行区吴泾镇</p>
      {settings.canEdit ? <form onSubmit={save} noValidate>
        <div className="patrolFields">
          <label>Web 端 Key（JS API）
            <input ref={keyInput} disabled={busy} value={webKey} autoComplete="off" spellCheck={false} required aria-invalid={!!errors.key} aria-describedby={errors.key?'map-key-error':undefined}
              onChange={e=>{setKey(e.target.value);setErrors(v=>({...v,key:''}));setNotice('');}}/>
            {errors.key && <small className="patrolError" id="map-key-error">{errors.key}</small>}
          </label>
          <label>安全密钥（securityJsCode）
            <input ref={codeInput} type="password" disabled={busy} value={code} autoComplete="new-password" aria-invalid={!!errors.code} aria-describedby={errors.code?'map-code-error':'map-code-hint'}
              onChange={e=>{setCode(e.target.value);setErrors(v=>({...v,code:''}));setNotice('');}}/>
            {errors.code && <small className="patrolError" id="map-code-error">{errors.code}</small>}
          </label>
        </div>
        <p id="map-code-hint">{settings.configured?'安全密钥已保存。沿用当前 Key 时可留空，更换 Key 时请填写配套密钥。':'请使用高德开放平台同一应用的 Web 端 Key 和安全密钥，并将当前 PMS 域名加入白名单。'}</p>
        <button className="patrolPrimary" disabled={busy}>{busy?'正在保存…':'保存地图配置'}</button>
      </form> : <p>修改配置需要地点巡检和系统设置的编辑权限。</p>}
      {notice && <p role="status" className="patrolGood">{notice}</p>}
    </section>}
  </main>;
}
