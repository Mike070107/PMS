import { useEffect, useState, useRef } from 'react';
import { Link } from 'react-router-dom';
import { request } from '@pms/api-client';
import { can } from '@/lib/perm';
import { useSession } from '@/lib/auth';
import './hmpay-account.css';

type Status = { merchantTail: string; server: boolean; state: string; checked: number | null };
type Challenge = { id: string; publicKey: string; image: string };
type Result = { sms?: boolean; tail?: string; verified?: number };
const url = '/fees/hmpay/account';
const post = <T,>(data: object) => request<T>({ url, method: 'POST', data, timeout: 45000 });
const time = (n: number) => new Date(n).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
const message = (e: unknown) => (e instanceof Error ? e.message : '连接失败，请刷新状态后重试');
export default function HmpayAccount() {
  const session = useSession();
  if (!can('invoice-account', 'edit')) return (
    <main className="hm-account">
      <h1>河马付登录</h1>
      <p role="alert">当前账号只有查看权限。请联系有「开票账号配置」办理权限的管理员登录河马付。</p>
      <Link to="/invoice-account">返回开票账号配置</Link>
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
  async function read() {
    setStatus(await request<Status>({ url, timeout: 10000 }));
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
    void run(read);
  }, []);
  useEffect(() => {
    if (!left) return;
    const t = setTimeout(() => setLeft(left - 1), 1000);
    return () => clearTimeout(t);
  }, [left]);
  function start() {
    void run(async () => {
      const next = await post<Challenge>({ action: 'start' });
      setSms(undefined);
      setCode('');
      setErrors({});
      setChallenge(next);
    });
  }
  function submit() {
    const bad: Record<string, string> = {};
    if (sms === undefined) {
      if (role === 'operator' && !mobile.trim()) bad.mobile = '请输入操作员账号';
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
              mobile: mobile.trim(),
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
      setNote('已核对绑定终端的成功交易（' + time(reply.verified) + '），实时查询通过。未办理收款。');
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
  return (
    <main className="hm-account">
      <header>
        <h1>河马付登录</h1>
        <Link to="/invoice-account">返回开票账号配置</Link>
      </header>
      <section className="card">
        <div className="hm-line">
          <h2>杉德河马付 {status && ' · 商户尾号 ' + status.merchantTail}</h2>
          <button className="btn" disabled={busy} onClick={() => run(read)}>
            刷新状态
          </button>
        </div>
        {status ? (
          <>
            <strong className={ok ? 'hm-ok' : ''}>
              {!status.server
                ? '当前由数据同步助手查询'
                : ok
                  ? '✓ PMS 服务端查询正常'
                  : status.state === 'login'
                    ? '服务端登录已失效，请重新登录'
                    : '服务端查询暂不可用，请人工核对流水'}
            </strong>
            <p>
              {status.server
                ? '最近查询时间 ' +
                  (status.checked ? time(status.checked) : '暂无') +
                  '。服务端定时查询，无需保持电脑开机。'
                : '登录后，PMS 会核对商户、门店、终端和近期流水。两次查询都通过后自动切换，失败则保留原通道。'}
            </p>
            {!challenge && (
              <button className="btn p" disabled={busy} onClick={start}>
                {status.server ? '重新登录河马付' : '登录河马付'}
              </button>
            )}
          </>
        ) : (
          busy ? '正在读取查询状态…' : '请确认已选择绑定河马付的企业和管理处，再点击「刷新状态」。'
        )}
      </section>
      {challenge && (
        <form
          ref={form}
          className="card"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <h2>{sms === undefined ? '登录河马付商户后台' : '验证预留手机' + (sms ? ' · 尾号 ' + sms : '')}</h2>
          <fieldset disabled={busy}>
            {sms === undefined ? (
              <>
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
                  role === 'admin' ? '留空使用已绑定的商户号' : '请输入操作员账号',
                )}
                {field('password', '登录密码', password, setPassword, '密码仅用于本次登录', 'password')}
              </>
            ) : (
              <p>请点击发送短信，再填写河马付发来的验证码。</p>
            )}
            <div className="hm-code">
              {field('code', sms === undefined ? '图形验证码' : '短信验证码', code, setCode)}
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
            <div className="hm-line">
              <button className="btn p" type="submit">
                {busy ? '正在处理…' : '验证并启用服务端查询'}
              </button>
              <button
                className="btn"
                type="button"
                onClick={() => {
                  setChallenge(undefined);
                  setPassword('');
                  setCode('');
                  setSms(undefined);
                  setNote('');
                  setFailure('');
                }}
              >
                取消
              </button>
            </div>
          </fieldset>
        </form>
      )}
      {failure && <p role="alert">{failure}</p>}
      {note && (
        <p className="hm-ok" role="status">
          {note}
        </p>
      )}
      <p>
        仅查询微信、支付宝到账记录。现有收款码不变，仍需收费员核对后点击确定收款。河马付要求重新认证时，请在此页登录。
      </p>
    </main>
  );
}
