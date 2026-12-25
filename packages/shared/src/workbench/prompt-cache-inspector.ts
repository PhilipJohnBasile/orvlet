// Pure-CPU Visual Prompt-Cache Break Inspector (ledger row #3407).
// Computes exact token-level prefix divergence between consecutive prompt snapshots,
// quantifies wasted reprefill tokens/milliseconds/KV bytes, and attributes the root cause.

export type PromptSegmentKind = "system" | "tools" | "history" | "reasoning" | "user";

export type PromptToken = number | string;

export interface PromptTokenSegment {
  readonly kind: PromptSegmentKind;
  readonly label?: string;
  /** Inclusive token start index. */
  readonly startIndex: number;
  /** Exclusive token end index. */
  readonly endIndex: number;
  /** Optional rendered text backing this segment for timestamp/nonce attribution. */
  readonly text?: string;
}

export interface PromptSegmentInput {
  readonly kind: PromptSegmentKind;
  readonly label?: string;
  readonly tokens: readonly PromptToken[];
  readonly text?: string;
}

export interface PromptTurnSnapshot {
  readonly turnId: string;
  readonly tokens: readonly PromptToken[];
  readonly segments?: readonly PromptTokenSegment[];
}

export type PromptCacheBreakCause =
  | "static_hit"
  | "tools_schema_mutation"
  | "system_prompt_mutation"
  | "dropped_reasoning_content"
  | "timestamp_or_nonce_drift"
  | "history_compaction"
  | "prefix_mismatch";

export interface PromptCacheInspectionOptions {
  /** Measured or configured local prefill throughput in tokens/sec. Default: 1200. */
  readonly prefillTokPerSec?: number;
  /** Estimated KV cache bytes per token for extra SSD/RAM write attribution. Default: 131072 (128 KiB). */
  readonly kvBytesPerToken?: number;
  /** Context tokens included before/after the divergence point for visual highlighting. Default: 4. */
  readonly contextWindowTokens?: number;
}

export interface DivergentTokenSnippet {
  readonly previousToken: PromptToken | null;
  readonly currentToken: PromptToken | null;
  readonly contextWindowBefore: readonly PromptToken[];
  readonly previousWindowAfter: readonly PromptToken[];
  readonly currentWindowAfter: readonly PromptToken[];
}

export interface PromptCacheBreakReport {
  readonly previousTurnId: string;
  readonly currentTurnId: string;
  readonly previousTokenCount: number;
  readonly currentTokenCount: number;
  readonly firstDivergenceIndex: number | null;
  readonly reusedPrefixTokens: number;
  readonly wastedReprefillTokens: number;
  readonly freshlyPrefilledTokens: number;
  /** Reused cached prefix divided by current turn token count [0..1]. */
  readonly cacheHitRatio: number;
  /** Reused cached prefix divided by previous turn cached token count [0..1]. */
  readonly previousPrefixRetentionRatio: number;
  readonly wastedPrefillMs: number;
  readonly totalPrefillMs: number;
  readonly extraKvBytes: number;
  readonly cause: PromptCacheBreakCause;
  readonly causeDetail: string;
  readonly divergentSegmentKind: PromptSegmentKind | null;
  readonly divergentSnippet: DivergentTokenSnippet | null;
}

export interface PromptCacheTimelineSummary {
  readonly reports: readonly PromptCacheBreakReport[];
  readonly totalWastedReprefillTokens: number;
  readonly totalWastedPrefillMs: number;
  readonly totalExtraKvBytes: number;
  readonly averageCacheHitRatio: number;
  readonly breakCountByCause: Readonly<Record<PromptCacheBreakCause, number>>;
}

const DEFAULT_PREFILL_TOK_PER_SEC = 1_200;
const DEFAULT_KV_BYTES_PER_TOKEN = 131_072;
const DEFAULT_CONTEXT_WINDOW_TOKENS = 4;

const VOLATILE_DRIFT_PATTERN =
  /\b(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?:nonce|request_id|trace_id|timestamp)\s*[:=]\s*["']?[A-Za-z0-9._:-]+["']?|\d{10,13})\b/giu;

export function buildPromptTurnSnapshot(
  turnId: string,
  segmentsInput: readonly PromptSegmentInput[],
): PromptTurnSnapshot {
  const tokens: PromptToken[] = [];
  const segments: PromptTokenSegment[] = [];
  for (const seg of segmentsInput) {
    const startIndex = tokens.length;
    for (const token of seg.tokens) {
      tokens.push(token);
    }
    segments.push({
      kind: seg.kind,
      ...(seg.label ? { label: seg.label } : {}),
      startIndex,
      endIndex: tokens.length,
      ...(seg.text !== undefined ? { text: seg.text } : {}),
    });
  }
  return { turnId, tokens, segments };
}

function findSegmentAt(
  segments: readonly PromptTokenSegment[] | undefined,
  index: number,
): PromptTokenSegment | undefined {
  if (!segments) return undefined;
  return segments.find((seg) => index >= seg.startIndex && index < seg.endIndex);
}

function segmentKindTotalTokens(
  segments: readonly PromptTokenSegment[] | undefined,
  kind: PromptSegmentKind,
): number {
  if (!segments) return 0;
  let total = 0;
  for (const seg of segments) {
    if (seg.kind === kind) total += Math.max(0, seg.endIndex - seg.startIndex);
  }
  return total;
}

function stripVolatileTokens(text: string): string {
  return text.replace(VOLATILE_DRIFT_PATTERN, "<VOLATILE>");
}

function isTimestampOrNonceDrift(
  previous: PromptTurnSnapshot,
  current: PromptTurnSnapshot,
  divergenceIndex: number,
  prevSeg: PromptTokenSegment | undefined,
  currSeg: PromptTokenSegment | undefined,
): boolean {
  if (prevSeg?.text !== undefined && currSeg?.text !== undefined && prevSeg.text !== currSeg.text) {
    const prevStripped = stripVolatileTokens(prevSeg.text);
    const currStripped = stripVolatileTokens(currSeg.text);
    if (prevStripped === currStripped && prevStripped !== prevSeg.text) {
      return true;
    }
  }
  const prevWindowText = previous.tokens
    .slice(Math.max(0, divergenceIndex - 2), divergenceIndex + 6)
    .map(String)
    .join(" ");
  const currWindowText = current.tokens
    .slice(Math.max(0, divergenceIndex - 2), divergenceIndex + 6)
    .map(String)
    .join(" ");
  if (prevWindowText !== currWindowText) {
    const prevClean = stripVolatileTokens(prevWindowText);
    const currClean = stripVolatileTokens(currWindowText);
    if (prevClean === currClean && prevClean !== prevWindowText) {
      return true;
    }
  }
  return false;
}

function classifyBreakCause(
  previous: PromptTurnSnapshot,
  current: PromptTurnSnapshot,
  divergenceIndex: number,
): { readonly cause: PromptCacheBreakCause; readonly detail: string; readonly segmentKind: PromptSegmentKind | null } {
  const prevSeg = findSegmentAt(previous.segments, divergenceIndex);
  const currSeg = findSegmentAt(current.segments, divergenceIndex);
  const segmentKind = prevSeg?.kind ?? currSeg?.kind ?? null;

  if (isTimestampOrNonceDrift(previous, current, divergenceIndex, prevSeg, currSeg)) {
    return {
      cause: "timestamp_or_nonce_drift",
      detail: `Dynamic timestamp, UUID, or nonce drifted at token ${divergenceIndex} inside ${segmentKind ?? "prompt"}.`,
      segmentKind,
    };
  }

  if (prevSeg?.kind === "tools" || currSeg?.kind === "tools") {
    return {
      cause: "tools_schema_mutation",
      detail: `Tool schema or tool order mutated at token ${divergenceIndex}, invalidating downstream prefix cache.`,
      segmentKind: "tools",
    };
  }

  if (prevSeg?.kind === "reasoning") {
    const prevReasoningTokens = segmentKindTotalTokens(previous.segments, "reasoning");
    const currReasoningTokens = segmentKindTotalTokens(current.segments, "reasoning");
    if (currSeg?.kind !== "reasoning" || currReasoningTokens < prevReasoningTokens) {
      return {
        cause: "dropped_reasoning_content",
        detail: `Prior intra-episode reasoning block was dropped or truncated at token ${divergenceIndex}.`,
        segmentKind: "reasoning",
      };
    }
  }

  if (prevSeg?.kind === "system" || currSeg?.kind === "system") {
    return {
      cause: "system_prompt_mutation",
      detail: `System prompt mutated at token ${divergenceIndex}.`,
      segmentKind: "system",
    };
  }

  if (prevSeg?.kind === "history" || currSeg?.kind === "history") {
    const prevHistoryTokens = segmentKindTotalTokens(previous.segments, "history");
    const currHistoryTokens = segmentKindTotalTokens(current.segments, "history");
    if (currHistoryTokens < prevHistoryTokens || current.tokens.length < previous.tokens.length) {
      return {
        cause: "history_compaction",
        detail: `Conversation history shrank or was compacted at token ${divergenceIndex}.`,
        segmentKind: "history",
      };
    }
  }

  return {
    cause: "prefix_mismatch",
    detail: `Prompt prefix diverged at token ${divergenceIndex}${segmentKind ? ` (${segmentKind})` : ""}.`,
    segmentKind,
  };
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

export function inspectPromptCacheBreak(
  previous: PromptTurnSnapshot,
  current: PromptTurnSnapshot,
  options: PromptCacheInspectionOptions = {},
): PromptCacheBreakReport {
  const prefillTokPerSec = Math.max(1, options.prefillTokPerSec ?? DEFAULT_PREFILL_TOK_PER_SEC);
  const kvBytesPerToken = Math.max(0, options.kvBytesPerToken ?? DEFAULT_KV_BYTES_PER_TOKEN);
  const contextWindow = Math.max(0, Math.trunc(options.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS));

  const prevLen = previous.tokens.length;
  const currLen = current.tokens.length;
  const minLen = Math.min(prevLen, currLen);

  let lcp = 0;
  while (lcp < minLen && previous.tokens[lcp] === current.tokens[lcp]) {
    lcp += 1;
  }

  const isExactPrefixHit = lcp === prevLen;
  const firstDivergenceIndex = isExactPrefixHit ? null : lcp;
  const reusedPrefixTokens = lcp;
  const wastedReprefillTokens = prevLen - lcp;
  const freshlyPrefilledTokens = currLen - lcp;
  const cacheHitRatio = currLen === 0 ? 1 : reusedPrefixTokens / currLen;
  const previousPrefixRetentionRatio = prevLen === 0 ? 1 : reusedPrefixTokens / prevLen;
  const wastedPrefillMs = roundMs((wastedReprefillTokens / prefillTokPerSec) * 1000);
  const totalPrefillMs = roundMs((freshlyPrefilledTokens / prefillTokPerSec) * 1000);
  const extraKvBytes = wastedReprefillTokens * kvBytesPerToken;

  if (firstDivergenceIndex === null) {
    return {
      previousTurnId: previous.turnId,
      currentTurnId: current.turnId,
      previousTokenCount: prevLen,
      currentTokenCount: currLen,
      firstDivergenceIndex: null,
      reusedPrefixTokens,
      wastedReprefillTokens: 0,
      freshlyPrefilledTokens,
      cacheHitRatio,
      previousPrefixRetentionRatio,
      wastedPrefillMs: 0,
      totalPrefillMs,
      extraKvBytes: 0,
      cause: "static_hit",
      causeDetail: `Exact prefix hit across all ${reusedPrefixTokens} cached tokens.`,
      divergentSegmentKind: null,
      divergentSnippet: null,
    };
  }

  const classification = classifyBreakCause(previous, current, firstDivergenceIndex);
  const snippet: DivergentTokenSnippet = {
    previousToken: previous.tokens[firstDivergenceIndex] ?? null,
    currentToken: current.tokens[firstDivergenceIndex] ?? null,
    contextWindowBefore: previous.tokens.slice(Math.max(0, firstDivergenceIndex - contextWindow), firstDivergenceIndex),
    previousWindowAfter: previous.tokens.slice(firstDivergenceIndex, firstDivergenceIndex + contextWindow),
    currentWindowAfter: current.tokens.slice(firstDivergenceIndex, firstDivergenceIndex + contextWindow),
  };

  return {
    previousTurnId: previous.turnId,
    currentTurnId: current.turnId,
    previousTokenCount: prevLen,
    currentTokenCount: currLen,
    firstDivergenceIndex,
    reusedPrefixTokens,
    wastedReprefillTokens,
    freshlyPrefilledTokens,
    cacheHitRatio,
    previousPrefixRetentionRatio,
    wastedPrefillMs,
    totalPrefillMs,
    extraKvBytes,
    cause: classification.cause,
    causeDetail: classification.detail,
    divergentSegmentKind: classification.segmentKind,
    divergentSnippet: snippet,
  };
}

export function inspectPromptCacheTimeline(
  turns: readonly PromptTurnSnapshot[],
  options: PromptCacheInspectionOptions = {},
): PromptCacheTimelineSummary {
  const reports: PromptCacheBreakReport[] = [];
  const breakCountByCause: Record<PromptCacheBreakCause, number> = {
    static_hit: 0,
    tools_schema_mutation: 0,
    system_prompt_mutation: 0,
    dropped_reasoning_content: 0,
    timestamp_or_nonce_drift: 0,
    history_compaction: 0,
    prefix_mismatch: 0,
  };
  let totalWastedReprefillTokens = 0;
  let totalWastedPrefillMs = 0;
  let totalExtraKvBytes = 0;
  let hitRatioSum = 0;

  for (let i = 1; i < turns.length; i += 1) {
    const prev = turns[i - 1];
    const curr = turns[i];
    if (!prev || !curr) continue;
    const report = inspectPromptCacheBreak(prev, curr, options);
    reports.push(report);
    breakCountByCause[report.cause] += 1;
    totalWastedReprefillTokens += report.wastedReprefillTokens;
    totalWastedPrefillMs = roundMs(totalWastedPrefillMs + report.wastedPrefillMs);
    totalExtraKvBytes += report.extraKvBytes;
    hitRatioSum += report.cacheHitRatio;
  }

  return {
    reports,
    totalWastedReprefillTokens,
    totalWastedPrefillMs,
    totalExtraKvBytes,
    averageCacheHitRatio: reports.length === 0 ? 1 : hitRatioSum / reports.length,
    breakCountByCause,
  };
}
