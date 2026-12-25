/**
 * Entity resolution ladder and fail-closed certification (rows 2727 and 2728). Ported from an
 * earlier project by the same author (MIT, sole-authored; kept under Apache-2.0 here): a name is matched to a record by exact full name, then exact core name (form
 * words stripped), then a token match that is trusted only when it is safe, then by identifier.
 * An item that cannot be positively identified is "cannot certify", never "passing". Pure and deterministic.
 *
 * The data (which records, which words are forms or modifiers) belongs to the caller; this module ships no
 * regulatory or product data.
 */

export interface ResolvableRecord {
  id: string;
  name: string;
  /** Other full names that identify the same record. */
  aliases?: readonly string[];
  /** Identifiers such as a part number; matched exactly after trimming. */
  identifiers?: readonly string[];
}

export interface ResolverOptions {
  /** Words that carry no identity (form, article): "edition", "version", "set", "the". */
  formWords?: ReadonlySet<string>;
  /** Words that change identity: a query adding one the record lacks is a different thing ("mini", "pro", "beta"). */
  modifierWords?: ReadonlySet<string>;
}

export type ResolutionVia = "exact" | "core" | "token" | "identifier";

export type Resolution =
  | { status: "identified"; record: ResolvableRecord; via: ResolutionVia }
  | { status: "cannot_certify"; reason: "unknown" | "ambiguous" | "empty"; candidates?: readonly string[] };

export function nameTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .split(" ")
      .filter(Boolean),
  );
}

function sortedKey(tokens: Iterable<string>): string {
  return [...tokens].sort().join(" ");
}

function coreOf(tokens: Set<string>, formWords: ReadonlySet<string>): Set<string> {
  const core = new Set([...tokens].filter((token) => !formWords.has(token)));
  return core.size > 0 ? core : tokens;
}

function isSubset(small: Set<string>, large: Set<string>): boolean {
  for (const token of small) if (!large.has(token)) return false;
  return true;
}

/**
 * Resolves `query` against `records`. Order: exact full name (or alias), exact core name, a guarded token
 * match, then `identifier`. Two different records matching at the same step make the answer "ambiguous",
 * which is cannot-certify as well.
 */
export function resolveEntity(
  query: string,
  records: readonly ResolvableRecord[],
  options: ResolverOptions = {},
  identifier?: string,
): Resolution {
  const formWords = options.formWords ?? new Set<string>();
  const modifierWords = options.modifierWords ?? new Set<string>();
  const queryTokens = nameTokens(query);
  if (queryTokens.size === 0 && !identifier?.trim()) return { status: "cannot_certify", reason: "empty" };

  const names = records.map((record) => {
    const all = [record.name, ...(record.aliases ?? [])].map((name) => nameTokens(name));
    return { record, all };
  });
  const pick = (matches: ResolvableRecord[], via: ResolutionVia): Resolution | null => {
    const unique = [...new Map(matches.map((record) => [record.id, record])).values()];
    if (unique.length === 1) return { status: "identified", record: unique[0]!, via };
    if (unique.length > 1) return { status: "cannot_certify", reason: "ambiguous", candidates: unique.map((record) => record.id) };
    return null;
  };

  if (queryTokens.size > 0) {
    // 1) exact full name
    const exactKey = sortedKey(queryTokens);
    const exact = pick(names.filter((entry) => entry.all.some((tokens) => sortedKey(tokens) === exactKey)).map((entry) => entry.record), "exact");
    if (exact) return exact;
    // 2) exact core name (form words stripped on both sides)
    const queryCore = coreOf(queryTokens, formWords);
    const coreKey = sortedKey(queryCore);
    const core = pick(names.filter((entry) => entry.all.some((tokens) => sortedKey(coreOf(tokens, formWords)) === coreKey)).map((entry) => entry.record), "core");
    if (core) return core;
    // 3) token match, trusted only when safe: the record is not more specific than the query (its core tokens
    //    are all in the query) and the query adds no identity-changing word the record lacks.
    const safe: Array<{ record: ResolvableRecord; size: number }> = [];
    for (const entry of names) {
      for (const tokens of entry.all) {
        const recordCore = coreOf(tokens, formWords);
        if (!isSubset(recordCore, queryCore)) continue;
        const added = [...queryCore].filter((token) => !recordCore.has(token));
        if (added.some((token) => modifierWords.has(token))) continue;
        safe.push({ record: entry.record, size: recordCore.size });
      }
    }
    if (safe.length > 0) {
      const best = Math.max(...safe.map((candidate) => candidate.size));
      const token = pick(safe.filter((candidate) => candidate.size === best).map((candidate) => candidate.record), "token");
      if (token) return token;
    }
  }
  // 4) identifier
  const wanted = identifier?.trim();
  if (wanted) {
    const byId = pick(records.filter((record) => record.identifiers?.some((id) => id.trim() === wanted)), "identifier");
    if (byId) return byId;
  }
  return { status: "cannot_certify", reason: "unknown" };
}

export interface CertifiedItem<T> {
  item: T;
  resolution: Resolution;
}

export interface CertificationResult<T> {
  /** certified only when every item was identified; one unidentified item makes the whole check cannot_certify. */
  status: "certified" | "cannot_certify";
  items: CertifiedItem<T>[];
  /** The items that could not be identified, by the name given. */
  cannotCertify: string[];
}

/** Resolves every item of a check; an item that is not positively identified is never counted as passing. */
export function certifyItems<T extends { name: string; identifier?: string }>(
  items: readonly T[],
  records: readonly ResolvableRecord[],
  options: ResolverOptions = {},
): CertificationResult<T> {
  const resolved = items.map((item) => ({ item, resolution: resolveEntity(item.name, records, options, item.identifier) }));
  const cannotCertify = resolved.filter((entry) => entry.resolution.status !== "identified").map((entry) => entry.item.name);
  return { status: cannotCertify.length === 0 && resolved.length > 0 ? "certified" : "cannot_certify", items: resolved, cannotCertify };
}
