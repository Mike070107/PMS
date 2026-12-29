import { useEffect, useMemo, useRef, useState } from 'react';
import { request } from '@pms/api-client';

type Reply = { state: string; amount?: number; paid?: number; method?: string; tail?: string };
const labels: Record<string, string> = {
  waiting: '等待扫码付款，正在核对河马付新交易',
  server_login: '河马付登录已失效，请管理员在「河马付账号配置」重新登录',
  server_offline: '正在连接河马付服务端，请稍候。持续无结果请人工核对流水',
  server_error: '河马付服务端查询失败，请人工核对流水',
  server_pending: '河马付待登录，自动查账已暂停。请在「收费办理 → 河马付账号配置」登录，或人工核对流水。',
  error: '暂时无法核对到账，请检查网络或人工核对流水',
  overflow: '近期订单较多，请到商户后台核对流水',
  ambiguous: '存在多笔同额交易或多个收费窗口，请人工核对流水',
  used: '这笔流水已用于收款，请核对原办理记录',
  unsupported: '当前收费项目未启用该支付方式，请人工核对',
};
export function useHmpay(
  context: string,
  target: string,
  amount: number,
  enabled: boolean,
  busy: boolean,
  select: (v: string) => void,
  methods = ['wechat', 'alipay'],
) {
  const key = JSON.stringify([context, target, amount, enabled]);
  const id = useMemo(() => (enabled && amount > 0 ? crypto.randomUUID() : ''), [key]);
  const [sample, setSample] = useState<{ id: string; reply: Reply }>();
  const [manual, setManual] = useState('');
  const [retry, setRetry] = useState(0);
  const onSelect = useRef(select);
  onSelect.current = select;
  const automatic = useRef(false);
  const allowed = methods.join(',');
  const paused = manual === id;
  useEffect(() => {
    if (automatic.current) {
      onSelect.current('cash');
      automatic.current = false;
    }
    setSample(undefined);
  }, [id]);
  useEffect(() => {
    if (!id || paused || busy) return;
    let alive = true,
      timer: number;
    async function poll() {
      let reply: Reply;
      try {
        reply = await request<Reply>({
          url: '/fees/hmpay/check',
          method: 'POST',
          data: { id, amount, target },
          timeout: 4800,
        });
      } catch {
        reply = { state: 'error' };
      }
      if (!alive) return;
      if (reply.state === 'match' && (!reply.method || !allowed.split(',').includes(reply.method)))
        reply = { state: 'unsupported' };
      if (reply.state === 'match') {
        onSelect.current(reply.method!);
        automatic.current = true;
      } else if (automatic.current) {
        onSelect.current('cash');
        automatic.current = false;
      }
      setSample({ id, reply });
      if (reply.state !== 'disabled') timer = window.setTimeout(poll, 3000);
    }
    void poll();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [id, paused, busy, retry, allowed, target, amount]);
  const r = id && sample?.id === id ? sample.reply : undefined;
  const matched = r?.state === 'match' && !paused;
  const visible = !!id && r && r.state !== 'disabled';
  const manualMode = () => {
    automatic.current = false;
    setManual(id);
  };
  const panel = visible ? (
    <div
      style={{
        margin: '10px 0',
        padding: '12px 14px',
        borderRadius: 10,
        background: matched ? '#e4f7ed' : paused || r.state === 'waiting' ? '#eff5fb' : '#fff4df',
        color: matched ? '#09633c' : paused || r.state === 'waiting' ? '#234c70' : '#824100',
        overflowWrap: 'anywhere',
      }}
    >
      <div role="status" aria-live="polite">
        {paused ? (
          '已切换为人工核对'
        ) : matched ? (
          <>
            <strong style={{ display: 'block', fontSize: 17 }}>
              ✓ 杉德河马付最新一笔已到账 {(amount / 100).toFixed(2)} 元，与应收一致
            </strong>
            <div>
              {r.method === 'wechat' ? '微信支付' : '支付宝'} ·{' '}
              {new Date(r.paid!).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })} ·
              流水尾号 {r.tail}
            </div>
            请核对付款人，点击确认收款后记入 PMS。
          </>
        ) : r.state === 'prior' ? (
          <>
            进入收款页前最近一笔{r.method === 'wechat' ? '微信' : '支付宝'}到账{' '}
            {((r.amount ?? 0) / 100).toFixed(2)} 元 ·{' '}
            {new Date(r.paid!).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })} ·
            尾号 {r.tail}。正在等待新交易，若已付款请先人工核对，勿重复支付。
          </>
        ) : r.state === 'different' ? (
          <strong>
            河马付最新到账 {((r.amount ?? 0) / 100).toFixed(2)} 元，与应收不一致，
            {r.amount! > amount ? '多' : '少'} {(Math.abs(r.amount! - amount) / 100).toFixed(2)} 元
          </strong>
        ) : (
          labels[r.state] || '暂时无法核实到账，请勿重复付款'
        )}
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
        {!matched && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => {
              setSample(undefined);
              setManual('');
              setRetry((x) => x + 1);
            }}
          >
            {paused ? '恢复自动核对' : '重新查询'}
          </button>
        )}
        {!paused && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => {
              manualMode();
              onSelect.current('cash');
            }}
          >
            切换人工收款
          </button>
        )}
      </div>
    </div>
  ) : null;
  return {
    panel,
    manualMode,
    proof: matched ? id : undefined,
    blocked: (method: string) =>
      !!id &&
      !paused &&
      ['wechat', 'alipay'].includes(method) &&
      r?.state !== 'disabled' &&
      (!matched || method !== r?.method),
  };
}
