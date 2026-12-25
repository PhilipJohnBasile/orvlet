// Diagnostic recording entries and their redaction (specs/local-diagnostic-recording.md). Pure: the
// recorder redacts every log entry before it is stored, and the export redacts the stored entries
// again; both count what they replaced, per category.
import { z } from "zod";
import {
  EMAIL_REDACTION_MARKER,
  SECRET_REDACTION_MARKER,
  USER_PATH_REDACTION_MARKER,
  isDiagnosticBodyFieldName,
  isSecretField,
  redactSecretTextWithCount,
} from "@orvlet/shared/secret-text-redaction";

export const DIAGNOSTIC_ENTRY_VERSION = 1;
export const MAX_MESSAGE_CHARS = 1_000;
export const MAX_CONTEXT_STRING_CHARS = 500;
export const MAX_CONTEXT_KEYS = 30;
export const MAX_CONTEXT_DEPTH = 3;
export const MAX_ENTRY_BYTES = 4 * 1024;
export const QUERY_REDACTION_MARKER = "[QUERY]";
export const IP_REDACTION_MARKER = "[IP]";
const TRUNCATION_MARK = "…";
const ALREADY_REDACTED = /^\[Redacted(?::[A-Za-z]+)?\]$|^\[REDACTED\]$/u;

export const REDACTION_CATEGORIES = [
  "secret",
  "homePath",
  "email",
  "url",
  "ipAddress",
  "contentField",
  "truncated",
] as const;
export type RedactionCategory = (typeof REDACTION_CATEGORIES)[number];
export type RedactionCounts = Record<RedactionCategory, number>;

export function emptyRedactionCounts(): RedactionCounts {
  return { secret: 0, homePath: 0, email: 0, url: 0, ipAddress: 0, contentField: 0, truncated: 0 };
}

export function addRedactionCounts(target: RedactionCounts, source: Partial<RedactionCounts> | undefined): void {
  if (!source) return;
  for (const category of REDACTION_CATEGORIES) target[category] += source[category] ?? 0;
}

export function totalRedactions(counts: Partial<RedactionCounts>): number {
  return REDACTION_CATEGORIES.reduce((sum, category) => sum + (counts[category] ?? 0), 0);
}

/** Only the categories that replaced something, so stored entries stay small. */
function compactCounts(counts: RedactionCounts): Partial<RedactionCounts> | undefined {
  const entries = REDACTION_CATEGORIES.filter((category) => counts[category] > 0).map(
    (category) => [category, counts[category]] as const,
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

const redactionCountsSchema = z
  .object(Object.fromEntries(REDACTION_CATEGORIES.map((category) => [category, z.number().int().nonnegative().optional()])))
  .strict();

export const diagnosticEntrySchema = z
  .object({
    v: z.literal(DIAGNOSTIC_ENTRY_VERSION),
    at: z.string().min(1).max(64),
    pid: z.number().int().nonnegative(),
    level: z.enum(["debug", "info", "warn", "error"]),
    module: z.string().max(200).optional(),
    event: z.string().max(200).optional(),
    message: z.string().max(MAX_MESSAGE_CHARS + 1),
    status: z.string().max(40).optional(),
    durationMs: z.number().nonnegative().optional(),
    sessionId: z.string().max(200).optional(),
    turnId: z.string().max(200).optional(),
    toolCallId: z.string().max(200).optional(),
    context: z.record(z.string(), z.unknown()).optional(),
    error: z
      .object({ name: z.string().max(200).optional(), code: z.string().max(200).optional(), message: z.string().max(MAX_MESSAGE_CHARS + 1).optional() })
      .strict()
      .optional(),
    redactions: redactionCountsSchema.optional(),
  })
  .strict();
export type DiagnosticEntry = z.infer<typeof diagnosticEntrySchema>;

// A URL with a query string or fragment (either may carry a token); the base is kept.
const URL_WITH_QUERY = /\b([a-z][a-z0-9+.-]*:\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/giu;
const IPV4 = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/gu;
// Full or compressed IPv6 (at least one "::" or eight groups), so clock times like 12:34:56 never match.
const IPV6 = /(?<![\w:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{0,4}::(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{0,4})(?![\w:])/giu;

function countOccurrences(text: string, marker: string): number {
  let count = 0;
  for (let index = text.indexOf(marker); index >= 0; index = text.indexOf(marker, index + marker.length)) count += 1;
  return count;
}

function isLoopbackOrUnspecified(address: string): boolean {
  const lower = address.toLowerCase();
  return lower.startsWith("127.") || lower === "0.0.0.0" || lower === "::1" || lower === "::";
}

/** Where the redaction runs: the home folders of this process (HOME and the account's home). */
export interface DiagnosticRedactionOptions {
  homeDirectories?: readonly (string | undefined)[];
}

/** One redaction pass: its counts and the pattern for this process's home folders, if any. */
interface RedactionPass {
  counts: RedactionCounts;
  home: RegExp | null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** A path inside one of the home folders, wherever it is (not only /Users/<name> or /home/<name>). */
function homeDirectoryPattern(directories: readonly (string | undefined)[] | undefined): RegExp | null {
  const usable = [...new Set((directories ?? []).map((directory) => directory?.replace(/\/+$/u, "")).filter((directory): directory is string => Boolean(directory && directory.length > 1)))]
    .sort((left, right) => right.length - left.length);
  if (usable.length === 0) return null;
  return new RegExp(`(?:${usable.map(escapeRegExp).join("|")})(?=$|[/\\s"'<>])[^\\s"'<>]*`, "gu");
}

function redactionPass(options: DiagnosticRedactionOptions | undefined): RedactionPass {
  return { counts: emptyRedactionCounts(), home: homeDirectoryPattern(options?.homeDirectories) };
}

/** Redacts one string and adds what it replaced to `counts`. */
export function redactDiagnosticText(text: string, counts: RedactionCounts, options?: DiagnosticRedactionOptions): string {
  return redactTextInPass(text, { counts, home: homeDirectoryPattern(options?.homeDirectories) });
}

function redactTextInPass(text: string, pass: RedactionPass): string {
  const { counts } = pass;
  let result = text.replace(URL_WITH_QUERY, (_match, base: string) => {
    counts.url += 1;
    return `${base}?${QUERY_REDACTION_MARKER}`;
  });
  if (pass.home) {
    result = result.replace(pass.home, () => {
      counts.homePath += 1;
      return USER_PATH_REDACTION_MARKER;
    });
  }
  const before = {
    secret: countOccurrences(result, SECRET_REDACTION_MARKER),
    homePath: countOccurrences(result, USER_PATH_REDACTION_MARKER),
    email: countOccurrences(result, EMAIL_REDACTION_MARKER),
  };
  result = redactSecretTextWithCount(result, { emails: true }).text;
  counts.secret += Math.max(0, countOccurrences(result, SECRET_REDACTION_MARKER) - before.secret);
  counts.homePath += Math.max(0, countOccurrences(result, USER_PATH_REDACTION_MARKER) - before.homePath);
  counts.email += Math.max(0, countOccurrences(result, EMAIL_REDACTION_MARKER) - before.email);
  const replaceAddress = (address: string) => {
    if (isLoopbackOrUnspecified(address)) return address;
    counts.ipAddress += 1;
    return IP_REDACTION_MARKER;
  };
  return result.replace(IPV4, replaceAddress).replace(IPV6, (address) => (address.length < 3 ? address : replaceAddress(address)));
}

function boundString(text: string, limit: number, counts: RedactionCounts): string {
  if (text.length <= limit) return text;
  counts.truncated += 1;
  let prefix = text.slice(0, limit);
  if (/[\uD800-\uDBFF]$/u.test(prefix) && /^[\uDC00-\uDFFF]/u.test(text.slice(limit))) prefix = prefix.slice(0, -1);
  return `${prefix}${TRUNCATION_MARK}`;
}

function sanitizeValue(value: unknown, depth: number, pass: RedactionPass): unknown {
  if (typeof value === "string") return boundString(redactTextInPass(value, pass), MAX_CONTEXT_STRING_CHARS, pass.counts);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean" || value === null) return value;
  if (typeof value !== "object") return undefined;
  if (depth >= MAX_CONTEXT_DEPTH) {
    pass.counts.truncated += 1;
    return TRUNCATION_MARK;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_CONTEXT_KEYS) pass.counts.truncated += 1;
    return value.slice(0, MAX_CONTEXT_KEYS).map((item) => sanitizeValue(item, depth + 1, pass));
  }
  return sanitizeRecord(value as Record<string, unknown>, depth, pass);
}

function sanitizeRecord(record: Record<string, unknown>, depth: number, pass: RedactionPass): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const keys = Object.keys(record);
  if (keys.length > MAX_CONTEXT_KEYS) pass.counts.truncated += 1;
  for (const key of keys.slice(0, MAX_CONTEXT_KEYS)) {
    const value = record[key];
    if (isSecretField(key, value)) {
      // A value already replaced (by the log redactor or an earlier pass) keeps its marker uncounted.
      if (!(typeof value === "string" && (ALREADY_REDACTED.test(value) || value === SECRET_REDACTION_MARKER))) pass.counts.secret += 1;
      result[key] = SECRET_REDACTION_MARKER;
      continue;
    }
    if (isDiagnosticBodyFieldName(key)) {
      pass.counts.contentField += 1;
      continue;
    }
    const sanitized = sanitizeValue(value, depth + 1, pass);
    if (sanitized !== undefined) result[key] = sanitized;
  }
  return result;
}

function optionalString(value: unknown, pass: RedactionPass, limit = 200): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  const redacted = redactTextInPass(value, pass);
  return redacted.length <= limit ? redacted : boundString(redacted, limit - 1, pass.counts);
}

const METADATA_FIELDS = ["module", "event", "status", "sessionId", "turnId", "toolCallId"] as const;

function metadataOf(value: Record<string, unknown>, pass: RedactionPass) {
  const metadata: Partial<Pick<DiagnosticEntry, (typeof METADATA_FIELDS)[number]>> = {};
  for (const field of METADATA_FIELDS) {
    const text = optionalString(value[field], pass, field === "status" ? 40 : 200);
    if (text !== undefined) metadata[field] = text;
  }
  return metadata;
}

function levelOf(value: unknown): DiagnosticEntry["level"] {
  return value === "debug" || value === "warn" || value === "error" ? value : "info";
}

function errorOf(value: unknown, pass: RedactionPass): DiagnosticEntry["error"] {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const name = optionalString(record.name, pass);
  const code = optionalString(record.code, pass);
  const message = optionalString(record.message, pass, MAX_MESSAGE_CHARS + 1);
  const error = {
    ...(name ? { name } : {}),
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
  };
  return Object.keys(error).length > 0 ? error : undefined;
}

/** Bounds the complete serialized entry, including record-time redaction counts and JSON escaping. */
function boundEntry(entry: DiagnosticEntry, counts: RedactionCounts, recordCounts = false): DiagnosticEntry {
  const bounded = { ...entry };
  const result = (): DiagnosticEntry => {
    const redactions = recordCounts ? compactCounts(counts) : bounded.redactions;
    return redactions ? { ...bounded, redactions } : bounded;
  };
  const fits = () => Buffer.byteLength(JSON.stringify(result()), "utf8") <= MAX_ENTRY_BYTES;
  if (fits()) return result();
  counts.truncated += 1;
  for (const field of ["context", "error", ...METADATA_FIELDS] as const) {
    delete bounded[field];
    if (fits()) return result();
  }
  const characters = Array.from(bounded.message);
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    bounded.message = `${characters.slice(0, middle).join("")}${TRUNCATION_MARK}`;
    if (fits()) low = middle;
    else high = middle - 1;
  }
  bounded.message = `${characters.slice(0, low).join("")}${TRUNCATION_MARK}`;
  return result();
}

/**
 * A diagnostic entry from one serialized log entry (the log file's JSON shape), redacted and bounded,
 * carrying its own record-time redaction counts.
 */
export function diagnosticEntryFromLog(
  log: Record<string, unknown>,
  pid: number,
  now: () => Date,
  options?: DiagnosticRedactionOptions,
): DiagnosticEntry {
  const pass = redactionPass(options);
  const { counts } = pass;
  const message = boundString(redactTextInPass(String(log.message ?? ""), pass), MAX_MESSAGE_CHARS, counts);
  const context = log.context && typeof log.context === "object" && !Array.isArray(log.context)
    ? sanitizeRecord(log.context as Record<string, unknown>, 0, pass)
    : undefined;
  const durationMs = typeof log.durationMs === "number" && Number.isFinite(log.durationMs) && log.durationMs >= 0 ? log.durationMs : undefined;
  const error = errorOf(log.error, pass);
  const entry: DiagnosticEntry = {
    v: DIAGNOSTIC_ENTRY_VERSION,
    at: optionalString(log.timestamp, pass, 64) ?? now().toISOString(),
    pid,
    level: levelOf(log.level),
    ...metadataOf(log, pass),
    message,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(context && Object.keys(context).length > 0 ? { context } : {}),
    ...(error ? { error } : {}),
  };
  return boundEntry(entry, counts, true);
}

/**
 * The export-time pass over a stored entry: the same redaction again (values replaced at record time
 * are markers and are not counted twice). Returns the entry and the counts this pass added.
 */
export function redactStoredDiagnosticEntry(
  entry: DiagnosticEntry,
  options?: DiagnosticRedactionOptions,
): { entry: DiagnosticEntry; counts: RedactionCounts } {
  const pass = redactionPass(options);
  const { counts } = pass;
  const message = optionalString(entry.message, pass, MAX_MESSAGE_CHARS + 1) ?? "";
  const context = entry.context ? sanitizeRecord(entry.context, 0, pass) : undefined;
  const error = errorOf(entry.error, pass);
  const redacted: DiagnosticEntry = {
    v: entry.v, at: optionalString(entry.at, pass, 64) ?? entry.at, pid: entry.pid, level: entry.level,
    ...metadataOf(entry, pass), message,
    ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
    ...(entry.redactions ? { redactions: entry.redactions } : {}),
    ...(context && Object.keys(context).length > 0 ? { context } : {}), ...(error ? { error } : {}),
  };
  return {
    entry: boundEntry(redacted, counts),
    counts,
  };
}
