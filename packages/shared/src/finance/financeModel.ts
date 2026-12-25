// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Private financial workspace data model (specs/personal-finance-workspace.md, row 1485).
// Amounts are integer minor units. Every record carries its currency and statement date; nothing in
// this module converts between currencies or guesses a missing currency.

export type FinanceDate = string; // ISO yyyy-mm-dd

export interface FinanceTransaction {
  /** Stable id: sha256 over the reconciliation key and its occurrence number. */
  id: string;
  connectionId: string;
  accountId: string;
  postedDate: FinanceDate;
  description: string;
  /** Signed minor units: negative is money leaving the account. */
  amountMinor: number;
  currency: string;
  /** Statement date of the newest statement that contains this transaction. */
  statementDate: FinanceDate;
  /** Every import id that contained this transaction (provenance). */
  sourceImportIds: string[];
  externalId?: string;
  category: string;
  /** Set when paired with an opposite movement on another own account. */
  internalTransferWith?: string;
}

export interface ParsedStatementTransaction {
  postedDate: FinanceDate;
  description: string;
  amountMinor: number;
  externalId?: string;
}

export interface ParsedStatement {
  format: "csv" | "ofx";
  accountId: string;
  currency: string;
  statementDate: FinanceDate;
  statementDateSource: "declared" | "derived-from-last-transaction";
  closingBalanceMinor?: number;
  transactions: ParsedStatementTransaction[];
}

export interface ImportRecord {
  id: string;
  connectionId: string;
  sourceName: string;
  accountId: string;
  currency: string;
  statementDate: FinanceDate;
  statementDateSource: ParsedStatement["statementDateSource"];
  closingBalanceMinor?: number;
  importedAt: string;
  transactionCount: number;
  addedCount: number;
  duplicateCount: number;
}

export interface Provenance {
  currency: string;
  statementDate: FinanceDate;
  importIds: string[];
}

export class FinanceError extends Error {
  constructor(
    readonly code:
      | "invalid_input"
      | "currency_required"
      | "ambiguous_date"
      | "unknown_connection"
      | "closed_session"
      | "mixed_currency",
    message: string,
  ) {
    super(message);
    this.name = "FinanceError";
  }
}

const MINOR_DIGITS: Record<string, number> = { JPY: 0, KRW: 0, VND: 0, BHD: 3, KWD: 3, OMR: 3, JOD: 3 };

export function minorDigits(currency: string): number {
  return MINOR_DIGITS[currency] ?? 2;
}

export function normalizeCurrency(raw: string | undefined): string {
  const value = (raw ?? "").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(value)) {
    throw new FinanceError("currency_required", `A three-letter ISO currency code is required, got "${raw ?? ""}".`);
  }
  return value;
}

/** Parses "-1,234.56", "(12.30)", "$12.30", "12.30-" into signed minor units with "." decimals. */
export function parseAmountToMinor(raw: string, currency: string): number {
  let text = raw.trim();
  let negative = false;
  if (/^\(.*\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1);
  }
  if (text.endsWith("-")) {
    negative = !negative;
    text = text.slice(0, -1);
  }
  if (text.startsWith("-")) {
    negative = !negative;
    text = text.slice(1);
  } else if (text.startsWith("+")) {
    text = text.slice(1);
  }
  text = text.replace(/[^0-9.,]/g, "").replace(/,/g, "");
  const match = /^(\d*)(?:\.(\d+))?$/.exec(text);
  if (!match || (match[1] === "" && match[2] === undefined)) {
    throw new FinanceError("invalid_input", `Cannot read amount "${raw}".`);
  }
  const digits = minorDigits(currency);
  const fraction = match[2] ?? "";
  if (fraction.length > digits && /[1-9]/.test(fraction.slice(digits))) {
    throw new FinanceError("invalid_input", `Amount "${raw}" has more than ${digits} decimals for ${currency}.`);
  }
  const minor = Number(`${match[1] || "0"}${fraction.padEnd(digits, "0").slice(0, digits)}`);
  return negative ? -minor : minor;
}

export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function dayNumber(date: FinanceDate): number {
  return Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
}

export function addDays(date: FinanceDate, days: number): FinanceDate {
  return new Date((dayNumber(date) + days) * 86_400_000).toISOString().slice(0, 10);
}

export function addMonths(date: FinanceDate, months: number): FinanceDate {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}
