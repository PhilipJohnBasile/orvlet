// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Parsers for user-selected statement files: CSV and OFX/QFX. Pure text in, ParsedStatement out; no
// file or network access here. A missing currency is refused, never guessed.
import {
  FinanceError,
  isIsoDate,
  normalizeCurrency,
  parseAmountToMinor,
  type FinanceDate,
  type ParsedStatement,
  type ParsedStatementTransaction,
} from "./financeModel.js";

export interface CsvImportOptions {
  accountId: string;
  /** Required unless the file has a currency column. */
  currency?: string;
  /** Statement date printed on the statement. Without it the last posted date is used and recorded as derived. */
  statementDate?: FinanceDate;
  /** Required when dates are not ISO: slash dates are ambiguous and never guessed. */
  dateFormat?: "iso" | "mdy" | "dmy";
  closingBalance?: string;
}

export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (row.some((cell) => cell.trim() !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== "")) rows.push(row);
  return rows;
}

function toIsoDate(raw: string, format: CsvImportOptions["dateFormat"]): FinanceDate {
  const text = raw.trim();
  if (isIsoDate(text)) return text;
  const slash = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/.exec(text);
  if (slash) {
    if (!format || format === "iso") {
      throw new FinanceError("ambiguous_date", `Date "${raw}" is ambiguous; pass dateFormat "mdy" or "dmy".`);
    }
    const [a, b, y] = [slash[1]!, slash[2]!, slash[3]!];
    const [month, day] = format === "mdy" ? [a, b] : [b, a];
    const iso = `${y}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
    if (isIsoDate(iso)) return iso;
  }
  throw new FinanceError("invalid_input", `Cannot read date "${raw}".`);
}

export function parseCsvStatement(text: string, options: CsvImportOptions): ParsedStatement {
  const rows = parseCsvRows(text);
  if (rows.length < 2) throw new FinanceError("invalid_input", "The CSV file has no transactions.");
  const header = rows[0]!.map((cell) => cell.trim().toLowerCase());
  const col = (...names: string[]) => header.findIndex((cell) => names.includes(cell));
  const dateCol = col("date", "posted", "posted date", "transaction date");
  const descCol = col("description", "memo", "payee", "name", "details");
  const amountCol = col("amount");
  const debitCol = col("debit", "withdrawal");
  const creditCol = col("credit", "deposit");
  const currencyCol = col("currency");
  const idCol = col("id", "fitid", "reference", "transaction id");
  if (dateCol < 0 || descCol < 0 || (amountCol < 0 && debitCol < 0 && creditCol < 0)) {
    throw new FinanceError("invalid_input", "The CSV needs date, description and amount (or debit/credit) columns.");
  }
  const fileCurrencies = new Set<string>();
  const parsed: Array<ParsedStatementTransaction & { currency?: string }> = [];
  for (const cells of rows.slice(1)) {
    const rowCurrency = currencyCol >= 0 && cells[currencyCol]?.trim() ? normalizeCurrency(cells[currencyCol]) : undefined;
    if (rowCurrency) fileCurrencies.add(rowCurrency);
    const currencyForAmount = rowCurrency ?? (options.currency ? normalizeCurrency(options.currency) : undefined);
    if (!currencyForAmount) {
      throw new FinanceError("currency_required", "Statement currency is required: pass currency or include a currency column.");
    }
    let amountMinor: number;
    if (amountCol >= 0 && cells[amountCol]?.trim()) {
      amountMinor = parseAmountToMinor(cells[amountCol]!, currencyForAmount);
    } else {
      const debit = debitCol >= 0 && cells[debitCol]?.trim() ? parseAmountToMinor(cells[debitCol]!, currencyForAmount) : 0;
      const credit = creditCol >= 0 && cells[creditCol]?.trim() ? parseAmountToMinor(cells[creditCol]!, currencyForAmount) : 0;
      amountMinor = Math.abs(credit) - Math.abs(debit);
    }
    const externalId = idCol >= 0 ? cells[idCol]?.trim() || undefined : undefined;
    parsed.push({
      postedDate: toIsoDate(cells[dateCol] ?? "", options.dateFormat),
      description: (cells[descCol] ?? "").trim(),
      amountMinor,
      ...(externalId ? { externalId } : {}),
      ...(rowCurrency ? { currency: rowCurrency } : {}),
    });
  }
  const declared = options.currency ? normalizeCurrency(options.currency) : undefined;
  const all = new Set([...fileCurrencies, ...(declared ? [declared] : [])]);
  if (all.size !== 1) {
    throw new FinanceError("mixed_currency", `A statement has exactly one currency; found ${[...all].join(", ") || "none"}.`);
  }
  const currency = [...all][0]!;
  return finishStatement("csv", options.accountId, currency, parsed, options.statementDate, options.closingBalance);
}

function finishStatement(
  format: ParsedStatement["format"],
  accountId: string,
  currency: string,
  transactions: ParsedStatementTransaction[],
  declaredDate: FinanceDate | undefined,
  closingBalance: string | undefined,
): ParsedStatement {
  if (!accountId.trim()) throw new FinanceError("invalid_input", "An account id is required.");
  if (transactions.length === 0) throw new FinanceError("invalid_input", "The statement has no transactions.");
  if (declaredDate !== undefined && !isIsoDate(declaredDate)) {
    throw new FinanceError("invalid_input", `Statement date "${declaredDate}" is not an ISO date.`);
  }
  const last = transactions.map((t) => t.postedDate).sort().at(-1)!;
  return {
    format,
    accountId: accountId.trim(),
    currency,
    statementDate: declaredDate ?? last,
    statementDateSource: declaredDate ? "declared" : "derived-from-last-transaction",
    ...(closingBalance !== undefined ? { closingBalanceMinor: parseAmountToMinor(closingBalance, currency) } : {}),
    transactions: transactions.map(({ postedDate, description, amountMinor, externalId }) => ({
      postedDate,
      description,
      amountMinor,
      ...(externalId ? { externalId } : {}),
    })),
  };
}

function ofxTag(block: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([^<\\r\\n]*)`, "i").exec(block);
  return match?.[1]?.trim() || undefined;
}

function ofxDate(raw: string | undefined): FinanceDate {
  const match = /^(\d{4})(\d{2})(\d{2})/.exec(raw ?? "");
  const iso = match ? `${match[1]}-${match[2]}-${match[3]}` : "";
  if (!isIsoDate(iso)) throw new FinanceError("invalid_input", `Cannot read OFX date "${raw ?? ""}".`);
  return iso;
}

/** OFX 1.x (SGML) and 2.x (XML) bank statements: STMTTRN blocks, CURDEF, DTASOF/DTEND, LEDGERBAL. */
export function parseOfxStatement(text: string, options: { accountId?: string } = {}): ParsedStatement {
  const currency = normalizeCurrency(ofxTag(text, "CURDEF"));
  const accountId = options.accountId ?? ofxTag(text, "ACCTID");
  if (!accountId) throw new FinanceError("invalid_input", "The OFX file has no ACCTID; pass accountId.");
  const blocks = [...text.matchAll(/<STMTTRN>([\s\S]*?)(?=<\/STMTTRN>|<STMTTRN>|<\/BANKTRANLIST>)/gi)].map((m) => m[1]!);
  const transactions: ParsedStatementTransaction[] = blocks.map((block) => {
    const externalId = ofxTag(block, "FITID");
    return {
      postedDate: ofxDate(ofxTag(block, "DTPOSTED")),
      description: ofxTag(block, "NAME") ?? ofxTag(block, "MEMO") ?? "",
      amountMinor: parseAmountToMinor(ofxTag(block, "TRNAMT") ?? "", currency),
      ...(externalId ? { externalId } : {}),
    };
  });
  const asOfRaw = ofxTag(text, "DTASOF") ?? ofxTag(text, "DTEND");
  const ledger = /<LEDGERBAL>([\s\S]*?)(?=<\/LEDGERBAL>|<AVAILBAL>|<\/STMTRS>)/i.exec(text)?.[1];
  return finishStatement(
    "ofx",
    accountId,
    currency,
    transactions,
    asOfRaw ? ofxDate(asOfRaw) : undefined,
    ledger ? ofxTag(ledger, "BALAMT") : undefined,
  );
}
