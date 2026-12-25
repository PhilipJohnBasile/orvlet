// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Source-bound analysis over reconciled transactions. Currencies are never summed together: every
// output row is one currency and states the newest statement date and import ids it rests on.
import {
  addDays,
  addMonths,
  dayNumber,
  minorDigits,
  type FinanceDate,
  type FinanceTransaction,
  type Provenance,
} from "./financeModel.js";

export interface SpendingRow extends Provenance {
  totalSpentMinor: number;
  totalIncomeMinor: number;
  byCategory: Array<{ category: string; spentMinor: number; transactionCount: number }>;
  excludedInternalTransfers: number;
}

export type Cadence = "weekly" | "monthly" | "yearly";

export interface SubscriptionRow extends Provenance {
  merchant: string;
  accountId: string;
  amountMinor: number;
  cadence: Cadence;
  occurrences: number;
  lastPaidDate: FinanceDate;
  nextExpectedDate: FinanceDate;
}

export interface UpcomingPaymentRow extends Provenance {
  merchant: string;
  accountId: string;
  amountMinor: number;
  expectedDate: FinanceDate;
  basis: "recurring-pattern";
  /** The statement date the projection starts from; it is a projection, not a scheduled payment. */
  asOf: FinanceDate;
}

export function provenanceOf(transactions: FinanceTransaction[], currency: string): Provenance {
  const ids = new Set<string>();
  let date = "";
  for (const t of transactions) {
    for (const id of t.sourceImportIds) ids.add(id);
    if (t.statementDate > date) date = t.statementDate;
  }
  return { currency, statementDate: date, importIds: [...ids].sort() };
}

function byCurrency(transactions: FinanceTransaction[]): Map<string, FinanceTransaction[]> {
  const map = new Map<string, FinanceTransaction[]>();
  for (const t of transactions) {
    const list = map.get(t.currency) ?? [];
    list.push(t);
    map.set(t.currency, list);
  }
  return map;
}

export function analyzeSpending(
  transactions: FinanceTransaction[],
  range: { from?: FinanceDate; to?: FinanceDate } = {},
): SpendingRow[] {
  const rows: SpendingRow[] = [];
  for (const [currency, all] of [...byCurrency(transactions)].sort(([a], [b]) => a.localeCompare(b))) {
    const inRange = all.filter(
      (t) => (!range.from || t.postedDate >= range.from) && (!range.to || t.postedDate <= range.to),
    );
    if (inRange.length === 0) continue;
    const real = inRange.filter((t) => !t.internalTransferWith);
    const categories = new Map<string, { spentMinor: number; transactionCount: number }>();
    let spent = 0;
    let income = 0;
    for (const t of real) {
      if (t.amountMinor < 0) {
        spent += -t.amountMinor;
        const c = categories.get(t.category) ?? { spentMinor: 0, transactionCount: 0 };
        c.spentMinor += -t.amountMinor;
        c.transactionCount += 1;
        categories.set(t.category, c);
      } else income += t.amountMinor;
    }
    rows.push({
      ...provenanceOf(inRange, currency),
      totalSpentMinor: spent,
      totalIncomeMinor: income,
      byCategory: [...categories]
        .map(([category, v]) => ({ category, ...v }))
        .sort((a, b) => b.spentMinor - a.spentMinor || a.category.localeCompare(b.category)),
      excludedInternalTransfers: inRange.length - real.length,
    });
  }
  return rows;
}

export function normalizeMerchant(description: string): string {
  return description
    .toLowerCase()
    .replace(/\b\d{3,}\b/g, " ")
    .replace(/[^a-z]+/g, " ")
    .trim();
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : Math.round((s[mid - 1]! + s[mid]!) / 2);
}

function cadenceOf(gaps: number[]): Cadence | undefined {
  const m = median(gaps);
  const near = (target: number, tol: number) => gaps.every((g) => Math.abs(g - target) <= tol) && Math.abs(m - target) <= tol;
  if (near(7, 1)) return "weekly";
  if (gaps.every((g) => g >= 27 && g <= 34)) return "monthly";
  if (near(365, 5)) return "yearly";
  return undefined;
}

function advance(date: FinanceDate, cadence: Cadence): FinanceDate {
  if (cadence === "weekly") return addDays(date, 7);
  return addMonths(date, cadence === "monthly" ? 1 : 12);
}

/** Recurring outflows: at least three payments to one merchant, one amount (within 5%), steady cadence. */
export function detectSubscriptions(transactions: FinanceTransaction[]): SubscriptionRow[] {
  const groups = new Map<string, FinanceTransaction[]>();
  for (const t of transactions) {
    if (t.amountMinor >= 0 || t.internalTransferWith) continue;
    const merchant = normalizeMerchant(t.description);
    if (!merchant) continue;
    const key = `${t.accountId}\u0000${t.currency}\u0000${merchant}`;
    const list = groups.get(key) ?? [];
    list.push(t);
    groups.set(key, list);
  }
  const rows: SubscriptionRow[] = [];
  for (const [key, list] of groups) {
    if (list.length < 3) continue;
    const sorted = [...list].sort((a, b) => a.postedDate.localeCompare(b.postedDate));
    const amounts = sorted.map((t) => -t.amountMinor);
    const mid = median(amounts);
    if (!amounts.every((a) => Math.abs(a - mid) <= mid * 0.05)) continue;
    const gaps = sorted.slice(1).map((t, i) => dayNumber(t.postedDate) - dayNumber(sorted[i]!.postedDate));
    const cadence = cadenceOf(gaps);
    if (!cadence) continue;
    const [accountId, currency, merchant] = key.split("\u0000") as [string, string, string];
    const last = sorted.at(-1)!.postedDate;
    rows.push({
      ...provenanceOf(sorted, currency),
      merchant,
      accountId,
      amountMinor: mid,
      cadence,
      occurrences: sorted.length,
      lastPaidDate: last,
      nextExpectedDate: advance(last, cadence),
    });
  }
  return rows.sort((a, b) => a.merchant.localeCompare(b.merchant) || a.currency.localeCompare(b.currency));
}

export function upcomingPayments(
  subscriptions: SubscriptionRow[],
  asOfByCurrency: Record<string, FinanceDate>,
  horizonDays: number,
): UpcomingPaymentRow[] {
  const rows: UpcomingPaymentRow[] = [];
  for (const s of subscriptions) {
    const asOf = asOfByCurrency[s.currency] ?? s.statementDate;
    if (s.nextExpectedDate > asOf && s.nextExpectedDate <= addDays(asOf, horizonDays)) {
      rows.push({
        currency: s.currency,
        statementDate: s.statementDate,
        importIds: s.importIds,
        merchant: s.merchant,
        accountId: s.accountId,
        amountMinor: s.amountMinor,
        expectedDate: s.nextExpectedDate,
        basis: "recurring-pattern",
        asOf,
      });
    }
  }
  return rows.sort((a, b) => a.expectedDate.localeCompare(b.expectedDate) || a.merchant.localeCompare(b.merchant));
}

export function formatMinor(minor: number, currency: string): string {
  const digits = minorDigits(currency);
  const abs = Math.abs(minor);
  const text = digits === 0 ? String(abs) : `${Math.floor(abs / 10 ** digits)}.${String(abs % 10 ** digits).padStart(digits, "0")}`;
  return `${minor < 0 ? "-" : ""}${text} ${currency}`;
}
