import Icon from '@/components/Icon';
import './hmpay-card.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { request } from '@pms/api-client';

type Reply = { state: string; paid?: number; amount?: number; method?: string };
const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});
type Method = 'wechat' | 'alipay';

// 只预选，不改人工选择。换单后不沿用上一单的自动推荐。
export function useHmpayChoice(scope: string) {
  const [choice, setChoice] = useState<{ scope: string; method?: Method }>();
  const keepManual = () => setChoice({ scope });
  const suggest = useCallback(
    (method: Method) => {
      setChoice((old) =>
        old?.scope === scope && (!old.method || old.method === method) ? old : { scope, method },
      );
    },
    [scope],
  );
  useEffect(() => setChoice((old) => (old?.scope === scope ? old : undefined)), [scope]);
  return { suggest, keepManual, method: choice?.scope === scope ? choice.method : undefined };
}

type CardProps = { houseId?: number; due: number; noBills?: boolean; suggest: (method: Method) => void };
export function useHmpay(context: string, enabled: boolean, props: CardProps) {
  return enabled ? <HmpayCard key={context} {...props} /> : null;
}

function HmpayCard({ houseId, due, noBills, suggest }: CardProps) {
  const [r, setReply] = useState<Reply>();
  const [manual, setManual] = useState(false);
  const collecting = due > 0 && !noBills;
  const retry = useRef(0);
  const flight = useRef<symbol | undefined>(undefined);
  const refresh = useCallback(
    async (byHand = false) => {
      if (flight.current || document.hidden) return;
      if (byHand) retry.current = 0;
      const current = Symbol();
      flight.current = current;
      if (byHand) setManual(true);
      let reply: Reply;
      try {
        reply = await request<Reply>({
          url: '/fees/hmpay/check',
          method: 'POST',
          data: houseId ? { houseId } : {},
          timeout: 4800,
        });
      } catch {
        reply = { state: 'error' };
      }
      if (flight.current !== current) return;
      flight.current = undefined;
      if (reply.state === 'server_offline' && retry.current < 4) {
        retry.current++;
      } else {
        retry.current = 0;
        if (reply.state === 'server_offline') reply = { state: 'error' };
      }
      setReply(reply);
      setManual(false);
    },
    [houseId],
  );

  useEffect(() => {
    const resume = () => {
      retry.current = 0;
      if (!document.hidden) void refresh();
    };
    resume();
    document.addEventListener('visibilitychange', resume);
    const timer = window.setInterval(() => {
      if (collecting || retry.current) void refresh();
    }, 3000);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.clearInterval(timer);
      flight.current = undefined;
    };
  }, [refresh, collecting]);

  const latest = r?.state === 'latest' && r.paid && r.amount && ['wechat', 'alipay'].includes(r.method ?? '');
  const [, tick] = useState(0);
  const expires = (r?.paid ?? 0) + 300000;
  const now = Date.now();
  const match = !!latest && due > 0 && due === r?.amount && r.paid! <= now && now <= expires;
  useEffect(() => {
    if (!match || !r?.paid || Date.now() > expires) return;
    suggest(r.method as Method);
    const timer = window.setTimeout(() => tick((n) => n + 1), Math.max(1, expires - Date.now() + 1));
    return () => window.clearTimeout(timer);
  }, [match, r?.paid, r?.method, expires, suggest]);
  const comparison = noBills ? '尚未选择账单，暂不比对'
    : due <= 0 ? '暂无有效应收金额，暂不比对'
    : due !== r?.amount ? '金额不一致 · 本次应收 ¥' + (due / 100).toFixed(2)
    : now > expires ? '金额一致，到账已超过 5 分钟'
    : '金额一致，请核对到账时间';
  const message = !r
    ? '正在查询…'
    : r.state === 'disabled'
      ? '当前账号或管理处未启用查账，请人工核对'
      : r.state === 'waiting'
        ? '近 7 天暂无到账记录'
        : r.state === 'server_pending' || r.state === 'server_login'
          ? '河马付待登录，请人工核对'
          : r.state === 'server_offline'
            ? '正在更新…'
            : '查询暂不可用，请人工核对';
  return (
    <section
      data-hmpay=""
      className={match ? 'hm-reference is-matched' : 'hm-reference'}
      aria-label="河马付最近到账"
    >
      <div className="hm-reference-head">
        <strong>
          <span className="hm-deposit">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 8V6a2 2 0 0 1 2-2h13v3M5 7h15a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2V6" />
              <path d="M21 11h-3a2.5 2.5 0 0 0 0 5h3M7 10l2.5 3 2.5-3m-5 3h5m-5 2h5m-2.5-2v4" strokeWidth="1.6" />
            </svg>
          </span>
          河马付最近到账
        </strong>
        <button
          type="button"
          disabled={manual || !r}
          onClick={() => void refresh(true)}
          aria-label="刷新河马付到账信息"
        >
          <Icon name="refresh" size={16} />
          {manual ? '刷新中' : '刷新'}
        </button>
      </div>
      <div role="status" aria-live="polite">
        {latest ? (
          <>
            {match ? (
              <div className="hm-match">
                <Icon name="ok-fill" size={19} />
                当前待收河马付已到账
              </div>
            ) : (
              <div className={due > 0 ? 'hm-match hm-compare' : 'hm-match hm-idle'}>
                <Icon name={due > 0 ? 'alert' : 'clock'} size={17} />
                {comparison}
              </div>
            )}
            <div className="hm-reference-payment">
              <b>{(r.amount! / 100).toFixed(2)} 元</b>
              <span className={r.method === 'wechat' ? 'hm-wechat' : 'hm-alipay'}>
                <Icon name={r.method === 'wechat' ? 'wechat' : 'alipay'} size={20} />
                {r.method === 'wechat' ? '微信支付' : '支付宝'}
              </span>
            </div>
            <time dateTime={new Date(r.paid!).toISOString()}><Icon name="clock" size={15} />{clock.format(r.paid!)}</time>
          </>
        ) : (
          <div className="hm-state"><Icon name="clock" size={17} />{message}</div>
        )}
      </div>
      <div className="hm-reference-note">{collecting ? '每 3 秒自动更新' : '可手动刷新'}{match ? ' · 金额一致，请核对付款人' : ''}</div>
    </section>
  );
}
