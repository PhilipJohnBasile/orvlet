// ============================================================
// Money and time helpers for merchant_feeds (specs/merchant-feed-cart.md, parity row 1517).
// Amounts are kept in minor units of their own currency and never converted.
// ============================================================

import type { MerchantMoney } from "@orvlet/contracts";

export interface Money {
  /** Integer amount in the currency's minor unit. */
  minor: number;
  currency: string;
}

const digitsCache = new Map<string, number>();

/** ISO 4217 minor-unit digits (2 for USD, 0 for JPY); undefined for an unknown code. */
export function currencyDigits(currency: string): number | undefined {
  const code = currency.toUpperCase();
  if (!/^[A-Z]{3}$/u.test(code)) return undefined;
  const cached = digitsCache.get(code);
  if (cached !== undefined) return cached;
  try {
    const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("currency");
    if (supported && !supported.includes(code)) return undefined;
    const digits = new Intl.NumberFormat("en-US", { style: "currency", currency: code }).resolvedOptions().maximumFractionDigits ?? 2;
    digitsCache.set(code, digits);
    return digits;
  } catch {
    return undefined;
  }
}

/** "15.00 USD", "USD 15.00", "1,299.99 EUR" or a number with a separate currency. */
export function parseMoney(raw: unknown, fallbackCurrency?: string): Money | { error: string } {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const value = record.value ?? record.amount ?? record.price;
    const currency = record.currency ?? record.currencyCode ?? record.priceCurrency;
    return parseMoney(`${String(value ?? "")} ${String(currency ?? "")}`.trim(), fallbackCurrency);
  }
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  if (!text) return { error: "no price" };
  const codes = [...text.matchAll(/\b([A-Za-z]{3})\b/gu)];
  const known = codes.find((match) => currencyDigits(match[1]!) !== undefined);
  const currency = (known?.[1] ?? (codes.length === 0 ? fallbackCurrency : codes[0]![1]) ?? "").toUpperCase();
  if (!currency) return { error: `price "${text}" states no currency` };
  const digits = currencyDigits(currency);
  if (digits === undefined) return { error: `unknown currency "${currency}"` };
  const withoutCode = known ? text.slice(0, known.index) + text.slice(known.index! + 3) : text;
  const numberText = withoutCode.replace(/[\s\u00a0$€£¥]/gu, "");
  const normalized = /^\d{1,3}(\.\d{3})+,\d+$/u.test(numberText) || /^\d+,\d{1,2}$/u.test(numberText)
    ? numberText.replace(/\./gu, "").replace(",", ".")
    : numberText.replace(/,/gu, "");
  if (!/^\d+(\.\d+)?$/u.test(normalized)) return { error: `price "${text}" is not a number` };
  return { minor: Math.round(Number(normalized) * 10 ** digits), currency };
}

export function toView(money: Money): MerchantMoney {
  const digits = currencyDigits(money.currency) ?? 2;
  return { amount: money.minor / 10 ** digits, currency: money.currency };
}

export function formatMoney(money: Money | MerchantMoney): string {
  const view = "minor" in money ? toView(money) : money;
  const digits = currencyDigits(view.currency) ?? 2;
  return `${view.amount.toFixed(digits)} ${view.currency}`;
}

/** Normalises "-0800" offsets to "-08:00" and parses; a date alone is UTC midnight (or end of day). */
export function parseFeedTime(raw: string, endOfDay = false): number | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/u.test(text)) {
    const ms = Date.parse(`${text}T${endOfDay ? "23:59:59.999" : "00:00:00"}Z`);
    return Number.isNaN(ms) ? undefined : ms;
  }
  const normalized = text.replace(/([+-]\d{2})(\d{2})$/u, "$1:$2").replace(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})([+-]|Z)/u, "$1:00$2");
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? undefined : ms;
}

/** "start/end" effective-date range; either side may be missing. */
export function parseRange(raw: string | undefined): { from?: number; to?: number; fromText?: string; toText?: string } | { error: string } {
  if (!raw || !raw.trim()) return {};
  const [start, end] = raw.split("/");
  const from = start ? parseFeedTime(start) : undefined;
  const to = end ? parseFeedTime(end, true) : undefined;
  if ((start && from === undefined) || (end && to === undefined)) return { error: `cannot read the date range "${raw}"` };
  return {
    ...(from !== undefined ? { from, fromText: start!.trim() } : {}),
    ...(to !== undefined ? { to, toText: end!.trim() } : {}),
  };
}
