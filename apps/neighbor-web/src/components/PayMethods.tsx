export interface PayOption { value: string; label: string }

const CORE = [
  { kind: 'wechat', color: '#13843f', glyph: <><path d="M14 16c-2 2-4 2-7 1l-4 2 1-4C0 10 4 4 10 4s10 5 7 9"/><path d="M19 20c-6 1-9-5-5-8 4-3 10 0 8 4l1 5Z"/><path d="M7 9h.1M12 9h.1M16 15h.1M20 15h.1"/></> },
  { kind: 'alipay', color: '#117ab3', glyph: <><rect x="2" y="2" width="20" height="20" rx="5"/><path d="M7 7h10M12 4v6m-5 1h10c-2 7-9 9-11 6-2-4 4-5 14 1"/></> },
  { kind: 'cash', color: '#a56b16', glyph: <><rect x="2" y="5" width="20" height="14" rx="2"/><circle cx="12" cy="12" r="3"/><path d="M5 9v6m14-6v6"/></> },
] as const;
type Kind = typeof CORE[number]['kind'];
function kindOf(key: string): Kind | null {
  const k = key.toLowerCase();
  if (key.includes('微信') || k.includes('wechat')) return 'wechat';
  if (key.includes('支付宝') || k.includes('alipay')) return 'alipay';
  if (key.includes('现金') || k.includes('cash')) return 'cash';
  return null;
}

export default function PayMethods({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: PayOption[] }) {
  // 三张常用卡(按 微信/支付宝/现金 固定顺序取 options 里对应项);其余进「其他」
  const coreOpts: Record<Kind, PayOption | undefined> = { wechat: undefined, alipay: undefined, cash: undefined };
  const others: PayOption[] = [];
  for (const o of options) {
    const k = kindOf(`${o.value}${o.label}`);
    if (k && !coreOpts[k]) coreOpts[k] = o;
    else others.push(o);
  }
  const cards = CORE.filter((c) => coreOpts[c.kind]).map((c) => ({ ...c, opt: coreOpts[c.kind]! }));
  const isOther = !cards.some((c) => c.opt.value === value);

  return (
    <>
      <div className="pm-grid">
        {cards.map((c) => {
          const on = !isOther && value === c.opt.value;
          return (
            <button type="button" key={c.kind} aria-pressed={on} className={`pm-opt ${on ? 'on' : ''}`} onClick={() => onChange(c.opt.value)}>
              <svg viewBox="0 0 24 24" width="27" height="27" fill="none" stroke={c.color}
                strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {c.glyph}
              </svg>
              <b>{c.opt.label}</b>
            </button>
          );
        })}
      </div>
      <div className="pm-other">
        <label>其他收款方式（可新增）</label>
        <input
          className="in"
          list="pm-other-list"
          value={isOther ? value : ''}
          placeholder="选择或输入收款方式"
          onChange={(e) => onChange(e.target.value)}
        />
        <datalist id="pm-other-list">
          {others.map((o) => <option key={o.value} value={o.label} />)}
        </datalist>
      </div>
    </>
  );
}
