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

type CardProps = { houseId?: number; due: number; suggest: (method: Method) => void };
export function useHmpay(context: string, enabled: boolean, props: CardProps) {
  return enabled ? <HmpayCard key={context} {...props} /> : null;
}

function HmpayCard({ houseId, due, suggest }: CardProps) {
  const [r, setReply] = useState<Reply>();
  const [manual, setManual] = useState(false);
  const flight = useRef<symbol | undefined>(undefined);
  const refresh = useCallback(
    async (byHand = false) => {
      if (flight.current) return;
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
      setReply(reply);
      setManual(false);
    },
    [houseId],
  );

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 3000);
    return () => {
      window.clearInterval(timer);
      flight.current = undefined;
    };
  }, [refresh]);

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
            <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 3v11m-4-4 4 4 4-4M3 13v5a3 3 0 0 0 3 3h12a3 3 0 0 0 3-3v-5" />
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
            {match && (
              <div className="hm-match">
                <Icon name="ok-fill" size={19} />
                当前待收河马付已到账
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
      <div className="hm-reference-note">每 3 秒自动查询 · 仅供参考{match ? '，请核对付款人' : ''}</div>
    </section>
  );
}
