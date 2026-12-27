type ParkingDecision = { kind: 'ordinary'; firstCar: boolean } | { kind: 'approved' | 'adjusted'; paidMonths: number };

export function misParkingPeriod(first: string, months: number, decision: ParkingDecision) {
  if (!/^[1-9]\d{3}(0[1-9]|1[0-2])$/.test(first) || !Number.isInteger(months) || months < 1 || months > 60) {
    throw new Error('请输入有效的六位年月和 1 至 60 个月的续期月数');
  }
  const paid = decision.kind !== 'ordinary'
    ? decision.paidMonths
    : months - (decision.firstCar ? Math.floor(months / 12) * 2 : 0);
  if (!Number.isInteger(paid) || paid < 1 || paid > months) throw new Error('实收月数超出续期范围');
  const year = Number(first.slice(0, 4));
  const start = Number(first.slice(4)) - 1;
  const monthEnds = Array.from({ length: months }, (_, index) =>
    new Date(Date.UTC(year, start + index + 1, 0)).toISOString().slice(0, 10));
  const endDate = monthEnds[months - 1];
  if (endDate.startsWith('+')) throw new Error('续期结束年份超出范围');
  const periods = monthEnds.map(date => date.slice(0, 7).replace('-', ''));
  return { coveredMonths: periods.slice(0, months - paid), chargeMonths: periods.slice(months - paid), endDate };
}
