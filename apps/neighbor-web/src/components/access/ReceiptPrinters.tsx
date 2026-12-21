import { createContext, useContext, useState } from 'react';
import { request } from '@pms/api-client';
import { auth, useSession } from '@/lib/auth';
import { can } from '@/lib/perm';

type Printer = {
  id: number;
  name: string;
  queue_name: string | null;
  host_id?: number;
  seen_at?: string | null;
  expires_at?: string | null;
  host_name?: string;
  bound: boolean;
  online: boolean;
};
export type Inventory = {
  pendingHosts?: Array<Pick<Printer,'id'|'name'|'bound'|'expires_at'>>;
  printers: Printer[];
};
export const PrinterContext = createContext<{inventory?:Inventory; load:()=>Promise<void>}>({load:async()=>{}});
export function ReceiptPrinters({standalone}:{standalone:boolean}) {
  const { access } = useSession();
  if (!can('business', 'edit') || !access?.scopeAll || !access.isTenantAdmin)
    return null;
  return <PrinterSettings standalone={standalone} key={JSON.stringify(auth.captureIdentity())} />;
}
function PrinterSettings({standalone}:{standalone:boolean}) {
  const { inventory, load } = useContext(PrinterContext);
  const [name, setName] = useState(''),
    [code, setCode] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState(false);
  async function save(url: string, data: Record<string, unknown>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setCode('');
    try {
      const result = await request<{ code?: string }>({
        url: '/receipt-printers/' + url,
        method: 'POST',
        data,
      });
      if (result.code) {
        setCode(result.code);
        setName('');
      }
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div style={{display:'grid',gap:12,marginTop:12}}>
          {standalone ? <div>
            <a className="btn" href={import.meta.env.BASE_URL+'downloads/receipt-printer/PmsReceiptPrinter.exe'} download>下载 Windows 小票打印助手</a>
            <p>在连接小票机的电脑安装驱动，确认 Windows 测试页能出纸。登记下方名称后，在助手中选择本机打印队列，输入绑定码并点击「绑定并启动」。</p>
          </div> : <p>适用于已安装现场数据连接助手的电脑。先绑定电脑，再在助手里添加本地打印机。独立小票助手请改选「小票打印助手（独立安装）」。</p>}
          <p className="muted">绑定后，到「员工与权限 → 打印服务」授权。收费员即可在 PMS 和员工小程序选择这台打印机。</p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!name.trim()) {
                setInvalid(true);
                document.getElementById('receipt-printer-name')?.focus();
                return;
              }
              void save(standalone ? 'register' : 'hosts', { name: name.trim() });
            }}
          >
            <label htmlFor="receipt-printer-name">{standalone?'小票打印机名称':'助手电脑名称'}</label>{' '}
            <input
              id="receipt-printer-name"
              className="in"
              maxLength={60}
              value={name}
              aria-invalid={invalid}
              aria-describedby={invalid ? 'printer-name-error' : undefined}
              style={invalid ? { borderColor: '#b42318' } : undefined}
              onChange={(e) => {
                setName(e.target.value);
                setInvalid(false);
              }}
            />
            {invalid && (
              <small id="printer-name-error" role="alert">
                {standalone?'请输入小票打印机名称':'请输入助手所在电脑的名称'}
              </small>
            )}{' '}
            <button className="btn p" disabled={busy}>
              生成绑定码
            </button>
          </form>
          {code && (
            <div role="status">
              {standalone?'在独立小票打印助手':'在现场数据连接助手'}输入此一次性绑定码，10 分钟内有效。
              <p style={{ overflowWrap: 'anywhere' }}>
                <code>{code}</code>
              </p>
              <button className="btn" onClick={() => setCode('')}>
                隐藏绑定码
              </button>
            </div>
          )}
          {error && <div role="alert">{error}</div>}
          <button
            className="btn"
            style={{ justifySelf: 'start' }}
            onClick={() =>
              void load()
                .then(() => setError(''))
                .catch((e) => setError(e.message))
            }
          >
            刷新打印机状态
          </button>
          {inventory?.printers.filter(p => standalone ? !p.host_id : !!p.host_id).map((p) => (
            <details key={p.id}>
              <summary>
                {p.name} · {p.online ? '在线' : p.bound ? '离线' : '待绑定'}
              </summary>
              <p>{[p.host_name,p.queue_name].filter(Boolean).join(' · ')}</p>
              {standalone && !p.host_id && <button
                className="btn"
                disabled={busy}
                onClick={() => {
                  if (
                    window.confirm(
                      '解除原助手绑定并取消待打印任务，生成新绑定码？',
                    )
                  )
                    void save(p.id + '/reset', {});
                }}
              >
                重新配对小票打印助手
              </button>}
            </details>
          ))}
    </div>
  );
}
