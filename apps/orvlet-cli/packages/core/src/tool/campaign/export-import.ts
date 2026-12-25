// ============================================================
// Campaign export reader (specs/campaign-workbench.md, parity row 1521). Pure: decoded text in,
// typed rows with their source line out. A missing cell stays missing (never zero); summary rows
// and unreadable rows are skipped with their reason.
// ============================================================

import { detectDelimiter, normalizeHeader, parseDelimited } from "../tabular/delimited.js";

export type CampaignField =
  | "campaign"
  | "ad_group"
  | "ad"
  | "date"
  | "channel"
  | "impressions"
  | "clicks"
  | "cost"
  | "conversions"
  | "value"
  | "currency"
  | "budget"
  | "status";

const ALIASES: Record<CampaignField, readonly string[]> = {
  campaign: ["campaign", "campaign name"],
  ad_group: ["ad group", "ad group name", "ad set", "ad set name"],
  ad: ["ad", "ad name", "ad id"],
  date: ["day", "date", "reporting starts", "week", "month"],
  channel: ["channel", "platform", "network", "publisher platform"],
  impressions: ["impressions", "impr.", "impr"],
  clicks: ["clicks", "link clicks"],
  cost: ["cost", "spend", "amount spent"],
  conversions: ["conversions", "conv.", "results", "purchases", "leads"],
  value: ["conv. value", "conversion value", "conversions value", "purchase conversion value", "revenue"],
  currency: ["currency", "currency code"],
  budget: ["budget", "daily budget", "campaign budget", "budget amount"],
  status: ["campaign status", "status", "campaign state", "delivery"],
};
const METRICS: readonly CampaignField[] = ["impressions", "clicks", "cost", "conversions", "value"];

export class CampaignImportError extends Error {}

export interface CampaignRecord {
  file: string;
  line: number;
  campaign: string;
  adGroup?: string;
  ad?: string;
  /** ISO date when the row has one. */
  date?: string;
  channel?: string;
  impressions: number | null;
  clicks: number | null;
  cost: number | null;
  conversions: number | null;
  value: number | null;
  currency: string | null;
  budget: number | null;
  status?: string;
}

export interface CampaignImport {
  file: string;
  headerLine: number;
  columns: Partial<Record<CampaignField, string>>;
  ignoredColumns: string[];
  records: CampaignRecord[];
  skipped: Array<{ file: string; line: number; reason: string }>;
  rowsRead: number;
}

export interface CampaignImportOptions {
  dateFormat?: "iso" | "mdy" | "dmy";
  currency?: string;
}

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function isIsoDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

/** ISO date of a cell, or a reason it cannot be read. Slash dates need an explicit format. */
export function readExportDate(raw: string, format: CampaignImportOptions["dateFormat"]): { date: string } | { error: string } {
  const text = raw.trim();
  const isoPrefix = /^(\d{4}-\d{2}-\d{2})(?:[T ].*)?$/u.exec(text);
  if (isoPrefix && isIsoDate(isoPrefix[1]!)) return { date: isoPrefix[1]! };
  const slash = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/u.exec(text);
  if (slash) {
    const [a, b, y] = [Number(slash[1]), Number(slash[2]), slash[3]!];
    if (!format || format === "iso") {
      if (a > 12 && b <= 12) return { date: `${y}-${String(b).padStart(2, "0")}-${String(a).padStart(2, "0")}` };
      if (b > 12 && a <= 12) return { date: `${y}-${String(a).padStart(2, "0")}-${String(b).padStart(2, "0")}` };
      return { error: `Date "${raw}" is ambiguous; pass date_format "mdy" or "dmy".` };
    }
    const [month, day] = format === "mdy" ? [a, b] : [b, a];
    const iso = `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return isIsoDate(iso) ? { date: iso } : { error: `Cannot read date "${raw}".` };
  }
  // "Oct 3, 2026" / "October 3, 2026" / "3 Oct 2026"
  const named = /^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/u.exec(text) ?? null;
  const namedDayFirst = /^(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$/u.exec(text) ?? null;
  const parts = named ? { m: named[1]!, d: named[2]!, y: named[3]! } : namedDayFirst ? { m: namedDayFirst[2]!, d: namedDayFirst[1]!, y: namedDayFirst[3]! } : null;
  if (parts) {
    const month = MONTHS[parts.m.slice(0, 3).toLowerCase()];
    const iso = month ? `${parts.y}-${String(month).padStart(2, "0")}-${parts.d.padStart(2, "0")}` : "";
    if (month && isIsoDate(iso)) return { date: iso };
  }
  return { error: `Cannot read date "${raw}".` };
}

/** A metric cell: number, null when empty or "--", or an error. */
export function readExportNumber(raw: string | undefined): { value: number | null } | { error: string } {
  const text = (raw ?? "").trim();
  if (text === "" || text === "--" || text === "-" || text === "—") return { value: null };
  const cleaned = text.replace(/[\s\u00a0]/gu, "").replace(/^[^\d.\-(]+/u, "").replace(/[^\d.,)%-]+$/u, "").replace(/%$/u, "");
  const negative = /^\(.*\)$/u.test(cleaned) || cleaned.startsWith("-");
  const bare = cleaned.replace(/[()]/gu, "").replace(/^-/u, "");
  // A decimal comma (European exports): "12,5" or "1.234,56"; "1,234" stays a thousands separator.
  const decimalComma = /^\d+,\d{1,2}$/u.test(bare) || /^\d{1,3}(\.\d{3})+,\d+$/u.test(bare);
  const digits = decimalComma ? bare.replace(/\./gu, "").replace(",", ".") : bare.replace(/,/gu, "");
  if (!/^\d+(\.\d+)?$/u.test(digits)) return { error: `"${raw}" is not a number` };
  const value = Number(digits);
  return { value: negative ? -value : value };
}

function headerLookup(): Map<string, CampaignField> {
  const map = new Map<string, CampaignField>();
  for (const [field, names] of Object.entries(ALIASES) as Array<[CampaignField, readonly string[]]>) {
    for (const name of names) if (!map.has(name)) map.set(name, field);
  }
  return map;
}
const LOOKUP = headerLookup();

/** Reads one export. Throws CampaignImportError when no header can be found. */
export function importCampaignExport(file: string, text: string, options: CampaignImportOptions = {}): CampaignImport {
  const rows = parseDelimited(text, detectDelimiter(text));
  let headerIndex = -1;
  let columnIndex: Partial<Record<CampaignField, number>> = {};
  let headerCurrency: string | null = null;
  for (let index = 0; index < Math.min(rows.length, 10); index += 1) {
    const candidate: Partial<Record<CampaignField, number>> = {};
    let currency: string | null = null;
    rows[index]!.cells.forEach((cell, cellIndex) => {
      const header = normalizeHeader(cell);
      const field = LOOKUP.get(header.name) ?? LOOKUP.get(header.name + (header.suffix ? ` (${header.suffix.toLowerCase()})` : ""));
      if (field && candidate[field] === undefined) {
        candidate[field] = cellIndex;
        if ((field === "cost" || field === "value" || field === "budget") && header.suffix && /^[A-Za-z]{3}$/u.test(header.suffix)) {
          currency = header.suffix.toUpperCase();
        }
      }
    });
    if (candidate.campaign !== undefined && METRICS.some((metric) => candidate[metric] !== undefined)) {
      headerIndex = index;
      columnIndex = candidate;
      headerCurrency = currency;
      break;
    }
  }
  if (headerIndex < 0) {
    const seen = rows.slice(0, 3).map((row) => row.cells.join(" | ")).join(" / ");
    throw new CampaignImportError(
      `${file}: no header with a campaign column and a metric column (impressions, clicks, cost, conversions or conversion value) in the first 10 lines. Found: ${seen || "(empty file)"}`,
    );
  }
  const header = rows[headerIndex]!;
  const columns: Partial<Record<CampaignField, string>> = {};
  for (const [field, index] of Object.entries(columnIndex) as Array<[CampaignField, number]>) columns[field] = header.cells[index]!.trim();
  const used = new Set(Object.values(columnIndex));
  const ignoredColumns = header.cells.map((cell, index) => (used.has(index) ? "" : cell.trim())).filter(Boolean);
  const fallbackCurrency = headerCurrency ?? (options.currency ? options.currency.toUpperCase() : null);
  const records: CampaignRecord[] = [];
  const skipped: CampaignImport["skipped"] = [];
  const dataRows = rows.slice(headerIndex + 1);
  const cell = (row: string[], field: CampaignField) => {
    const index = columnIndex[field];
    return index === undefined ? undefined : row[index];
  };
  for (const { line, cells } of dataRows) {
    const campaign = (cell(cells, "campaign") ?? "").trim();
    const skip = (reason: string) => skipped.push({ file, line, reason });
    if (/^total\b/iu.test(campaign) || cells.some((value, index) => index < 2 && /^total\b/iu.test(value.trim()))) {
      skip("summary row (Total)");
      continue;
    }
    if (!campaign) {
      skip("no campaign name (summary or blank row)");
      continue;
    }
    const metrics: Partial<Record<"impressions" | "clicks" | "cost" | "conversions" | "value" | "budget", number | null>> = {};
    let error: string | undefined;
    for (const field of ["impressions", "clicks", "cost", "conversions", "value", "budget"] as const) {
      const read = readExportNumber(cell(cells, field));
      if ("error" in read) {
        error = `${columns[field]}: ${read.error}`;
        break;
      }
      if (read.value !== null && read.value < 0) {
        error = `${columns[field]}: negative value ${read.value}`;
        break;
      }
      metrics[field] = read.value;
    }
    if (error) {
      skip(error);
      continue;
    }
    let date: string | undefined;
    const rawDate = cell(cells, "date");
    if (rawDate !== undefined && rawDate.trim() !== "") {
      const parsed = readExportDate(rawDate, options.dateFormat);
      if ("error" in parsed) {
        skip(parsed.error);
        continue;
      }
      date = parsed.date;
    }
    const rowCurrency = (cell(cells, "currency") ?? "").trim().toUpperCase();
    const optional = (field: CampaignField) => {
      const value = (cell(cells, field) ?? "").trim();
      return value ? value : undefined;
    };
    const adGroup = optional("ad_group");
    const ad = optional("ad");
    const channel = optional("channel");
    const status = optional("status");
    records.push({
      file,
      line,
      campaign,
      ...(adGroup ? { adGroup } : {}),
      ...(ad ? { ad } : {}),
      ...(date ? { date } : {}),
      ...(channel ? { channel } : {}),
      impressions: metrics.impressions ?? null,
      clicks: metrics.clicks ?? null,
      cost: metrics.cost ?? null,
      conversions: metrics.conversions ?? null,
      value: metrics.value ?? null,
      currency: /^[A-Z]{3}$/u.test(rowCurrency) ? rowCurrency : fallbackCurrency,
      budget: metrics.budget ?? null,
      ...(status ? { status } : {}),
    });
  }
  return { file, headerLine: header.line, columns, ignoredColumns, records, skipped, rowsRead: dataRows.length };
}
