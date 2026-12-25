import { providerCacheAccountChanged, type SessionDebugRound } from "@orvlet/shared";
import type { OrvletEngineGpuCaptureOutcome } from "@orvlet/shared/orvlet-engine";

// Pure views over session/debug rounds for the Developer tools pane: the latency waterfall and
// delta-gap heatmap (specs/request-timing.md) and the prompt cache timeline
// (specs/prompt-cache-visualizer.md). Values the agent did not measure stay undefined.

export const TIMING_ROW_LIMIT = 20;
export const HEATMAP_MAX_COLUMNS = 64;

export interface LatencySegments {
  queueMs: number;
  connectMs: number;
  prefillMs: number;
  generateMs: number;
}

export interface LatencyRow {
  requestId: string;
  /** The provider's id of the request (`x-request-id`); an Orvlet Engine request record's id. */
  providerRequestId: string | undefined;
  requestIndex: number;
  totalMs: number;
  segments: LatencySegments;
  firstTokenMs: number | undefined;
  /** Time the answer was held locally before it was shown (think-tag parsing), when measured. */
  heldMs: number | undefined;
  tokensPerSecond: number | null;
  gaps: { p50Ms: number; p95Ms: number; maxMs: number; stddevMs: number; deltaCount: number } | undefined;
}

function nonNegative(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

/** The waterfall of one request: queue, connect (first provider event), prefill, generation. */
export function latencyRow(round: SessionDebugRound): LatencyRow | null {
  const timing = round.timing;
  if (!timing || timing.durationMs === undefined) return null;
  const total = nonNegative(timing.durationMs);
  const queue = Math.min(total, nonNegative(timing.admissionWaitMs));
  const firstEvent = Math.min(total, Math.max(queue, nonNegative(timing.firstEventMs)));
  const firstToken = timing.cadence?.firstDeltaMs ?? timing.firstContentMs;
  const firstTokenAt = Math.min(total, Math.max(firstEvent, nonNegative(firstToken)));
  const held =
    timing.cadence && timing.firstContentMs !== undefined
      ? Math.max(0, timing.firstContentMs - timing.cadence.firstDeltaMs)
      : undefined;
  return {
    requestId: round.requestId,
    providerRequestId: round.providerRequestId,
    requestIndex: round.requestIndex,
    totalMs: total,
    segments: {
      queueMs: queue,
      connectMs: firstEvent - queue,
      prefillMs: firstTokenAt - firstEvent,
      generateMs: total - firstTokenAt,
    },
    firstTokenMs: firstToken,
    heldMs: held,
    tokensPerSecond: round.tokensPerSecond,
    gaps: timing.cadence
      ? {
          p50Ms: timing.cadence.p50Ms,
          p95Ms: timing.cadence.p95Ms,
          maxMs: timing.cadence.maxMs,
          stddevMs: timing.cadence.stddevMs,
          deltaCount: timing.cadence.deltaCount,
        }
      : undefined,
  };
}

/** The latest measured requests, latest first, with the shared time scale. */
export function latencyRows(rounds: readonly SessionDebugRound[], limit = TIMING_ROW_LIMIT) {
  const rows = rounds
    .map(latencyRow)
    .filter((row): row is LatencyRow => row !== null)
    .slice(-limit)
    .reverse();
  const scaleMs = rows.reduce((max, row) => Math.max(max, row.totalMs), 0);
  return { rows, scaleMs };
}

/**
 * The Orvlet Engine GPU capture outcome of this waterfall row (row 1346), or null. The pairing is
 * exact: the engine names each request record in `X-Request-Id`, the agent keeps it as the round's
 * provider request id, and the capture outcome carries the same record id. Rows from other
 * providers, or without that id, never match.
 */
export function gpuCaptureForRow(
  row: Pick<LatencyRow, "providerRequestId">,
  last: OrvletEngineGpuCaptureOutcome | null | undefined,
): OrvletEngineGpuCaptureOutcome | null {
  if (!last?.requestId || !row.providerRequestId) return null;
  return row.providerRequestId.toLowerCase() === last.requestId.toLowerCase() ? last : null;
}

export interface HeatmapCell {
  /** 1-based index of the first and last gap in the bucket (gap n is between delta n and n+1). */
  fromGap: number;
  toGap: number;
  /** The largest gap of the bucket, so a spike is not averaged away. */
  maxMs: number;
}

/** Buckets gaps into at most `columns` cells, each the largest gap of its range. */
export function bucketGaps(intervalsMs: readonly number[], columns = HEATMAP_MAX_COLUMNS): HeatmapCell[] {
  if (intervalsMs.length === 0) return [];
  const size = Math.ceil(intervalsMs.length / Math.max(1, columns));
  const cells: HeatmapCell[] = [];
  for (let start = 0; start < intervalsMs.length; start += size) {
    const bucket = intervalsMs.slice(start, start + size);
    cells.push({ fromGap: start + 1, toGap: start + bucket.length, maxMs: Math.max(...bucket) });
  }
  return cells;
}

export interface HeatmapRow {
  requestId: string;
  requestIndex: number;
  cells: HeatmapCell[];
  truncated: boolean;
}

/**
 * Heatmap rows of the latest requests with gaps, latest first. `scaleMs` is the largest p95 of the
 * shown rows (the largest gap when every p95 is 0): a cell at or above it is fully intense.
 */
export function gapHeatmap(rounds: readonly SessionDebugRound[], limit = TIMING_ROW_LIMIT) {
  const withGaps = rounds.filter((round) => (round.timing?.cadence?.intervalsMs?.length ?? 0) > 0).slice(-limit).reverse();
  const rows: HeatmapRow[] = withGaps.map((round) => ({
    requestId: round.requestId,
    requestIndex: round.requestIndex,
    cells: bucketGaps(round.timing!.cadence!.intervalsMs!),
    truncated: round.timing!.cadence!.truncated,
  }));
  const p95 = withGaps.reduce((max, round) => Math.max(max, round.timing!.cadence!.p95Ms), 0);
  const largest = rows.reduce((max, row) => Math.max(max, ...row.cells.map((cell) => cell.maxMs)), 0);
  return { rows, scaleMs: p95 > 0 ? p95 : largest };
}

/** 0..1 intensity of a gap against the heatmap scale. */
export function gapIntensity(gapMs: number, scaleMs: number): number {
  if (!(scaleMs > 0) || !(gapMs > 0)) return 0;
  return Math.min(1, gapMs / scaleMs);
}

export interface CacheTimelineRow {
  requestId: string;
  requestIndex: number;
  turnId: string | undefined;
  inputTokens: number;
  cachedTokens: number;
  writtenTokens: number;
  uncachedTokens: number;
  hitRate: number | null;
  /**
   * The previous request's prompt was not reused: fewer tokens came from the cache than that
   * prompt had (less than 90%), while the provider reports cache use at all.
   */
  prefixBroken: boolean;
  missCause?: SessionDebugRound["cacheMissCause"];
  /**
   * Whether the provider reported this request's cache reads (`reported`, also when zero) or not
   * at all (`unknown`): an unknown count is never shown as "not cached"
   * (specs/provider-cache-controls.md).
   */
  cacheReport: "reported" | "unknown";
  /** Prompt tokens whose cache use the provider did not report. */
  unknownTokens: number;
  /**
   * Sent under another account scope (provider or saved credential) than the previous request that
   * reported one; providers keep prompt caches per account.
   */
  accountChanged: boolean;
  providerRequestId?: string;
  cacheControls?: SessionDebugRound["cacheControls"];
}

/**
 * Cached versus uncached prompt tokens of each main-turn request in order. Input tokens include
 * cached ones (provider-reported usage); cache writes are the part newly stored for the next
 * request.
 */
export function cacheTimeline(rounds: readonly SessionDebugRound[]): {
  rows: CacheTimelineRow[];
  scaleTokens: number;
  reportsCache: boolean;
  /** No request of the task reported its cache reads. */
  noReports: boolean;
} {
  const reportsCache = rounds.some(
    (round) => (round.usage.cachedInputTokens ?? 0) > 0 || (round.usage.cachedWriteInputTokens ?? 0) > 0,
  );
  let previousInput: number | undefined;
  let previousAccount: NonNullable<SessionDebugRound["cacheControls"]>["account"];
  const rows = rounds.map((round) => {
    const account = round.cacheControls?.account;
    const accountChanged = providerCacheAccountChanged(previousAccount, account);
    if (account) previousAccount = account;
    const input = nonNegative(round.usage.inputTokens);
    const reported = round.usage.cachedInputTokens !== undefined;
    const cached = reported ? Math.min(input, nonNegative(round.usage.cachedInputTokens)) : 0;
    const written = reported ? Math.min(input - cached, nonNegative(round.usage.cachedWriteInputTokens)) : 0;
    const row: CacheTimelineRow = {
      requestId: round.requestId,
      requestIndex: round.requestIndex,
      turnId: round.turnId,
      inputTokens: input,
      cachedTokens: cached,
      writtenTokens: written,
      uncachedTokens: reported ? input - cached - written : 0,
      unknownTokens: reported ? 0 : input,
      cacheReport: reported ? "reported" : "unknown",
      accountChanged,
      hitRate: round.hitRate,
      missCause: round.cacheMissCause,
      ...(round.providerRequestId ? { providerRequestId: round.providerRequestId } : {}),
      ...(round.cacheControls ? { cacheControls: round.cacheControls } : {}),
      prefixBroken:
        reportsCache && reported && previousInput !== undefined && previousInput > 0 && cached < previousInput * 0.9,
    };
    previousInput = input;
    return row;
  });
  const scaleTokens = rows.reduce((max, row) => Math.max(max, row.inputTokens), 0);
  return { rows, scaleTokens, reportsCache, noReports: rows.length > 0 && rows.every((row) => row.cacheReport === "unknown") };
}

/**
 * Whether explicit cache warming applies to the task, from the controls of its latest request that
 * reported them (specs/provider-cache-controls.md): only the Orvlet Engine surface is `available`.
 * Null when no request reported controls yet.
 */
export function promptCacheWarmAvailability(
  rounds: readonly SessionDebugRound[],
): "available" | "not_wired" | "unavailable" | null {
  for (let index = rounds.length - 1; index >= 0; index -= 1) {
    const controls = rounds[index]!.cacheControls;
    if (controls) return controls.warming;
  }
  return null;
}

export function formatMs(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "—";
  if (value < 10) return `${value.toFixed(1)} ms`;
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${(value / 1000).toFixed(value < 10_000 ? 2 : 1)} s`;
}
