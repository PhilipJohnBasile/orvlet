/**
 * Pure helpers for Settings → Model library → Engine (specs/orvlet-engine.md, "Engine monitor"):
 * number formatting, the sparkline, memory bar segments, log filtering and when to poll. No I/O.
 */
import {
  engineRequestStatsText,
  type OrvletEngineLanClient,
  type OrvletEngineLanStatus,
  type OrvletEngineLogEntry,
  type OrvletEngineMonitorSnapshot,
  type OrvletEngineRequestSummary,
} from "@orvlet/shared";
import { formatBytes } from "./modelLibraryShared.js";

/** How often the page asks Main for the monitor while the Engine tab is shown. */
export const ENGINE_MONITOR_POLL_MS = 2_000;
/** Log entries the page asks for. */
export const ENGINE_MONITOR_LOG_LIMIT = 300;
/** While the log follows new entries: every second, and the whole in-memory tail. */
export const ENGINE_MONITOR_FOLLOW_POLL_MS = 1_000;
export const ENGINE_MONITOR_FOLLOW_LOG_LIMIT = 500;

export function engineMonitorPolling(follow: boolean): { intervalMs: number; logLimit: number } {
  return follow
    ? { intervalMs: ENGINE_MONITOR_FOLLOW_POLL_MS, logLimit: ENGINE_MONITOR_FOLLOW_LOG_LIMIT }
    : { intervalMs: ENGINE_MONITOR_POLL_MS, logLimit: ENGINE_MONITOR_LOG_LIMIT };
}

/**
 * Whether a scrolled log is at its end (within a few pixels): following keeps it there, and a user
 * who scrolls up pauses following until they scroll back down.
 */
export function isScrolledToEnd(box: { scrollTop: number; scrollHeight: number; clientHeight: number }, slack = 24): boolean {
  return box.scrollHeight - box.scrollTop - box.clientHeight <= slack;
}

/** A log line for the Engine page; with `stats`, request entries as their stats line. */
export function logLineText(entry: OrvletEngineLogEntry, stats: boolean): string {
  if (stats && entry.event === "request") {
    return `${formatEngineLogTime(entry.time)} ${entry.level} ${entry.event} ${engineRequestStatsText(entry)}`;
  }
  return logEntryText(entry);
}

/** One client row of Share on the local network: "192.168.1.30 · 12 requests · 1 refused · 2 open". */
export function lanClientText(client: OrvletEngineLanClient, nowSeconds: number): string {
  const parts = [
    client.address,
    `${client.requests} ${client.requests === 1 ? "request" : "requests"}`,
    client.refused ? `${client.refused} refused` : undefined,
    client.active ? `${client.active} open` : undefined,
    client.limitedUntil && client.limitedUntil > nowSeconds
      ? `refused for ${Math.ceil((client.limitedUntil - nowSeconds) / 60)} min (too many wrong keys)`
      : undefined,
  ];
  return parts.filter(Boolean).join(" · ");
}

/** "Using port 47833 (47832 was in use)" when the engine chose another port. */
export function lanPortNote(status: OrvletEngineLanStatus): string | null {
  if (!status.enabled || !status.port || !status.preferredPort || status.port === status.preferredPort) return null;
  return `Using port ${status.port} (${status.preferredPort} was in use).`;
}

/** DNS-SD `kDNSServiceErr_PolicyDenied`: macOS has not allowed Orvlet on the local network. */
export const BONJOUR_POLICY_DENIED = -65_570;

/**
 * Why other devices cannot find a running share with Bonjour, or null when nothing failed
 * (specs/orvlet-engine-lan-sharing.md, "Registration results").
 */
export function lanAdvertiseNote(status: OrvletEngineLanStatus): string | null {
  const errors = status.enabled ? (status.advertiseErrors ?? []) : [];
  if (errors.length === 0) return null;
  if (errors.some((error) => error.code === BONJOUR_POLICY_DENIED)) {
    return "macOS has not allowed Orvlet on the local network, so other devices cannot find this share with Bonjour. Allow Orvlet in System Settings → Privacy & Security → Local Network. Devices that know the address and port can still connect.";
  }
  return `Bonjour could not advertise this share (DNS-SD error ${errors[0]!.code}). Devices that know the address and port can still connect.`;
}

/**
 * Polling runs only while the Engine tab is shown, the window is visible and the last read did not
 * fail (a failure waits for Retry; nothing retries by itself).
 */
export function shouldPollEngineMonitor(input: { tabActive: boolean; documentVisible: boolean; failed: boolean }): boolean {
  return input.tabActive && input.documentVisible && !input.failed;
}

export function formatRate(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} tok/s`;
}

export function formatMilliseconds(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return value >= 1_000 ? `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)} s` : `${Math.round(value)} ms`;
}

export function formatPercent(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return "—";
  return `${Math.round(ratio * 100)}%`;
}

/** The generation rates of recent requests, oldest first, for the sparkline. */
export function rateSeries(recent: readonly OrvletEngineRequestSummary[], limit = 40): number[] {
  return recent
    .map((entry) => entry.generationTokensPerSecond)
    .filter((rate): rate is number => typeof rate === "number" && Number.isFinite(rate))
    .slice(-limit);
}

function medianOf(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * Measured throughput cost of batch-invariant MLX mode (row 1691) from recent requests, or active
 * status when the loaded model runs batch-invariant.
 */
export function batchInvariantCostText(
  recent: readonly OrvletEngineRequestSummary[],
  batchInvariantActive?: boolean | null,
): string | null {
  const invariantRates: number[] = [];
  const ordinaryRates: number[] = [];
  for (const entry of recent) {
    const rate = entry.generationTokensPerSecond;
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) continue;
    if (entry.batchInvariant) invariantRates.push(rate);
    else ordinaryRates.push(rate);
  }
  const invariantMedian = medianOf(invariantRates);
  const ordinaryMedian = medianOf(ordinaryRates);
  if (invariantMedian !== undefined && ordinaryMedian !== undefined) {
    const deltaPct = Math.round(((invariantMedian - ordinaryMedian) / ordinaryMedian) * 100);
    const sign = deltaPct > 0 ? `+${deltaPct}%` : `${deltaPct}%`;
    return `Batch-invariant: ${formatRate(invariantMedian)} vs ${formatRate(ordinaryMedian)} ordinary (${sign})`;
  }
  if (invariantMedian !== undefined) {
    return `Batch-invariant: ${formatRate(invariantMedian)} median`;
  }
  return batchInvariantActive ? "Batch-invariant results active" : null;
}

/** SVG polyline points for a sparkline in a `width` × `height` box; zero at the bottom. */
export function sparklinePoints(values: readonly number[], width: number, height: number, inset = 2): string {
  if (values.length === 0) return "";
  const max = Math.max(...values, 1);
  const step = values.length > 1 ? (width - inset * 2) / (values.length - 1) : 0;
  return values
    .map((value, index) => {
      const x = values.length > 1 ? inset + index * step : width / 2;
      const y = height - inset - (Math.max(0, value) / max) * (height - inset * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

export type MemorySegmentKey = "weights" | "kv" | "engine" | "other" | "free";

export interface MemorySegment {
  readonly key: MemorySegmentKey;
  readonly label: string;
  readonly bytes: number;
  /** Share of physical memory, 0–1. */
  readonly share: number;
}

/**
 * The memory bar: the loaded model's weights, its KV cache, the rest of the engine's footprint,
 * other apps and macOS, and memory macOS can hand out, against physical memory. Parts that are
 * not measured are left out rather than guessed; the segments never add up to more than 100%.
 */
export function memorySegments(snapshot: OrvletEngineMonitorSnapshot): MemorySegment[] {
  const physical = snapshot.system.physicalBytes || snapshot.status?.memory.physicalBytes || 0;
  if (physical <= 0) return [];
  const weights = snapshot.status?.model?.weightsBytes ?? 0;
  const kv = snapshot.status?.memory.kvCacheBytes ?? 0;
  const footprint = snapshot.status?.memory.processFootprintBytes ?? 0;
  const engineRest = Math.max(0, footprint - weights - kv);
  const available = snapshot.system.availableBytes ?? undefined;
  const engineTotal = weights + kv + engineRest;
  const other = available !== undefined ? Math.max(0, physical - available - engineTotal) : undefined;
  const raw: Array<[MemorySegmentKey, string, number | undefined]> = [
    ["weights", "Model weights", weights],
    ["kv", "KV cache", kv],
    ["engine", "Other engine memory", engineRest],
    ["other", "Other apps and macOS", other],
    ["free", "Available", available],
  ];
  let remaining = physical;
  const segments: MemorySegment[] = [];
  for (const [key, label, bytes] of raw) {
    if (bytes === undefined || bytes <= 0) continue;
    const kept = Math.min(bytes, remaining);
    remaining -= kept;
    segments.push({ key, label, bytes: kept, share: kept / physical });
  }
  return segments;
}

export function memorySegmentText(segment: MemorySegment): string {
  return `${segment.label}: ${formatBytes(segment.bytes)} (${formatPercent(segment.share)})`;
}

export type PressureTone = "green" | "amber" | "red";

export function pressureLabel(level: number | undefined): { label: string; tone: PressureTone } {
  if (level === 2) return { label: "Critical memory pressure", tone: "red" };
  if (level === 1) return { label: "Memory pressure warning", tone: "amber" };
  return { label: "Normal memory pressure", tone: "green" };
}

export type LogLevelFilter = "all" | "warn" | "error";

const LEVEL_RANK: Record<OrvletEngineLogEntry["level"], number> = { debug: 0, info: 1, warn: 2, error: 3 };

/** Memory bar fills (theme tokens; specs/orvlet-engine.md, "Engine page"). */
export const MEMORY_SEGMENT_FILL: Record<MemorySegmentKey, string> = {
  weights: "bg-primary",
  kv: "bg-icon-blue",
  engine: "bg-foreground-subtle",
  other: "bg-foreground-subtlest",
  // Available memory is the empty part of the bar: an outline keeps it visible on light cards too.
  free: "bg-surface-hover ring-1 ring-inset ring-border",
};

/** Legend swatches: the same tokens, with an outlined swatch for available memory. */
export const MEMORY_SEGMENT_SWATCH: Record<MemorySegmentKey, string> = {
  ...MEMORY_SEGMENT_FILL,
  free: "border border-foreground-subtle bg-transparent",
};

/** Log entries at or above the level whose event or field values contain the text (case-insensitive). */
export function filterLogEntries(
  entries: readonly OrvletEngineLogEntry[],
  level: LogLevelFilter,
  text: string,
): OrvletEngineLogEntry[] {
  const minimum = level === "error" ? 3 : level === "warn" ? 2 : 0;
  const needle = text.trim().toLowerCase();
  return entries.filter((entry) => {
    if (LEVEL_RANK[entry.level] < minimum) return false;
    if (!needle) return true;
    return logEntryText(entry).toLowerCase().includes(needle);
  });
}

/**
 * A log entry's time in local time, formatted like the Recent requests table's times
 * (`toLocaleTimeString`). The engine writes ISO 8601 times in UTC; an unreadable time is shown as
 * written.
 */
export function formatEngineLogTime(time: string): string {
  const instant = Date.parse(time);
  return Number.isFinite(instant) ? new Date(instant).toLocaleTimeString() : time;
}

/** One log entry as a line: "<local time> info request route=/v1/chat/completions status=200 …". */
export function logEntryText(entry: OrvletEngineLogEntry): string {
  const time = formatEngineLogTime(entry.time);
  const fields = Object.entries(entry.fields)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(" ");
  return `${time} ${entry.level} ${entry.event}${fields ? ` ${fields}` : ""}`;
}

/** The newest requests first, at most `limit`. */
export function recentRequests(
  recent: readonly OrvletEngineRequestSummary[],
  limit = 25,
): OrvletEngineRequestSummary[] {
  return [...recent].reverse().slice(0, limit);
}

export function requestTokensText(entry: OrvletEngineRequestSummary): string {
  if (entry.promptTokens === undefined || entry.promptTokens === null) return "—";
  const cached = entry.cachedPromptTokens ? ` (${entry.cachedPromptTokens} cached)` : "";
  const output = entry.outputTokens !== undefined && entry.outputTokens !== null ? ` → ${entry.outputTokens}` : "";
  return `${entry.promptTokens}${cached}${output}${contextShiftText(entry)}`;
}

/** " · context trimmed: 1 shift (255 dropped), 510 prompt tokens cut" (specs/orvlet-engine-context-shift.md). */
export function contextShiftText(entry: Pick<OrvletEngineRequestSummary, "contextShifts" | "discardedTokens" | "truncatedPromptTokens">): string {
  const parts: string[] = [];
  if (entry.contextShifts) parts.push(`${entry.contextShifts} shift${entry.contextShifts === 1 ? "" : "s"}${entry.discardedTokens ? ` (${entry.discardedTokens} dropped)` : ""}`);
  if (entry.truncatedPromptTokens) parts.push(`${entry.truncatedPromptTokens} prompt tokens cut`);
  return parts.length > 0 ? ` · context trimmed: ${parts.join(", ")}` : "";
}
