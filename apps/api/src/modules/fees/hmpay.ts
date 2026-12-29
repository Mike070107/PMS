import { BadRequestException, ConflictException, UnauthorizedException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { AuthUser } from '../../common/current-user.decorator';
import { hashAgentToken } from '../access-card-issuance/agent-auth';

export type Source = {
  tenant: number;
  office: number;
  users: number[];
  merchant: string;
  store: string;
  terminal: string;
  tokenHash: string;
};
export function config(): Source | undefined {
  const raw = process.env.HMPAY_SOURCE;
  if (!raw) return;
  const c = JSON.parse(raw);
  if (
    !Number.isSafeInteger(c.tenant) ||
    c.tenant <= 0 ||
    !Number.isSafeInteger(c.office) ||
    c.office < 0 ||
    !Array.isArray(c.users) ||
    !c.users.every(Number.isSafeInteger) ||
    ![c.merchant, c.store, c.terminal].every((x) => typeof x === 'string' && /^[\w-]{1,64}$/.test(x)) ||
    !/^[0-9a-f]{64}$/.test(c.tokenHash)
  )
    throw new BadRequestException('河马付绑定配置无效');
  return c;
}
export function sourceFor(user: AuthUser) {
  const c = config();
  return c &&
    c.tenant === user.tenantId &&
    c.office === (user.actingOfficeId ?? 0) &&
    c.users.includes(user.id)
    ? c
    : undefined;
}
export function agentSource(token: string) {
  const c = config();
  if (!c || !token || hashAgentToken(token) !== c.tokenHash) throw new UnauthorizedException();
  return c;
}
export const sourceKey = (c: Source) => JSON.stringify([c.tenant, c.office, c.merchant, c.store, c.terminal]);
export type Payment = { trx: string; amount: number; method: 'wechat' | 'alipay'; paid: number };
export function normalize(c: Source, rows: any[], now: number): Payment[] {
  if (!Array.isArray(rows) || rows.length > 10) throw new BadRequestException();
  return rows
    .filter(
      (r) =>
        r &&
        r.merchantNo === c.merchant &&
        r.branchStoreNo === c.store &&
        r.termNo === c.terminal &&
        r.trxType === 'EXPENSE' &&
        r.status === 'SUCCESS' &&
        r.successRefundAmount === 0 &&
        !r.refundStatusViewDesc &&
        ['WEIXIN', 'ALIPAY'].includes(r.payWayCode) &&
        typeof r.trxNo === 'string' &&
        /^[\w-]{1,100}$/.test(r.trxNo) &&
        Number.isSafeInteger(r.paySuccessTime) &&
        r.paySuccessTime <= now &&
        now - r.paySuccessTime <= 300000 &&
        typeof r.orderAmount === 'number' &&
        r.orderAmount > 0 &&
        r.orderAmount <= 21474836.47 &&
        /^\d+(\.\d{1,2})?$/.test(String(r.orderAmount)),
    )
    .map((r) => ({
      trx: r.trxNo,
      amount: Math.round(r.orderAmount * 100),
      method: r.payWayCode === 'WEIXIN' ? ('wechat' as const) : ('alipay' as const),
      paid: r.paySuccessTime,
    }))
    .sort((a, b) => b.paid - a.paid);
}
export function decide(feed: any, s: any, now: number) {
  if(feed?.state==='login')return {state:'login'};
  if (!feed || now - Number(feed.checked) > 10000) return { state: 'offline' };
  if (feed.state !== 'ok') return { state: feed.state as string };
  const rows: Payment[] = feed.rows.filter(
    (r: Payment) => r.paid >= Number(s.started) && r.paid <= now && now - r.paid <= 300000,
  );
  const p = rows[0];
  if (!p) {
    const recent: Payment | undefined = feed.rows[0];
    if (recent && recent.paid < Number(s.started) && now - recent.paid <= 300000)
      return {
        state: 'prior',
        amount: recent.amount,
        paid: recent.paid,
        method: recent.method,
        tail: recent.trx.slice(-4),
      };
    return { state: 'waiting' };
  }
  if (p.amount !== s.amount) return { state: 'different', amount: p.amount };
  if (rows.filter((r) => r.amount === s.amount).length !== 1 || rows[1]?.paid === p.paid)
    return { state: 'ambiguous' };
  return { state: 'match', payment: p };
}
export async function inspect(m: EntityManager, c: Source, s: any, now: number) {
  const [feed] = await m.query('SELECT * FROM hmpay_feed WHERE source=$1 FOR SHARE', [s.source]);
  const result = decide(feed, s, now),
    p = result.payment;
  if (!p) return result;
  const [other] = await m.query(
    `SELECT EXISTS(SELECT 1 FROM hmpay_receipts WHERE merchant=$1 AND trx=$2) used,
 EXISTS(SELECT 1 FROM hmpay_sessions WHERE source=$3 AND id<>$4 AND amount=$5 AND started<=$6 AND touched>=$6-10000) ambiguous`,
    [c.merchant, p.trx, s.source, s.id, s.amount, p.paid],
  );
  return other.used ? { state: 'used' } : other.ambiguous ? { state: 'ambiguous' } : result;
}
// Bind a browser checkout to a single business target. Never persist plate or bill lists in the feed.
export function targetHash(target: string) {
  if (typeof target !== 'string' || target.length > 4096 || !target.length)
    throw new BadRequestException('收费对象无效');
  return hashAgentToken(target);
}
export async function bindHmpay(
  m: EntityManager,
  user: AuthUser,
  id: string,
  txn: number,
  amount: number,
  method: string,
  target: string,
) {
  const c = sourceFor(user),
    now = Date.now();
  if (!c || !m?.queryRunner?.isTransactionActive)
    throw new ConflictException('河马付收款条件已变化，未登记收款');
  const [s] = await m.query(
    'SELECT * FROM hmpay_sessions WHERE id=$1 AND actor=$2 AND source=$3 FOR UPDATE',
    [id, user.id, sourceKey(c)],
  );
  if (!s || s.target !== targetHash(target) || s.amount !== amount || now - Number(s.touched) > 15000)
    throw new ConflictException('未登记收款，请重新核对河马付金额');
  const { payment: p } = await inspect(m, c, s, now);
  if (!p || p.trx !== s.candidate || p.method !== method)
    throw new ConflictException('河马付交易已变化或已核销，未登记收款，请重新核对');
  const saved = await m.query(
    `INSERT INTO hmpay_receipts(merchant,trx,source,tenant,actor,session_id,amount,method,paid_at,txn_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING txn_id`,
    [c.merchant, p.trx, s.source, c.tenant, user.id, id, amount, method, p.paid, txn],
  );
  if (!saved.length) throw new ConflictException('河马付流水已使用，本次未登记收款，请勿重复收款');
}
