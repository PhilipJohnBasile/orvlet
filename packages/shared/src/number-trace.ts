/**
 * Number trace (specs/number-trace.md, row 2762): every number in a data-grounded answer must appear in
 * a source record of the same turn (a tool result or the user's own message). A number that cannot be
 * traced makes the answer "cannot certify": it is never presented as fact. Pure and deterministic: no
 * model, no network, no I/O.
 *
 * The owner's number-guard rule (earlier project: "gold replies may only use numbers present in their
 * facts block") generalized to all grounded answers.
 */

export interface NumberTraceSource {
  /** Stable id within one trace, for example "s1". */
  id: string;
  kind: "tool" | "user";
  /** Short human label: the tool and its subject, or "Your message". */
  label: string;
  text: string;
  /** True when the record was cut short, so an absent number may simply have been cut. */
  truncated?: boolean;
}

export interface NumberClaim {
  id: string;
  /** The number as written, with its sign, separators, percent or unit suffix. */
  raw: string;
  value: number;
  /** Character range in the checked text. */
  start: number;
  end: number;
  /** A date or time written as one unit; matched by its text, not by its parts. */
  literal?: string;
}

export interface NumberTraceMatch {
  sourceId: string;
  label: string;
  /** A short quote of the record around the matching number. */
  snippet: string;
}

export interface TracedNumber {
  claim: NumberClaim;
  traced: boolean;
  matches: NumberTraceMatch[];
}

export type NumberTraceStatus = "verified" | "cannot_certify" | "not_applicable";

export interface NumberTraceResult {
  version: 1;
  status: NumberTraceStatus;
  numbers: TracedNumber[];
  counts: { traced: number; untraced: number };
  /** True when at least one source was truncated, so untraced numbers may be cut-off data. */
  sourcesTruncated: boolean;
  /** Why the status is not_applicable, when it is. */
  reason?: "no_numbers" | "no_sources";
}

export const NUMBER_TRACE_MAX_CLAIMS = 200;
export const NUMBER_TRACE_MAX_SNIPPET = 140;
export const NUMBER_TRACE_MAX_MATCHES = 3;

const SUFFIX = "(?:%|k|K|m|M|b|B|x|X)?";
// Dates and times are matched as one unit; the parts of "2026-10-31" are not three numbers.
const DATE = /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?|\d{1,2}:\d{2}(?::\d{2})?/gu;
// A number with optional sign, thousands separators (comma, thin space or underscore) or decimals.
const NUMBER = new RegExp(String.raw`(?<![\p{L}\p{N}_.])(?<!\p{L}-)[-+−]?(?:\d{1,3}(?:[,_  ]\d{3})+|\d+)(?:\.\d+)?${SUFFIX}(?![\p{L}\p{N}_])`, "gu");

function mask(text: string, pattern: RegExp, fill = " "): string {
  return text.replace(pattern, (match) => fill.repeat(match.length));
}

/** The text with everything that is not a claim of the answer blanked out, keeping all offsets. */
function claimableText(text: string): string {
  let out = text;
  out = mask(out, /```[\s\S]*?(?:```|$)/gu); // fenced code
  out = mask(out, /`[^`\n]*`/gu); // inline code
  out = mask(out, /\]\([^)\s]*\)/gu); // markdown link targets
  out = mask(out, /https?:\/\/[^\s)>\]]+/gu); // bare addresses
  out = mask(out, /^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+/gmu); // list markers
  out = mask(out, /^#{1,6}[ \t]+\d{1,3}[.)][ \t]+/gmu); // numbered headings
  return out;
}

function parseNumber(raw: string): number | null {
  const suffix = /([%kKmMbBxX])$/u.exec(raw)?.[1];
  const body = (suffix ? raw.slice(0, -1) : raw).replace(/[,_  ]/gu, "").replace("−", "-").replace(/^\+/u, "");
  const value = Number(body);
  return Number.isFinite(value) ? value : null;
}

/** The numbers an answer asserts, in order. Code, links, list markers and identifiers are not claims. */
export function extractNumberClaims(text: string): NumberClaim[] {
  const visible = claimableText(text);
  const claims: NumberClaim[] = [];
  const taken: Array<[number, number]> = [];
  for (const match of visible.matchAll(DATE)) {
    const start = match.index ?? 0;
    taken.push([start, start + match[0].length]);
    claims.push({ id: "", raw: match[0], value: Number.NaN, start, end: start + match[0].length, literal: match[0] });
  }
  for (const match of visible.matchAll(NUMBER)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (taken.some(([a, b]) => start < b && end > a)) continue;
    const value = parseNumber(match[0]);
    if (value === null) continue;
    claims.push({ id: "", raw: match[0], value, start, end });
  }
  claims.sort((a, b) => a.start - b.start);
  return claims.slice(0, NUMBER_TRACE_MAX_CLAIMS).map((claim, index) => ({ ...claim, id: `n${index + 1}` }));
}

function snippetAround(text: string, start: number, end: number): string {
  const half = Math.floor((NUMBER_TRACE_MAX_SNIPPET - (end - start)) / 2);
  const from = Math.max(0, start - Math.max(10, half));
  const to = Math.min(text.length, end + Math.max(10, half));
  const body = text.slice(from, to).replace(/\s+/gu, " ").trim();
  return `${from > 0 ? "…" : ""}${body}${to < text.length ? "…" : ""}`;
}

function sourceMatches(source: NumberTraceSource, claim: NumberClaim): NumberTraceMatch | null {
  if (claim.literal) {
    const at = source.text.indexOf(claim.literal);
    return at < 0 ? null : { sourceId: source.id, label: source.label, snippet: snippetAround(source.text, at, at + claim.literal.length) };
  }
  for (const match of source.text.matchAll(NUMBER)) {
    const value = parseNumber(match[0]);
    if (value === null) continue;
    // A claim written with a percent sign matches the same number with or without it; any other suffix
    // (k, m, b, x) must match as written, so "1.2k" does not trace to 1,234.
    const sameSuffix = suffixOf(match[0]) === suffixOf(claim.raw) || suffixOf(claim.raw) === "%" || suffixOf(match[0]) === "%";
    if (value === claim.value && sameSuffix) {
      const at = match.index ?? 0;
      return { sourceId: source.id, label: source.label, snippet: snippetAround(source.text, at, at + match[0].length) };
    }
  }
  return null;
}

function suffixOf(raw: string): string {
  return /([%kKmMbBxX])$/u.exec(raw)?.[1]?.toLowerCase() ?? "";
}

/**
 * Traces the numbers of an answer to the turn's source records. Not applicable when the answer has no
 * numbers or the turn has no tool result to ground it; otherwise verified only when every number is found.
 */
export function traceNumbers(answerText: string, sources: readonly NumberTraceSource[]): NumberTraceResult {
  const claims = extractNumberClaims(answerText);
  const toolSources = sources.filter((source) => source.kind === "tool");
  const sourcesTruncated = sources.some((source) => source.truncated === true);
  if (claims.length === 0) {
    return { version: 1, status: "not_applicable", numbers: [], counts: { traced: 0, untraced: 0 }, sourcesTruncated, reason: "no_numbers" };
  }
  if (toolSources.length === 0) {
    return { version: 1, status: "not_applicable", numbers: [], counts: { traced: 0, untraced: 0 }, sourcesTruncated, reason: "no_sources" };
  }
  const numbers: TracedNumber[] = claims.map((claim) => {
    const matches: NumberTraceMatch[] = [];
    for (const source of sources) {
      const hit = sourceMatches(source, claim);
      if (hit) matches.push(hit);
      if (matches.length >= NUMBER_TRACE_MAX_MATCHES) break;
    }
    return { claim, traced: matches.length > 0, matches };
  });
  const traced = numbers.filter((entry) => entry.traced).length;
  const untraced = numbers.length - traced;
  return {
    version: 1,
    status: untraced === 0 ? "verified" : "cannot_certify",
    numbers,
    counts: { traced, untraced },
    sourcesTruncated,
  };
}
