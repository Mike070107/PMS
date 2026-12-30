import { useCallback, useEffect, useState, useRef } from 'react';
import { request } from '@pms/api-client';
import { can } from '@/lib/perm';
import { useSession } from '@/lib/auth';
import HmpayToday from './HmpayToday';
import Icon from '@/components/Icon';
import './hmpay-account.css';

type Status = {
  account?: { role: 'admin' | 'operator'; tail: string };
  merchantTail: string;
  server: boolean;
  state: string;
  checked: number | null;
};
type Challenge = { id: string; publicKey: string; image: string };
type Result = { sms?: boolean; tail?: string; verified?: number };
const url = '/fees/hmpay/account';
const post = <T,>(data: object) => request<T>({ url, method: 'POST', data, timeout: 45000 });
const time = (n: number) => new Date(n).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
const message = (e: unknown) => (e instanceof Error ? e.message : '连接失败，请刷新状态后重试');
export default function HmpayAccount() {
  const session = useSession();
  if (!can('hmpay', 'edit'))
    return (
      <main className="hm-account">
        <h1>河马付账号配置</h1>
        <p role="alert">当前账号只有查看权限。请联系有「河马付账号配置」办理权限的管理员登录河马付。</p>
      </main>
    );
  return (
    <Account
      key={JSON.stringify([
        session.generation,
        session.actingTenant?.id,
        session.actingOffice?.id,
        session.user?.tenantId,
      ])}
    />
  );
}
function Account() {
  const [status, setStatus] = useState<Status>(),
    [challenge, setChallenge] = useState<Challenge>();
  const [reuse, setReuse] = useState(false);
  const [role, setRole] = useState('admin'),
    [mobile, setMobile] = useState(''),
    [password, setPassword] = useState(''),
    [code, setCode] = useState(''),
    [sms, setSms] = useState<string>();
  const [busy, setBusy] = useState(false),
    [note, setNote] = useState(''),
    [failure, setFailure] = useState(''),
    [left, setLeft] = useState(0);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const form = useRef<HTMLFormElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const expired = useCallback(() => {
    setStatus((previous) => previous && { ...previous, state: 'login' });
  }, []);
  function openSettings() {
    dialog.current?.showModal();
    if (!status) void run(read);
    else if (!status.server || status.state === 'login') start();
  }
  async function read() {
    const value = await request<Status>({ url, timeout: 10000 });
    setStatus(value);
    if (dialog.current?.open && (!value.server || value.state === 'login')) await begin(value);
  }
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setFailure('');
    setNote('');
    try {
      await fn();
    } catch (e) {
      setFailure(message(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    const timer = setTimeout(() => void run(read), 0);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (!left) return;
    const t = setTimeout(() => setLeft(left - 1), 1000);
    return () => clearTimeout(t);
  }, [left]);
  function start() {
    if (status) void run(() => begin(status));
  }
  async function begin(value: Status) {
    const next = await post<Challenge>({ action: 'start' });
    setSms(undefined);
    setCode('');
    setErrors({});
    if (!challenge) {
      setReuse(!!value.account);
      setRole(value.account?.role ?? 'admin');
      setMobile('');
    }
    setChallenge(next);
  }
  function submit() {
    const bad: Record<string, string> = {};
    if (sms === undefined) {
      if (!reuse && role === 'operator' && !mobile.trim()) bad.mobile = '请输入操作员账号';
      if (!password) bad.password = '请输入河马付密码';
      if (!code.trim()) bad.code = '请输入图形验证码';
    } else if (!/^\d{4,8}$/.test(code.trim())) bad.code = '请输入 4 至 8 位短信验证码';
    setErrors(bad);
    if (Object.keys(bad).length) {
      form.current?.querySelector<HTMLInputElement>('#hm-' + Object.keys(bad)[0])?.focus();
      return;
    }
    if (!challenge) return;
    void run(async () => {
      const data =
        sms === undefined
          ? {
              role,
              reuse,
              mobile: reuse ? '' : mobile.trim(),
              password: (await import('sm-crypto')).sm2.doEncrypt(password, challenge.publicKey, 1),
              code: code.trim(),
            }
          : { smsCode: code.trim() };
      const reply = await post<Result>({ id: challenge.id, action: 'login', ...data });
      setPassword('');
      setCode('');
      if (reply.sms) {
        setSms(reply.tail || '');
        return;
      }
      if (!reply.verified) throw Error('请刷新状态核对查询通道');
      setNote('已核对 ' + time(reply.verified) + ' 的成功流水，未办理收款。');
      setChallenge(undefined);
      setMobile('');
      setSms(undefined);
      await read();
    });
  }
  function field(
    name: string,
    label: string,
    value: string,
    change: (s: string) => void,
    placeholder = '',
    type = 'text',
  ) {
    return (
      <div className="hm-field">
        <label htmlFor={'hm-' + name}>{label}</label>
        <input
          id={'hm-' + name}
          type={type}
          value={value}
          maxLength={name === 'code' ? 12 : 64}
          autoComplete={
            name === 'code' ? 'one-time-code' : type === 'password' ? 'current-password' : 'username'
          }
          placeholder={placeholder}
          aria-invalid={!!errors[name]}
          aria-describedby={errors[name] ? 'err-' + name : undefined}
          onChange={(e) => {
            change(e.target.value);
            setErrors((old) => ({ ...old, [name]: '' }));
          }}
        />
        {errors[name] && <small id={'err-' + name}>{errors[name]}</small>}
      </div>
    );
  }
  const ok = status?.state === 'ok';
  const label = !status
    ? '正在连接'
    : !status.server
      ? '待登录'
      : ok
        ? '服务端查询正常'
        : status.state === 'login'
          ? '登录已失效'
          : '查询异常';
  const feedback = (
    <>
      {failure && <p role="alert">{failure}</p>}
      {note && (
        <p className="hm-note" role="status">
          {note}
        </p>
      )}
    </>
  );
  const saved = status?.account;
  const display = saved && (saved.role === 'admin' ? '管理员' : '操作员') + ' · 尾号 ' + saved?.tail;
  return (
    <main className="hm-account">
      <dialog
        ref={dialog}
        className="hm-config"
        aria-labelledby="hm-config-title"
        onCancel={(e) => {
          if (busy) e.preventDefault();
        }}
        onClose={() => {
          setPassword('');
          setCode('');
          setMobile('');
          setChallenge(undefined);
          setSms(undefined);
          if (status) setFailure('');
          setNote('');
          setErrors({});
        }}
      >
        <header className="hm-top">
          <div>
            <h2 id="hm-config-title">河马付账号配置</h2>
            <p>
              杉德河马付{status && ' · 商户尾号 ' + status.merchantTail} · {label}
            </p>
          </div>
          <button
            type="button"
            className="btn hm-close"
            aria-label="关闭账号配置"
            disabled={busy}
            onClick={() => dialog.current?.close()}
          >
            <Icon name="x" size={18} />
          </button>
        </header>
        {!challenge ? (
          <div className="hm-body hm-overview">
            {status?.server && (
              <>
                <dl>
                  {saved && (
                    <div>
                      <dt>登录账号</dt>
                      <dd>{display}</dd>
                    </div>
                  )}
                  <div>
                    <dt>最近查询</dt>
                    <dd>{status.checked ? time(status.checked) : '暂无记录'}</dd>
                  </div>
                  <div>
                    <dt>自动保活</dt>
                    <dd>
                      {ok
                        ? '已开启 · 空闲时每 3 分钟查询'
                        : status.state === 'login'
                          ? '已暂停，请重新登录'
                          : '请人工核对流水'}
                    </dd>
                  </div>
                </dl>
              </>
            )}
            {feedback}
            {busy ? (
              <p role="status">{status ? '正在加载验证码…' : '正在读取商户信息…'}</p>
            ) : (
              <div className="hm-actions">
                {status && (
                  <button className={ok ? 'btn' : 'btn p'} onClick={start}>
                    <Icon name="key" size={16} />
                    {status.server ? '重新登录' : '重新获取验证码'}
                  </button>
                )}
                <button className="btn" onClick={() => run(read)}>
                  <Icon name="refresh" size={16} />
                  刷新状态
                </button>
              </div>
            )}
          </div>
        ) : (
          <form
            ref={form}
            className="hm-body"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            {sms === undefined ? (
              <p>
                {status?.server
                  ? '重新验证后更新登录会话。'
                  : '登录后，PMS 服务端会核对已有流水并自动查账，无需扫码付款。'}
              </p>
            ) : (
              <h2>短信验证{sms ? ' · 手机尾号 ' + sms : ''}</h2>
            )}
            <fieldset disabled={busy}>
              {sms === undefined ? (
                <>
                  {reuse && saved ? (
                    <div className="hm-line">
                      <span>{display}</span>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          setReuse(false);
                          setPassword('');
                          setCode('');
                          setErrors({});
                        }}
                      >
                        更换账号
                      </button>
                    </div>
                  ) : (
                    <div className="hm-identity">
                      <label>
                        账号类型
                        <select
                          value={role}
                          onChange={(e) => {
                            setRole(e.target.value);
                            setMobile('');
                            setPassword('');
                            setErrors({});
                          }}
                        >
                          <option value="admin">管理员</option>
                          <option value="operator">操作员</option>
                        </select>
                      </label>
                      {field(
                        'mobile',
                        role === 'admin' ? '登录账号（选填）' : '操作员账号',
                        mobile,
                        setMobile,
                        role === 'admin' ? '默认使用绑定商户号' : '请输入操作员账号',
                      )}
                    </div>
                  )}
                  {field('password', '登录密码', password, setPassword, '请输入河马付密码', 'password')}
                </>
              ) : (
                <p>请点击「发送短信」，输入预留手机收到的验证码。</p>
              )}
              <div className="hm-code">
                {field(
                  'code',
                  sms === undefined ? '图形验证码' : '短信验证码',
                  code,
                  setCode,
                  sms === undefined ? '输入右图字符' : '输入短信验证码',
                )}
                {sms === undefined ? (
                  <button type="button" className="hm-picture" onClick={start}>
                    <img src={challenge.image} alt="图形验证码" />
                    换一张
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn"
                    disabled={left > 0}
                    onClick={() =>
                      run(async () => {
                        await post({ id: challenge.id, action: 'send' });
                        setLeft(60);
                        setNote('短信已发送，请查收');
                      })
                    }
                  >
                    {left ? left + ' 秒后重发' : '发送短信'}
                  </button>
                )}
              </div>
              {feedback}
              <div className="hm-actions">
                {sms !== undefined ? (
                  <button className="btn" type="button" onClick={start}>
                    返回
                  </button>
                ) : (
                  status?.server && (
                    <button
                      className="btn"
                      type="button"
                      onClick={() => {
                        setPassword('');
                        setCode('');
                        setFailure('');
                        setNote('');
                        setChallenge(undefined);
                      }}
                    >
                      取消
                    </button>
                  )
                )}
                <button className="btn p" type="submit">
                  {busy ? '正在处理…' : sms === undefined ? '登录并验证账号' : '确认短信验证码'}
                </button>
              </div>
            </fieldset>
            {sms === undefined && (
              <p className="hm-help">验证后自动记住账号，不保存密码。若需短信验证，下一步会提示。</p>
            )}
          </form>
        )}
      </dialog>
      <HmpayToday
        key={status?.checked ?? 'init'}
        ready={!!status?.server && status.state !== 'login'}
        onExpired={expired}
        pending={!status && busy}
        errorText={!status ? failure : ''}
        account={
          <>
            <span className={'hm-account-state ' + (ok ? 'good' : status?.server ? 'warn' : '')}>
              {!status && failure ? '连接失败' : label}
            </span>
            <button
              type="button"
              className="btn"
              aria-haspopup="dialog"
              disabled={!status && busy}
              onClick={openSettings}
            >
              <Icon name="gear" size={17} />
              账号配置
            </button>
          </>
        }
      />
    </main>
  );
}
