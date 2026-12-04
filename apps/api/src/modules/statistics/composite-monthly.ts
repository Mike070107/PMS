import { roundRatePct } from './arrears.util';

export type CompositeGroup = 'office' | 'nature' | 'fee';

// Months are MIS calendar months (YYYYMM). Grouping identical histories in SQL
// preserves the calculation and keeps individual household records out of the response.
export interface CompositeHistory {
  key: string;
  period: string;
  paid: string | null;
  refund: string | null;
  changed: string | null;
  booked: string | null;
  adjusted: string | null;
  cents: string | number;
}

export function emptyCompositeAmounts() {
  return {
    monthDue: 0, adjustment: 0, yearDue: 0, openingArrears: 0,
    paidCurrent: 0, paidYear: 0, paidOld: 0, prepaid: 0, transferred: 0, prepaidBalance: 0,
    yearCollected: 0, oldCollected: 0, oldRefunds: 0, bookCollected: 0, overpaid: 0,
  };
}
export type CompositeAmounts = ReturnType<typeof emptyCompositeAmounts>;

function accrue(a: CompositeAmounts, h: CompositeHistory, month: string, yearStart: string, cents: number) {
  const { period, changed, booked, adjusted, paid } = h;
  const old = period < yearStart;
  const outstandingAtOpening = !paid || paid >= yearStart;
  if (changed) {
    if (changed > month || (booked && booked <= period)) return;
    if (changed < yearStart) {
      if (outstandingAtOpening) a.openingArrears += cents;
    } else if (period <= month) {
      if (old) a.openingArrears += cents;
      else {
        a.yearDue += cents;
        if (changed === month) a.adjustment += cents;
      }
    }
    return;
  }
  if (booked || adjusted) {
    if (!booked || !adjusted) return;
    if (booked <= period && adjusted <= month) {
      if (adjusted >= yearStart && period < month) {
        if (old && outstandingAtOpening) a.openingArrears -= cents;
        if (!old) {
          a.yearDue -= cents;
          if (adjusted === month) a.adjustment -= cents;
        }
      }
      return;
    }
  }
  if (period === month) a.monthDue += cents;
  if (!old && period <= month) a.yearDue += cents;
  if (old && outstandingAtOpening) a.openingArrears += cents;
}

export function addCompositeHistory(a: CompositeAmounts, h: CompositeHistory, month: string) {
  const yearStart = month.slice(0, 4) + '01';
  const { period, paid, refund, changed, booked, adjusted } = h;
  const cents = Number(h.cents);
  accrue(a, h, month, yearStart, cents);
  const old = period < yearStart;
  const future = period > month;
  // The old report books receipts and refunds on their own dates. It retains
  // the original receipt in a report for a month before its refund.
  const eligibleReceipt = changed || (!!booked === !!adjusted);
  if (eligibleReceipt && paid && paid <= month) {
    if (paid === month) {
      if (old) a.paidOld += cents;
      else if (future) a.prepaid += cents;
      else if (period === month) a.paidCurrent += cents;
      else a.paidYear += cents;
    }
    if (paid < month && period === month) a.transferred += cents;
    if (future) a.prepaidBalance += cents;
    else if (!old) a.yearCollected += cents;
    else if (paid >= yearStart) a.oldCollected += cents;
    if (booked && adjusted && adjusted <= month && period >= booked && (!refund || refund > month)) {
      a.overpaid += cents;
    }
  }
  if (refund && refund >= yearStart && refund <= month) {
    if (old) a.oldRefunds += cents;
    else if (future) a.prepaidBalance -= cents;
    else a.yearCollected -= cents;
    if (period === month && paid && paid < month) a.transferred -= cents;
    if (refund === month) {
      if (old) a.paidOld -= cents;
      else if (future) a.prepaid -= cents;
      else if (period < month) a.paidYear -= cents;
      else if (paid === month) a.paidCurrent -= cents;
    }
    a.bookCollected -= cents;
  }
  if (paid && paid >= yearStart && paid <= month) a.bookCollected += cents;
}

// References [2]–[27] in 一通 MIS. Rates must be calculated after summing the
// underlying amounts, including on the total row.
export function compositeMetrics(a: CompositeAmounts) {
  const due = a.yearDue + a.openingArrears;
  const collected = a.paidCurrent + a.paidYear + a.paidOld + a.prepaid;
  const yearArrears = a.yearDue - a.yearCollected;
  const oldArrears = a.openingArrears - a.oldCollected;
  return { ...a, totalDue: due, collected, yearArrears, oldArrears, totalArrears: yearArrears + oldArrears,
    monthRate: roundRatePct(a.paidCurrent + a.transferred, a.monthDue),
    yearRate: roundRatePct(a.yearCollected, a.yearDue), oldRate: roundRatePct(a.oldCollected, a.openingArrears),
    totalRate: roundRatePct(a.yearCollected + a.oldCollected, due),
    recovered: a.paidYear + a.paidOld, monthArrears: a.monthDue - a.paidCurrent - a.transferred,
  };
}
