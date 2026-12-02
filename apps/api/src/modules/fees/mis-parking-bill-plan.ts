export interface ParkingSourceBill {
  period: string;
  id: string;
  paid: boolean;
  refunded: boolean;
  cents: number;
}

/** Caller scopes all rows to one authorized registration and fee code. */
export function planParkingBills(
  chargeMonths: readonly string[],
  coveredMonths: readonly string[],
  rows: ParkingSourceBill[],
  monthlyRate: (period: string) => number,
) {
  if (rows.some(row => coveredMonths.includes(row.period))) {
    throw new Error('优惠覆盖月份已有 MIS 账单，请先核对');
  }
  return chargeMonths.map(period => {
    const matches = rows.filter(row => row.period === period);
    if (matches.length > 1) throw new Error(period + ' 有多条 MIS 账单，请核对');
    const row = matches[0];
    if (row?.refunded || (row && (!Number.isSafeInteger(row.cents) || row.cents < 0))) {
      throw new Error(period + ' 账单已退款或金额异常，请核对');
    }
    if (row?.paid) return {period, action:'paid' as const, billId:row.id, collectCents:0};
    const rate = monthlyRate(period);
    if (!Number.isSafeInteger(rate) || rate < 0 || rate > 2147483647) throw new Error(period + ' 月费率无效');
    if (row && row.cents !== rate) throw new Error(period + ' 已有应收与登记月费率不一致');
    return {period, action:row ? 'reuse' as const : 'create' as const, billId:row?.id ?? null, collectCents:rate};
  });
}

export function parkingAmountCents(value:unknown):number {
  const match = /^(-?)(\d+)(?:\.(\d{1,2})0{0,2})?$/.exec(String(value));
  if (!match) throw new Error('MIS停车金额为空或不能精确换算为分');
  const amount = Number(BigInt(match[2]) * 100n + BigInt((match[3] || '').padEnd(2, '0')));
  if (!Number.isSafeInteger(amount)) throw new Error('MIS停车金额超出范围');
  return match[1] ? -amount : amount;
}
