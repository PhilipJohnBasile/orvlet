// The `speed` status line item (specs/tui.md, "Status line"): a throughput gauge of the main
// session's model requests, from the runtime's own timing on `model_complete` events. Pure.
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";

export const TUI_THROUGHPUT_HISTORY = 8;
const SPARK_LEVELS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const MAX_REMEMBERED_EVENT_IDS = 2_048;

export interface TuiThroughput {
  /** Tokens per second of the latest measured requests, oldest first. */
  recent: readonly number[];
  seenEventIds: ReadonlySet<string>;
}

export const EMPTY_TUI_THROUGHPUT: TuiThroughput = { recent: [], seenEventIds: new Set() };

/**
 * The generation speed of one request: output tokens after the first over the time from the first
 * streamed delta to the end (the desktop turn footer's number). Undefined without that timing.
 */
export function requestTokensPerSecond(payload: unknown): number | undefined {
  const value = (payload ?? {}) as {
    usage?: { outputTokens?: unknown };
    performance?: { generationMs?: unknown };
  };
  const outputTokens = value.usage?.outputTokens;
  const generationMs = value.performance?.generationMs;
  if (typeof outputTokens !== "number" || !Number.isFinite(outputTokens) || outputTokens < 2) return undefined;
  if (typeof generationMs !== "number" || !Number.isFinite(generationMs) || generationMs <= 0) return undefined;
  const rate = ((Math.floor(outputTokens) - 1) * 1000) / generationMs;
  return Number.isFinite(rate) ? rate : undefined;
}

export function accumulateTuiThroughput(
  current: TuiThroughput,
  event: SessionEvent,
  mainSessionId: string | undefined,
): TuiThroughput {
  if (event.type !== SessionEventType.ModelComplete) return current;
  if (mainSessionId && typeof event.sessionId === "string" && event.sessionId !== mainSessionId) return current;
  const id = String(event.id);
  if (current.seenEventIds.has(id)) return current;
  const rate = requestTokensPerSecond(event.payload);
  if (rate === undefined) return current;
  const seen = new Set(current.seenEventIds);
  seen.add(id);
  if (seen.size > MAX_REMEMBERED_EVENT_IDS) seen.delete(seen.values().next().value as string);
  return { recent: [...current.recent, rate].slice(-TUI_THROUGHPUT_HISTORY), seenEventIds: seen };
}

/** `42.1 tok/s ▂▄▆█▇`; undefined before the first measured request. */
export function formatTuiThroughput(throughput: TuiThroughput): string | undefined {
  const latest = throughput.recent.at(-1);
  if (latest === undefined) return undefined;
  const fastest = Math.max(...throughput.recent);
  const spark = throughput.recent
    .map((rate) => SPARK_LEVELS[Math.min(SPARK_LEVELS.length - 1, Math.round((rate / fastest) * (SPARK_LEVELS.length - 1)))])
    .join("");
  const speed = latest >= 100 ? Math.round(latest).toString() : latest.toFixed(1);
  return `${speed} tok/s ${spark}`;
}
