import { useEffect, useState } from 'react';
import { request } from '@pms/api-client';
import Icon from '@/components/Icon';

type Payment = { paid: number; amount: number; method: 'wechat' | 'alipay'; tail: string };
type Daily = { checked: number; rows: Payment[] };
const date = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});
const amount = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (cents: number) => '¥' + amount.format(cents / 100);

export default function HmpayToday({
  ready,
  pending,
  account,
  errorText,
  onExpired,
}: {
  onExpired: () => void;
  ready: boolean;
  pending: boolean;
  account: React.ReactNode;
  errorText: string;
}) {
  const [data, setData] = useState<Daily>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, refresh] = useState(0);
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(10);
  useEffect(() => {
    if (!ready) {
      setData(undefined);
      setError('');
      setBusy(false);
      return;
    }
    let alive = true;
    let timer: number;
    async function load() {
      setBusy(true);
      try {
        const next = await request<Daily>({ url: '/fees/hmpay/account/today', timeout: 32000 });
        if (!alive) return;
        setData(next);
        setError('');
      } catch (e) {
        if (alive) {
          if (e instanceof Error && /登录已过期|请先登录河马付/.test(e.message)) onExpired();
          setError(e instanceof Error ? e.message : '今日到账查询失败，请重试');
          setData(undefined);
        }
      } finally {
        if (alive) {
          setBusy(false);
          timer = window.setTimeout(() => {
            if (document.hidden) return;
            void load();
          }, 60000);
        }
      }
    }
    const resume = () => {
      if (!document.hidden) refresh((n) => n + 1);
    };
    document.addEventListener('visibilitychange', resume);
    if (!document.hidden) timer = window.setTimeout(load, 0);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [ready, revision, onExpired]);
  const rows = data?.rows ?? [];
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const current = Math.min(page, pages);
  const total = rows.reduce((sum, x) => sum + x.amount, 0);
  const wx = rows.filter((x) => x.method === 'wechat').reduce((sum, x) => sum + x.amount, 0);
  const start = (current - 1) * size;
  return (
    <section className="card hm-panel hm-daily" aria-labelledby="hm-today">
      <header className="hm-top">
        <span className="hm-symbol">
          <Icon name="receipt" size={24} />
        </span>
        <div>
          <h1 id="hm-today">河马付今日到账清单</h1>
          <p>
            {date.format(data?.checked ?? Date.now())} · 北京时间
            {data && ' · 更新于 ' + clock.format(data.checked)}
          </p>
        </div>
        {account}
        <button
          className="btn hm-refresh"
          disabled={!ready || busy}
          onClick={() => {
            setPage(1);
            refresh((n) => n + 1);
          }}
        >
          <Icon name="refresh" size={16} />
          {busy ? '查询中…' : '刷新清单'}
        </button>
      </header>
      <div className="hm-body" aria-busy={busy}>
        {!ready || !data ? (
          <div className="hm-empty" role={error ? 'alert' : 'status'}>
            <Icon name={error ? 'alert' : pending || ready ? 'clock' : 'lock'} size={24} />
            {pending
              ? '正在读取账号状态…'
              : !ready
                ? errorText || '请点击上方「账号配置」登录河马付，查看今日到账明细。'
                : error || '正在查询今日到账…'}
          </div>
        ) : (
          <>
            <div className="hm-totals">
              <div>
                <span>今日到账 · {rows.length} 笔</span>
                <b>{money(total)}</b>
              </div>
              <div>
                <span>
                  <Icon name="wechat" size={19} className="hm-wx" />
                  微信支付
                </span>
                <b>{money(wx)}</b>
              </div>
              <div>
                <span>
                  <Icon name="alipay" size={19} className="hm-ali" />
                  支付宝
                </span>
                <b>{money(total - wx)}</b>
              </div>
            </div>
            {rows.length ? (
              <>
                <table aria-label="今日到账明细">
                  <thead>
                    <tr>
                      <th>到账时间</th>
                      <th>支付方式</th>
                      <th>流水号尾号</th>
                      <th>到账金额（元）</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.slice(start, start + size).map((row, index) => (
                      <tr key={start + index}>
                        <td>{clock.format(row.paid)}</td>
                        <td>
                          <span>
                            <Icon
                              name={row.method}
                              className={row.method === 'wechat' ? 'hm-wx' : 'hm-ali'}
                              size={18}
                            />
                            {row.method === 'wechat' ? '微信支付' : '支付宝'}
                          </span>
                        </td>
                        <td>{row.tail}</td>
                        <td>{amount.format(row.amount / 100)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div className="hm-pages">
                  <label>
                    每页
                    <select
                      value={size}
                      onChange={(e) => {
                        setSize(Number(e.target.value));
                        setPage(1);
                      }}
                    >
                      {[10, 50, 100].map((n) => (
                        <option key={n} value={n}>
                          {n} 条
                        </option>
                      ))}
                    </select>
                  </label>
                  <span>
                    第 {current} / {pages} 页
                  </span>
                  <button className="btn" disabled={current <= 1} onClick={() => setPage(current - 1)}>
                    上一页
                  </button>
                  <button className="btn" disabled={current >= pages} onClick={() => setPage(current + 1)}>
                    下一页
                  </button>
                </div>
              </>
            ) : (
              <div className="hm-empty" role="status">
                今日暂无到账记录
              </div>
            )}
            <p className="hm-help">
              按到账时间倒序排列，仅统计绑定终端的微信和支付宝成功收款，已退款的交易不计入。每分钟自动更新。
            </p>
          </>
        )}
      </div>
    </section>
  );
}
