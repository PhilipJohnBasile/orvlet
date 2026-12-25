// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The local card-refusal log's pure core (row 1954, specs/intelligent-answers.md "Local
// refusal log"): bounded, deduplicated per answer source, paths and type names only.
// Persistence and React live in store/cardRefusalLogStore.ts.

export const CARD_REFUSAL_LOG_MAX_ENTRIES = 200;

export interface CardRefusalEntry {
  /** Epoch milliseconds when the refusal was recorded. */
  at: number;
  /** The session's model at refusal time, or "unknown" when unattributable. */
  model: string;
  /** The session's provider at refusal time, or "unknown". */
  profile: string;
  /** The card type the refused record claimed ("unknown" when it named none). */
  cardType: string;
  /** First field path the parser refused at ("" at the record root). */
  firstFieldPath: string;
}

export interface CardRefusalLog {
  entries: CardRefusalEntry[];
  /** Fingerprints of answer sources already recorded, so re-renders never recount. */
  seenSourceKeys: string[];
}

export const EMPTY_CARD_REFUSAL_LOG: CardRefusalLog = { entries: [], seenSourceKeys: [] };

const MAX_SEEN_KEYS = 512;
const MAX_FIELD_CHARS = 120;

function boundedText(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.length > MAX_FIELD_CHARS ? `${trimmed.slice(0, MAX_FIELD_CHARS - 1)}…` : trimmed;
}

/** Normalize untrusted stored data field by field; one bad entry never loses the rest. */
export function normalizeCardRefusalLog(raw: unknown): CardRefusalLog {
  if (typeof raw !== "object" || raw === null) return EMPTY_CARD_REFUSAL_LOG;
  const record = raw as Record<string, unknown>;
  const entries: CardRefusalEntry[] = [];
  if (Array.isArray(record.entries)) {
    for (const candidate of record.entries) {
      if (typeof candidate !== "object" || candidate === null) continue;
      const entry = candidate as Record<string, unknown>;
      if (typeof entry.at !== "number" || !Number.isFinite(entry.at)) continue;
      entries.push({
        at: entry.at,
        model: boundedText(entry.model, "unknown"),
        profile: boundedText(entry.profile, "unknown"),
        cardType: boundedText(entry.cardType, "unknown"),
        firstFieldPath: typeof entry.firstFieldPath === "string" ? entry.firstFieldPath.slice(0, MAX_FIELD_CHARS) : "",
      });
    }
  }
  const seenSourceKeys = Array.isArray(record.seenSourceKeys)
    ? record.seenSourceKeys.filter((key): key is string => typeof key === "string").slice(-MAX_SEEN_KEYS)
    : [];
  return { entries: entries.slice(-CARD_REFUSAL_LOG_MAX_ENTRIES), seenSourceKeys };
}

/** A stable short fingerprint of one answer source (dedupe key; not cryptographic). */
export function cardSourceFingerprint(scopeKey: string, source: string): string {
  let hash = 5381;
  const text = `${scopeKey}\n${source}`;
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(index)) | 0;
  }
  return `${scopeKey.length}:${text.length}:${(hash >>> 0).toString(36)}`;
}

/**
 * Append one source's rejections. Returns the same log object when the source was already
 * recorded (so callers can skip persisting), else a new log capped at the entry bounds.
 */
export function appendCardRefusals(
  log: CardRefusalLog,
  params: {
    fingerprint: string;
    at: number;
    model?: string;
    profile?: string;
    rejections: readonly { cardType: string | null; firstFieldPath: string }[];
  },
): CardRefusalLog {
  if (params.rejections.length === 0 || log.seenSourceKeys.includes(params.fingerprint)) return log;
  const model = boundedText(params.model, "unknown");
  const profile = boundedText(params.profile, "unknown");
  const added = params.rejections.map((rejection) => ({
    at: params.at,
    model,
    profile,
    cardType: boundedText(rejection.cardType, "unknown"),
    firstFieldPath: rejection.firstFieldPath.slice(0, MAX_FIELD_CHARS),
  }));
  return {
    entries: [...log.entries, ...added].slice(-CARD_REFUSAL_LOG_MAX_ENTRIES),
    seenSourceKeys: [...log.seenSourceKeys, params.fingerprint].slice(-MAX_SEEN_KEYS),
  };
}

/** Refusal counts per model, most first, ties broken by name. */
export function cardRefusalCountsByModel(log: CardRefusalLog): { model: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const entry of log.entries) counts.set(entry.model, (counts.get(entry.model) ?? 0) + 1);
  return [...counts.entries()]
    .map(([model, count]) => ({ model, count }))
    .sort((a, b) => b.count - a.count || a.model.localeCompare(b.model));
}
