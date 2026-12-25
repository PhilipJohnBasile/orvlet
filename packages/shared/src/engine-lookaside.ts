// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Lookaside draft cache: the pure half (specs/orvlet-engine-hybrid-moe-lookaside.md §2).
 *
 * A per-workspace store of approved text and token n-grams. This module owns provenance rules,
 * n-gram derivation, suffix matching, confidence and the typed candidate-source contract. It reads
 * no disk and imports no model or SQLite code; the node store is the persistence adapter.
 */
import { sha256HexPure } from "./quality-canons.js";

/** Default byte cap for the SQLite file (spec §2). */
export const LOOKASIDE_DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
/** Default row cap for stored n-grams (spec §2). */
export const LOOKASIDE_DEFAULT_MAX_NGRAMS = 50_000;
/** Snippets are capped separately so one huge pasted file cannot crowd out every n-gram. */
export const LOOKASIDE_DEFAULT_MAX_SNIPPETS = 5_000;
/** A stored continuation never exceeds this many tokens (spec §2: 1–16). */
export const LOOKASIDE_MAX_CONTINUATION_TOKENS = 16;
/** The shortest suffix the selector will match. One-token matches are too noisy to verify. */
export const LOOKASIDE_MIN_MATCH_TOKENS = 2;
/** The longest suffix the selector will match (same ceiling as the prompt-lookup index). */
export const LOOKASIDE_MAX_MATCH_TOKENS = 8;
/** One record() call indexes at most this many recent tokens. */
export const LOOKASIDE_MAX_INGEST_TOKENS = 4_096;
/** One snippet may hold at most this many characters. */
export const LOOKASIDE_MAX_SNIPPET_CHARS = 64 * 1024;
/** Recency half-life used by the confidence score. */
export const LOOKASIDE_RECENCY_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
/** The only provenance values that may reach the store. */
export const LOOKASIDE_WRITE_PROVENANCES = ["user", "assistant", "approved-workspace-file"] as const;
export type LookasideWriteProvenance = (typeof LOOKASIDE_WRITE_PROVENANCES)[number];

const WRITE_PROVENANCE_SET: ReadonlySet<string> = new Set(LOOKASIDE_WRITE_PROVENANCES);

/** Narrow a caller-supplied value before any SQLite write. Unknown means refuse, never coerce. */
export function isLookasideWriteProvenance(value: unknown): value is LookasideWriteProvenance {
  return typeof value === "string" && WRITE_PROVENANCE_SET.has(value);
}

/** Source order for one speculative round (spec §3). The engine's floor is not part of this list. */
export const LOOKASIDE_CANDIDATE_SOURCE_ORDER = ["promptLookup", "lookaside", "mtp"] as const;
export type LookasideCandidateSourceName = (typeof LOOKASIDE_CANDIDATE_SOURCE_ORDER)[number];

export interface LookasideNGramRow {
  tokens: readonly number[];
  nextTokens: readonly number[];
  uses: number;
  lastUsed: number;
  language?: string;
}

export interface LookasideProposal {
  /** The proposed continuation, 1–16 tokens. */
  tokens: number[];
  /** The stored prefix that matched, for advancing its usage after acceptance. */
  matchedTokens: number[];
  /** Deterministic score in [0, 1] from uses and recency. */
  confidence: number;
  /** How many query tokens matched the stored prefix (2–8). */
  matchLength: number;
  /** Stored usage count at selection time. */
  uses: number;
  /** Stored last-use timestamp at selection time. */
  lastUsed: number;
  /** The stored language row that won, for receipts. */
  language: string;
}

export interface LookasideNGramSeed {
  tokens: number[];
  nextTokens: number[];
}

function clampInteger(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)));
}

/**
 * Token ids are unsigned 32-bit in the engine. Reject anything else so a malformed caller can
 * never build an ambiguous hash or a row the selector would misread.
 */
export function normalizeLookasideTokens(tokens: readonly number[]): number[] | null {
  if (!Array.isArray(tokens) || tokens.length === 0) return null;
  const normalized: number[] = [];
  for (const token of tokens) {
    if (!Number.isSafeInteger(token) || token < 0 || token > 0xffff_ffff) return null;
    normalized.push(token);
  }
  return normalized;
}

/** Stable n-gram key. The row also stores the tokens, so a hash collision cannot change a match. */
export function lookasideNGramHash(tokens: readonly number[]): string {
  return sha256HexPure(tokens.join(","));
}

/**
 * Confidence from usage and recency (spec §2). Deterministic for a fixed clock; no wall-clock read
 * happens here. The first hit scores 0.5, a well-used recent row approaches 1, and a row unused
 * past many half-lives decays toward half of its usage score.
 */
export function lookasideConfidence(input: { uses: number; lastUsed: number; now: number }): number {
  const uses = Math.max(0, Math.min(24, Math.trunc(Number.isFinite(input.uses) ? input.uses : 0)));
  const lastUsed = Number.isFinite(input.lastUsed) ? input.lastUsed : 0;
  const now = Number.isFinite(input.now) ? input.now : 0;
  const age = Math.max(0, now - lastUsed);
  const recency = 0.5 ** (age / LOOKASIDE_RECENCY_HALF_LIFE_MS);
  const usage = 1 - 0.5 ** uses;
  return Math.round(usage * (0.5 + 0.5 * recency) * 10_000) / 10_000;
}

/** True when `candidate` is a suffix of `query`. */
export function lookasideSuffixMatches(query: readonly number[], candidate: readonly number[]): boolean {
  if (candidate.length === 0 || candidate.length > query.length) return false;
  const offset = query.length - candidate.length;
  for (let index = 0; index < candidate.length; index += 1) {
    if (query[offset + index] !== candidate[index]) return false;
  }
  return true;
}

function compareTokenArrays(left: readonly number[], right: readonly number[]): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a - b;
  }
  return left.length - right.length;
}

/**
 * Choose the longest matching stored prefix; ties go to confidence, then recency, then a canonical
 * token order. The continuation is capped at `maximumTokens` and never empty.
 */
export function chooseLookasideProposal(
  queryTokens: readonly number[],
  rows: readonly LookasideNGramRow[],
  options: { now: number; maximumTokens?: number; language?: string } = { now: 0 },
): LookasideProposal | null {
  const query = normalizeLookasideTokens(queryTokens);
  if (!query) return null;
  const maximum = clampInteger(options.maximumTokens ?? LOOKASIDE_MAX_CONTINUATION_TOKENS, 1, LOOKASIDE_MAX_CONTINUATION_TOKENS);
  let best: LookasideProposal | null = null;

  for (const row of rows) {
    if (row.tokens.length < LOOKASIDE_MIN_MATCH_TOKENS || row.tokens.length > LOOKASIDE_MAX_MATCH_TOKENS) continue;
    if (row.nextTokens.length === 0) continue;
    if (!lookasideSuffixMatches(query, row.tokens)) continue;
    const tokens = row.nextTokens.slice(0, maximum);
    if (tokens.length === 0) continue;
    const confidence = lookasideConfidence({ uses: row.uses, lastUsed: row.lastUsed, now: options.now });
    const candidate: LookasideProposal = {
      tokens,
      matchedTokens: [...row.tokens],
      confidence,
      matchLength: row.tokens.length,
      uses: row.uses,
      lastUsed: row.lastUsed,
      language: row.language ?? options.language ?? "plain",
    };
    if (!best || compareProposals(candidate, best, maximum) < 0) best = candidate;
  }
  return best;
}

/** Negative when `left` ranks ahead of `right`. */
function compareProposals(left: LookasideProposal, right: LookasideProposal, maximum: number): number {
  if (left.matchLength !== right.matchLength) return right.matchLength - left.matchLength;
  if (left.confidence !== right.confidence) return right.confidence - left.confidence;
  if (left.lastUsed !== right.lastUsed) return right.lastUsed - left.lastUsed;
  if (left.tokens.length !== right.tokens.length) {
    // A longer continuation is the more useful tie-break once the match and confidence agree.
    return Math.min(right.tokens.length, maximum) - Math.min(left.tokens.length, maximum);
  }
  const byTokens = compareTokenArrays(left.tokens, right.tokens);
  if (byTokens !== 0) return byTokens;
  if (left.language === right.language) return 0;
  return left.language < right.language ? -1 : 1;
}

/**
 * Derive the bounded n-gram rows for one approved token stream. Only the most recent
 * `LOOKASIDE_MAX_INGEST_TOKENS` tokens are considered; duplicates within the call collapse so one
 * paste does not inflate a row whose repetition the store will see again on the next turn.
 */
export function deriveLookasideNGrams(
  tokens: readonly number[],
  options: { maxMatchTokens?: number; maxContinuationTokens?: number; maximumRows?: number } = {},
): LookasideNGramSeed[] {
  const normalized = normalizeLookasideTokens(tokens);
  if (!normalized) return [];
  const recent = normalized.slice(-LOOKASIDE_MAX_INGEST_TOKENS);
  const maxMatch = clampInteger(options.maxMatchTokens ?? LOOKASIDE_MAX_MATCH_TOKENS, LOOKASIDE_MIN_MATCH_TOKENS, LOOKASIDE_MAX_MATCH_TOKENS);
  const maxContinuation = clampInteger(options.maxContinuationTokens ?? LOOKASIDE_MAX_CONTINUATION_TOKENS, 1, LOOKASIDE_MAX_CONTINUATION_TOKENS);
  const maximumRows = Math.max(1, Math.trunc(options.maximumRows ?? LOOKASIDE_DEFAULT_MAX_NGRAMS));
  const seen = new Set<string>();
  const seeds: LookasideNGramSeed[] = [];
  for (let start = 0; start < recent.length - LOOKASIDE_MIN_MATCH_TOKENS; start += 1) {
    for (let length = LOOKASIDE_MIN_MATCH_TOKENS; length <= maxMatch; length += 1) {
      const continuationStart = start + length;
      if (continuationStart >= recent.length) break;
      const prefix = recent.slice(start, continuationStart);
      const nextTokens = recent.slice(continuationStart, continuationStart + maxContinuation);
      if (nextTokens.length === 0) break;
      const key = `${prefix.join(",")}|${nextTokens.join(",")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      seeds.push({ tokens: prefix, nextTokens });
      if (seeds.length >= maximumRows) return seeds;
    }
  }
  return seeds;
}

/**
 * The engine's `NativeSpeculativeCandidateSource` shape, in TypeScript
 * (packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeSpeculativeCandidateSource.swift).
 * The engine still performs exact verification and owns the acceptance floor.
 */
export interface SpeculativeCandidateSource {
  readonly identifier: string;
  readonly proposedCount: number;
  readonly acceptedCount: number;
  readonly isActive: boolean;
  propose(limit: number): readonly number[];
  record(proposed: number, accepted: number, emitted: readonly number[]): void;
}

/** The query port `LookasideSpeculativeCandidateSource` needs; the SQLite store implements it. */
export interface LookasideProposalPort {
  readonly enabled: boolean;
  /** Optional: a store that opted in but is corrupt or moved is absent, not active. */
  readonly available?: boolean;
  propose(
    tokens: readonly number[],
    options: { language?: string; maximumTokens?: number; now?: number },
  ): LookasideProposal | null;
  /** Optional: the engine accepted at least one candidate from this proposal. */
  recordAccepted?(proposal: LookasideProposal, at?: number): void;
}

/**
 * Lookaside as the engine's second provider. It keeps the request history (prompt plus emitted
 * tokens), queries the store, and reports what the verifier accepted. It never disables itself: the
 * engine's per-request acceptance floor is the only authority for falling back to MTP.
 */
export class LookasideSpeculativeCandidateSource implements SpeculativeCandidateSource {
  readonly identifier = "lookaside";
  private history: number[];
  private readonly language: string | undefined;
  private readonly maximumProposalTokens: number;
  private readonly historyWindow: number;
  private proposed = 0;
  private accepted = 0;
  private lastProposal: LookasideProposal | null = null;

  constructor(
    private readonly store: LookasideProposalPort,
    options: { history?: readonly number[]; language?: string; maximumProposalTokens?: number; historyWindow?: number } = {},
  ) {
    this.history = Array.isArray(options.history) ? [...options.history] : [];
    this.language = options.language?.trim() || undefined;
    this.maximumProposalTokens = clampInteger(options.maximumProposalTokens ?? LOOKASIDE_MAX_CONTINUATION_TOKENS, 1, LOOKASIDE_MAX_CONTINUATION_TOKENS);
    this.historyWindow = clampInteger(options.historyWindow ?? 4_096, 1, 65_536);
  }

  get proposedCount(): number {
    return this.proposed;
  }

  get acceptedCount(): number {
    return this.accepted;
  }

  get isActive(): boolean {
    return this.store.enabled && this.store.available !== false;
  }

  propose(limit: number): readonly number[] {
    const capacity = Math.min(clampInteger(limit, 0, LOOKASIDE_MAX_CONTINUATION_TOKENS), this.maximumProposalTokens);
    if (capacity <= 0 || !this.isActive || this.history.length < LOOKASIDE_MIN_MATCH_TOKENS) return [];
    let proposal: LookasideProposal | null = null;
    try {
      proposal = this.store.propose(this.history, {
        language: this.language,
        maximumTokens: capacity,
      });
    } catch {
      // A store failure means this round has no lookaside candidate, not a failed request.
    }
    this.lastProposal = proposal;
    return proposal ? proposal.tokens.slice(0, capacity) : [];
  }

  record(proposed: number, accepted: number, emitted: readonly number[]): void {
    const proposedCount = Math.max(0, Math.trunc(proposed));
    const acceptedCount = Math.max(0, Math.min(Math.trunc(accepted), proposedCount));
    this.proposed += proposedCount;
    this.accepted += acceptedCount;
    if (acceptedCount > 0 && this.lastProposal) {
      try {
        this.store.recordAccepted?.(this.lastProposal);
      } catch {
        // Usage accounting is advisory; a store failure must not fail the decode request.
      }
    }
    this.lastProposal = null;
    if (emitted.length === 0) return;
    this.history.push(...emitted);
    if (this.history.length > this.historyWindow) {
      this.history.splice(0, this.history.length - this.historyWindow);
    }
  }
}

function sourceRank(identifier: string): number {
  const index = (LOOKASIDE_CANDIDATE_SOURCE_ORDER as readonly string[]).indexOf(identifier);
  return index < 0 ? LOOKASIDE_CANDIDATE_SOURCE_ORDER.length : index;
}

/**
 * Consult providers in the §3 order under one draft budget. This is the planner shape the engine
 * would use; it applies no acceptance floor and does not verify anything.
 */
export function planSpeculativeCandidates(
  sources: readonly SpeculativeCandidateSource[],
  limit: number,
): Array<{ source: string; tokens: number[] }> {
  let remaining = Math.max(0, Math.trunc(limit));
  if (remaining === 0) return [];
  const ordered = [...sources].sort((left, right) => sourceRank(left.identifier) - sourceRank(right.identifier));
  const plan: Array<{ source: string; tokens: number[] }> = [];
  for (const source of ordered) {
    if (remaining <= 0) break;
    if (!source.isActive) continue;
    const tokens = source.propose(remaining).slice(0, remaining);
    if (tokens.length === 0) continue;
    plan.push({ source: source.identifier, tokens: [...tokens] });
    remaining -= tokens.length;
  }
  return plan;
}
