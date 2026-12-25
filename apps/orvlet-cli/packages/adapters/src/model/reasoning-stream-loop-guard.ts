// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Fast, zero-dependency streaming reasoning-loop guard for remote and local providers
// (specs/loop-monitor.md, Wave 4A-2). Thresholds align with
// packages/shared/src/engine-reasoning-budget-loop-guard.ts (row 1703) and
// ReasoningEarlyCloseRows3083To3084.swift (row 3084).

export const REASONING_STREAM_LOOP_EVAL_INTERVAL_UNITS = 512;
export const REASONING_STREAM_FUZZY_WINDOW_UNITS = 2_000;
export const REASONING_STREAM_FUZZY_HISTORY_UNITS = 30_000;
export const REASONING_STREAM_FUZZY_PASSAGE_UNITS = 12;
export const REASONING_STREAM_FUZZY_MIN_REPEATS = 3;
export const REASONING_STREAM_FUZZY_COVERAGE_THRESHOLD = 0.25;

export const REASONING_STREAM_VERBATIM_GRAM_UNITS = 32;
export const REASONING_STREAM_VERBATIM_MIN_PERIOD = 9;
export const REASONING_STREAM_VERBATIM_MIN_REPEAT_UNITS = 1_024;
export const REASONING_STREAM_SHORT_CYCLE_MAX_PERIOD = 8;
export const REASONING_STREAM_SHORT_CYCLE_MIN_REPEATS = 4;
export const REASONING_STREAM_SHORT_CYCLE_MIN_UNITS = 32;

const SHORT_CYCLE_EVAL_INTERVAL_UNITS = 32;
const COMPACT_SLOP_UNITS = 4_096;

export type ReasoningStreamLoopSignal = "verbatim_short_cycle" | "verbatim_long_repeat" | "fuzzy_window";

export interface ReasoningStreamLoopGuardOptions {
  evalIntervalUnits?: number;
  fuzzyWindowUnits?: number;
  fuzzyHistoryUnits?: number;
  fuzzyPassageUnits?: number;
  fuzzyMinRepeats?: number;
  fuzzyCoverageThreshold?: number;
  verbatimGramUnits?: number;
  verbatimMinPeriod?: number;
  verbatimMinRepeatUnits?: number;
  shortCycleMaxPeriod?: number;
  shortCycleMinRepeats?: number;
  shortCycleMinUnits?: number;
}

export type ReasoningStreamLoopVerdict =
  | { looping: false; totalUnits: number }
  | { looping: true; signal: ReasoningStreamLoopSignal; totalUnits: number; period?: number; coverage?: number };

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xac00 && cp <= 0xd7af)
  );
}

const isAsciiWhitespace = (code: number): boolean =>
  code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09 || code === 0x0c || code === 0x0b;

const isAsciiWord = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);

/**
 * Splits reasoning text into case-folded words, single-character CJK ideographs, and
 * non-whitespace punctuation marks. Matches row 3084 word-unit semantics for Latin text while
 * tokenizing space-free CJK reasoning cleanly.
 */
export function tokenizeReasoningUnits(text: string): string[] {
  const out: string[] = [];
  let pending = "";
  const flush = () => { if (pending.length > 0) { out.push(pending); pending = ""; } };
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      if (isAsciiWord(code)) {
        pending += String.fromCharCode(code >= 0x41 && code <= 0x5a ? code + 0x20 : code);
      } else {
        flush();
        if (!isAsciiWhitespace(code) && code >= 0x21) out.push(text[i]!);
      }
      continue;
    }
    const cp = text.codePointAt(i)!;
    const ch = cp > 0xffff ? text.slice(i, i + 2) : text[i]!;
    if (cp > 0xffff) i += 1;
    if (isCjkCodePoint(cp)) { flush(); out.push(ch); }
    else if (/\s/u.test(ch)) flush();
    else pending += ch.toLowerCase();
  }
  flush();
  return out;
}

/** Dual 32-bit FNV-1a / Murmur-style hash packed into a 53-bit safe integer key. */
function hashUnitSlice(units: readonly number[], startIndex: number, length: number): number {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < length; i += 1) {
    const v = (units[startIndex + i]! + 0x7f4a7c15) | 0;
    h1 = Math.imul(h1 ^ v, 0x01000193);
    h2 = Math.imul(h2 ^ (v ^ (v >>> 16)), 0x85ebca6b);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 15), 0x2c1b3c6d);
  h2 = Math.imul(h2 ^ (h2 >>> 13), 0xc2b2ae35);
  return (h1 & 0x1fffff) * 4_294_967_296 + (h2 >>> 0);
}

/**
 * Stateful streaming reasoning-loop detector consuming arbitrary `reasoning_delta` text chunks
 * with O(1) amortized CPU cost and bounded sliding-window memory.
 */
export class ReasoningStreamLoopGuard {
  private readonly evalInterval: number;
  private readonly fuzzyWindow: number;
  private readonly fuzzyHistory: number;
  private readonly fuzzyPassage: number;
  private readonly fuzzyMinRepeats: number;
  private readonly fuzzyCoverage: number;
  private readonly verbatimGram: number;
  private readonly verbatimMinPeriod: number;
  private readonly verbatimMinRepeat: number;
  private readonly shortMaxPeriod: number;
  private readonly shortMinRepeats: number;
  private readonly shortMinUnits: number;

  private pendingWord = "";
  private nextWordId = 1;
  private nextPunctId = -1;
  private readonly unitToId = new Map<string, number>();

  private baseIndex = 0;
  private totalUnits = 0;
  private units: number[] = [];
  private passageHashes: number[] = [];
  private readonly passageCounts = new Map<number, number>();
  private readonly longLoopLastByHash = new Map<number, number>();
  private longLoopPrevEnd: number[] = [];

  private lastFuzzyEvalAt = 0;
  private lastShortEvalAt = 0;
  private fuzzyCovered: Uint8Array | null = null;
  private triggered: Extract<ReasoningStreamLoopVerdict, { looping: true }> | null = null;

  constructor(options: ReasoningStreamLoopGuardOptions = {}) {
    this.evalInterval = Math.max(1, Math.floor(options.evalIntervalUnits ?? REASONING_STREAM_LOOP_EVAL_INTERVAL_UNITS));
    this.fuzzyWindow = Math.max(1, Math.floor(options.fuzzyWindowUnits ?? REASONING_STREAM_FUZZY_WINDOW_UNITS));
    this.fuzzyHistory = Math.max(this.fuzzyWindow, Math.floor(options.fuzzyHistoryUnits ?? REASONING_STREAM_FUZZY_HISTORY_UNITS));
    this.fuzzyPassage = Math.max(2, Math.floor(options.fuzzyPassageUnits ?? REASONING_STREAM_FUZZY_PASSAGE_UNITS));
    this.fuzzyMinRepeats = Math.max(2, Math.floor(options.fuzzyMinRepeats ?? REASONING_STREAM_FUZZY_MIN_REPEATS));
    this.fuzzyCoverage = options.fuzzyCoverageThreshold ?? REASONING_STREAM_FUZZY_COVERAGE_THRESHOLD;
    this.verbatimGram = Math.max(4, Math.floor(options.verbatimGramUnits ?? REASONING_STREAM_VERBATIM_GRAM_UNITS));
    this.verbatimMinPeriod = Math.max(1, Math.floor(options.verbatimMinPeriod ?? REASONING_STREAM_VERBATIM_MIN_PERIOD));
    this.verbatimMinRepeat = Math.max(this.verbatimGram, Math.floor(options.verbatimMinRepeatUnits ?? REASONING_STREAM_VERBATIM_MIN_REPEAT_UNITS));
    this.shortMaxPeriod = Math.max(1, Math.floor(options.shortCycleMaxPeriod ?? REASONING_STREAM_SHORT_CYCLE_MAX_PERIOD));
    this.shortMinRepeats = Math.max(2, Math.floor(options.shortCycleMinRepeats ?? REASONING_STREAM_SHORT_CYCLE_MIN_REPEATS));
    this.shortMinUnits = Math.max(8, Math.floor(options.shortCycleMinUnits ?? REASONING_STREAM_SHORT_CYCLE_MIN_UNITS));
  }

  reset(): void {
    this.pendingWord = "";
    this.nextWordId = 1;
    this.nextPunctId = -1;
    this.unitToId.clear();
    this.baseIndex = 0;
    this.totalUnits = 0;
    this.units = [];
    this.passageHashes = [];
    this.passageCounts.clear();
    this.longLoopLastByHash.clear();
    this.longLoopPrevEnd = [];
    this.lastFuzzyEvalAt = 0;
    this.lastShortEvalAt = 0;
    this.triggered = null;
  }

  summary(): { totalUnits: number; triggered: Extract<ReasoningStreamLoopVerdict, { looping: true }> | null } {
    return { totalUnits: this.totalUnits, triggered: this.triggered };
  }

  /** Consumes one streamed `reasoning_delta` text chunk and returns the latest loop verdict. */
  observe(chunk: string): ReasoningStreamLoopVerdict {
    if (this.triggered) return this.triggered;
    if (!chunk) return { looping: false, totalUnits: this.totalUnits };
    for (let i = 0; i < chunk.length; i += 1) {
      const code = chunk.charCodeAt(i);
      if (code < 0x80) {
        if (isAsciiWord(code)) {
          this.pendingWord += String.fromCharCode(code >= 0x41 && code <= 0x5a ? code + 0x20 : code);
          continue;
        }
        if (this.flushPendingWord()) return this.triggered!;
        if (!isAsciiWhitespace(code) && code >= 0x21 && this.pushUnit(chunk[i]!, false)) return this.triggered!;
        continue;
      }
      const cp = chunk.codePointAt(i)!;
      const ch = cp > 0xffff ? chunk.slice(i, i + 2) : chunk[i]!;
      if (cp > 0xffff) i += 1;
      if (isCjkCodePoint(cp)) {
        if (this.flushPendingWord() || this.pushUnit(ch, true)) return this.triggered!;
      } else if (/\s/u.test(ch)) {
        if (this.flushPendingWord()) return this.triggered!;
      } else {
        this.pendingWord += ch.toLowerCase();
      }
    }
    return { looping: false, totalUnits: this.totalUnits };
  }

  /** Flushes any trailing word fragment and performs a final short-cycle/fuzzy evaluation. */
  flush(): ReasoningStreamLoopVerdict {
    if (this.triggered) return this.triggered;
    if (this.flushPendingWord()) return this.triggered!;
    const shortPeriod = this.detectShortCycle();
    if (shortPeriod !== null) {
      return (this.triggered = { looping: true, signal: "verbatim_short_cycle", totalUnits: this.totalUnits, period: shortPeriod });
    }
    const coverage = this.evaluateFuzzyWindow();
    if (coverage !== null) {
      return (this.triggered = { looping: true, signal: "fuzzy_window", totalUnits: this.totalUnits, coverage });
    }
    return { looping: false, totalUnits: this.totalUnits };
  }

  private flushPendingWord(): boolean {
    if (this.pendingWord.length === 0) return false;
    const word = this.pendingWord;
    this.pendingWord = "";
    return this.pushUnit(word, true);
  }

  private internUnit(unit: string, isWord: boolean): number {
    const key = isWord ? `w:${unit}` : `p:${unit}`;
    const existing = this.unitToId.get(key);
    if (existing !== undefined) return existing;
    const id = isWord ? this.nextWordId++ : this.nextPunctId--;
    this.unitToId.set(key, id);
    return id;
  }

  private pushUnit(unit: string, isWord: boolean): boolean {
    this.units.push(this.internUnit(unit, isWord));
    this.totalUnits += 1;
    const n = this.totalUnits;

    // 1. Maintain bounded sliding-history fuzzy passage counts in O(1).
    if (n >= this.fuzzyPassage) {
      const hash = hashUnitSlice(this.units, n - this.fuzzyPassage - this.baseIndex, this.fuzzyPassage);
      this.passageHashes.push(hash);
      this.passageCounts.set(hash, (this.passageCounts.get(hash) ?? 0) + 1);
    }
    if (n > this.fuzzyHistory) {
      const evictedHash = this.passageHashes[n - this.fuzzyHistory - 1 - this.baseIndex];
      if (evictedHash !== undefined) {
        const nextCount = (this.passageCounts.get(evictedHash) ?? 0) - 1;
        if (nextCount <= 0) this.passageCounts.delete(evictedHash);
        else this.passageCounts.set(evictedHash, nextCount);
      }
    }

    // 2. Check and index chained 32-unit verbatim long-span repeats (row 1703).
    const longPeriod = this.observeVerbatimLongLoop(n);
    if (longPeriod !== null) {
      this.triggered = { looping: true, signal: "verbatim_long_repeat", totalUnits: n, period: longPeriod };
      return true;
    }

    // 3. Check short word-bearing cycles on a light cadence so rapid chatter stops early.
    if (n >= this.shortMinUnits && n - this.lastShortEvalAt >= Math.min(SHORT_CYCLE_EVAL_INTERVAL_UNITS, this.evalInterval)) {
      this.lastShortEvalAt = n;
      const shortPeriod = this.detectShortCycle();
      if (shortPeriod !== null) {
        this.triggered = { looping: true, signal: "verbatim_short_cycle", totalUnits: n, period: shortPeriod };
        return true;
      }
    }

    // 4. Evaluate fuzzy word-window coverage every `evalInterval` units (default 512) for O(1) amortized cost.
    if (n >= this.fuzzyWindow && (this.lastFuzzyEvalAt === 0 || n - this.lastFuzzyEvalAt >= this.evalInterval)) {
      this.lastFuzzyEvalAt = n;
      const coverage = this.evaluateFuzzyWindow();
      if (coverage !== null) {
        this.triggered = { looping: true, signal: "fuzzy_window", totalUnits: n, coverage };
        return true;
      }
    }

    this.maybeCompactHistory();
    return false;
  }

  private observeVerbatimLongLoop(n: number): number | null {
    if (n < this.verbatimGram) { this.longLoopPrevEnd.push(0); return null; }
    const key = hashUnitSlice(this.units, n - this.verbatimGram - this.baseIndex, this.verbatimGram);
    let detectedPeriod: number | null = null;
    if (n >= this.verbatimGram + this.verbatimMinPeriod) {
      let q = this.longLoopLastByHash.get(key) ?? 0;
      while (q > this.baseIndex && q + this.verbatimMinPeriod > n) q = this.longLoopPrevEnd[q - 1 - this.baseIndex] ?? 0;
      if (q > this.baseIndex) {
        const period = n - q;
        const need = Math.max(period, this.verbatimMinRepeat);
        if (n - this.baseIndex >= need + period) {
          let matches = true;
          for (let k = 1; k <= need; k += 1) {
            if (this.units[n - k - this.baseIndex] !== this.units[n - k - period - this.baseIndex]) {
              matches = false;
              break;
            }
          }
          if (matches) detectedPeriod = period;
        }
      }
    }
    this.longLoopPrevEnd.push(this.longLoopLastByHash.get(key) ?? 0);
    this.longLoopLastByHash.set(key, n);
    return detectedPeriod;
  }

  private detectShortCycle(): number | null {
    const available = this.units.length;
    for (let period = 1; period <= this.shortMaxPeriod; period += 1) {
      const required = Math.max(this.shortMinUnits, period * this.shortMinRepeats);
      if (available < required) continue;
      let hasWord = false;
      for (let i = 1; i <= period; i += 1) { if (this.units[available - i]! > 0) { hasWord = true; break; } }
      // Pure punctuation dividers (e.g. "--------" or "........") are not reasoning loops.
      if (!hasWord) continue;
      let matches = true;
      for (let k = 1; k <= required - period; k += 1) {
        if (this.units[available - k] !== this.units[available - k - period]) { matches = false; break; }
      }
      if (matches) return period;
    }
    return null;
  }

  private evaluateFuzzyWindow(): number | null {
    const n = this.totalUnits;
    if (n < this.fuzzyWindow || n < this.fuzzyPassage) return null;
    const historyStart = Math.max(0, n - this.fuzzyHistory);
    const windowStart = n - this.fuzzyWindow;
    const scanStart = Math.max(historyStart, windowStart - (this.fuzzyPassage - 1));
    const scanEnd = n - this.fuzzyPassage;

    if (!this.fuzzyCovered || this.fuzzyCovered.length !== this.fuzzyWindow) {
      this.fuzzyCovered = new Uint8Array(this.fuzzyWindow);
    } else {
      this.fuzzyCovered.fill(0);
    }
    const covered = this.fuzzyCovered;
    for (let start = scanStart; start <= scanEnd; start += 1) {
      const hash = this.passageHashes[start - this.baseIndex];
      if (hash === undefined || (this.passageCounts.get(hash) ?? 0) < this.fuzzyMinRepeats) continue;
      for (let pos = Math.max(windowStart, start), to = start + this.fuzzyPassage; pos < to; pos += 1) {
        covered[pos - windowStart] = 1;
      }
    }
    let coveredCount = 0;
    for (let i = 0; i < this.fuzzyWindow; i += 1) coveredCount += covered[i]!;
    const fraction = coveredCount / this.fuzzyWindow;
    return fraction >= this.fuzzyCoverage ? fraction : null;
  }

  private maybeCompactHistory(): void {
    const drop = Math.max(0, this.totalUnits - this.fuzzyHistory) - this.baseIndex;
    if (drop < COMPACT_SLOP_UNITS) return;
    this.units = this.units.slice(drop);
    this.passageHashes = this.passageHashes.slice(drop);
    this.longLoopPrevEnd = this.longLoopPrevEnd.slice(drop);
    this.baseIndex += drop;
    for (const [hash, endExclusive] of this.longLoopLastByHash) {
      if (endExclusive <= this.baseIndex) this.longLoopLastByHash.delete(hash);
    }
  }
}
