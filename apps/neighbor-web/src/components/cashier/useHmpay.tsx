import { useEffect, useState } from 'react';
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
export function useHmpay(context: string, enabled: boolean, houseId?: number) {
  const [sample, setSample] = useState<{ context: string; reply: Reply }>();
  useEffect(() => {
    setSample(undefined);
    if (!enabled) return;
    let alive = true,
      timer: number;
    async function poll() {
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
      if (!alive) return;
      setSample({ context, reply });
      if (reply.state !== 'disabled')
        timer = window.setTimeout(
          poll,
          reply.state === 'server_pending' || reply.state === 'server_login' ? 15000 : 3000,
        );
    }
    void poll();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [enabled, context, houseId]);
  const r = sample?.context === context ? sample.reply : undefined;
  if (!enabled) return null;
  const text = !r ? (
    '正在查询…'
  ) : r.state === 'disabled' ? (
    '当前账号或管理处未启用查账，请人工核对'
  ) : r.state === 'latest' && r.paid && r.amount && ['wechat', 'alipay'].includes(r.method ?? '') ? (
    <>
      {clock.format(r.paid)} · <b>{(r.amount / 100).toFixed(2)} 元</b> ·{' '}
      {r.method === 'wechat' ? '微信支付' : '支付宝'}
    </>
  ) : r.state === 'waiting' ? (
    '近 7 天暂无到账记录'
  ) : r.state === 'server_pending' || r.state === 'server_login' ? (
    '待登录，请人工核对'
  ) : r.state === 'server_offline' ? (
    '正在更新…'
  ) : (
    '查询暂不可用，请人工核对'
  );
  return (
    <div
      role="status"
      data-hmpay=""
      style={{
        fontSize: 14,
        lineHeight: 1.65,
        color: 'var(--ink)',
        background: 'var(--bg)',
        borderRadius: 8,
        padding: '8px 12px',
        overflowWrap: 'anywhere',
      }}
    >
      <div>河马付最近到账 · 仅供参考</div>
      {text}
    </div>
  );
}
