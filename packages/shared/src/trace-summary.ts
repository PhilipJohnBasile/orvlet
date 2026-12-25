/**
 * Summary of local OTLP/JSON trace files (row 3204; specs/task-run-trace-export.md): per-span-name
 * counts, durations and failures, so a user can see what a slow or failed task run spent its time on.
 * Pure: it reads text the caller already has; no network, nothing is retained.
 */

export interface TraceSpanSummary {
  name: string;
  count: number;
  failures: number;
  totalMs: number;
  maxMs: number;
  avgMs: number;
}

export interface TraceSummary {
  spanCount: number;
  traceCount: number;
  failureCount: number;
  /** Wall time from the earliest span start to the latest span end, in ms. */
  wallMs: number;
  /** Sorted by total time, longest first. */
  spans: TraceSpanSummary[];
  /** The ten slowest individual spans. */
  slowest: Array<{ name: string; durationMs: number; failed: boolean }>;
  /** Files or spans that could not be read, each with its reason. */
  problems: string[];
}

interface OtlpSpan {
  traceId?: unknown;
  name?: unknown;
  startTimeUnixNano?: unknown;
  endTimeUnixNano?: unknown;
  status?: { code?: unknown };
  attributes?: Array<{ key?: unknown; value?: { stringValue?: unknown } }>;
}

/** What choosing a trace file in Settings > Diagnostics returns (row 3204). */
export type TraceSummaryResult =
  | { status: "canceled" }
  | { status: "ok"; fileName: string; summary: TraceSummary }
  | { status: "failed"; problem: string };

const NANOS_PER_MS = 1_000_000n;

function nanos(value: unknown): bigint | undefined {
  if (typeof value === "string" && /^\d{1,24}$/u.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return undefined;
}

function failed(span: OtlpSpan): boolean {
  if (span.status?.code === 2 || span.status?.code === "STATUS_CODE_ERROR") return true;
  for (const attribute of span.attributes ?? []) {
    if (attribute.key === "orvlet.tool.status" || attribute.key === "orvlet.request.status" || attribute.key === "orvlet.turn.state") {
      const value = String(attribute.value?.stringValue ?? "").toLowerCase();
      if (value.includes("fail") || value.includes("error") || value === "denied" || value === "refused") return true;
    }
  }
  return false;
}

/** Summarizes OTLP/JSON texts (one per file). A file that is not an OTLP/JSON trace is reported, never guessed at. */
export function summarizeOtlpTraces(files: ReadonlyArray<{ label: string; text: string }>): TraceSummary {
  const byName = new Map<string, { count: number; failures: number; totalNs: bigint; maxNs: bigint }>();
  const traceIds = new Set<string>();
  const slowest: Array<{ name: string; ns: bigint; failed: boolean }> = [];
  const problems: string[] = [];
  let first: bigint | undefined;
  let last: bigint | undefined;
  let spanCount = 0;
  let failureCount = 0;
  for (const file of files) {
    let parsed: { resourceSpans?: unknown };
    try {
      parsed = JSON.parse(file.text) as { resourceSpans?: unknown };
    } catch {
      problems.push(`${file.label}: not valid JSON.`);
      continue;
    }
    if (!parsed || !Array.isArray(parsed.resourceSpans)) {
      problems.push(`${file.label}: not an OTLP/JSON trace (no resourceSpans).`);
      continue;
    }
    for (const resource of parsed.resourceSpans as Array<{ scopeSpans?: Array<{ spans?: OtlpSpan[] }> }>) {
      for (const scope of resource.scopeSpans ?? []) {
        for (const span of scope.spans ?? []) {
          const start = nanos(span.startTimeUnixNano);
          const end = nanos(span.endTimeUnixNano);
          if (typeof span.name !== "string" || start === undefined || end === undefined || end < start) {
            problems.push(`${file.label}: a span without a name or a valid start and end was skipped.`);
            continue;
          }
          const duration = end - start;
          const bad = failed(span);
          spanCount += 1;
          if (bad) failureCount += 1;
          if (typeof span.traceId === "string") traceIds.add(span.traceId);
          first = first === undefined || start < first ? start : first;
          last = last === undefined || end > last ? end : last;
          const entry = byName.get(span.name) ?? { count: 0, failures: 0, totalNs: 0n, maxNs: 0n };
          entry.count += 1;
          if (bad) entry.failures += 1;
          entry.totalNs += duration;
          if (duration > entry.maxNs) entry.maxNs = duration;
          byName.set(span.name, entry);
          slowest.push({ name: span.name, ns: duration, failed: bad });
        }
      }
    }
  }
  const toMs = (value: bigint) => Number(value) / Number(NANOS_PER_MS);
  const spans = [...byName.entries()]
    .map(([name, entry]) => ({
      name,
      count: entry.count,
      failures: entry.failures,
      totalMs: toMs(entry.totalNs),
      maxMs: toMs(entry.maxNs),
      avgMs: toMs(entry.totalNs) / entry.count,
    }))
    .sort((a, b) => b.totalMs - a.totalMs || a.name.localeCompare(b.name));
  slowest.sort((a, b) => (b.ns > a.ns ? 1 : b.ns < a.ns ? -1 : 0));
  return {
    spanCount,
    traceCount: traceIds.size,
    failureCount,
    wallMs: first !== undefined && last !== undefined ? toMs(last - first) : 0,
    spans,
    slowest: slowest.slice(0, 10).map((item) => ({ name: item.name, durationMs: toMs(item.ns), failed: item.failed })),
    problems,
  };
}

function formatMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(ms < 10 ? 1 : 0)} ms`;
}

/** The text `orvlet trace summary` prints. */
export function formatTraceSummary(summary: TraceSummary): string {
  const lines = [
    `Spans: ${summary.spanCount} in ${summary.traceCount} trace${summary.traceCount === 1 ? "" : "s"}; failures: ${summary.failureCount}; wall time: ${formatMs(summary.wallMs)}`,
  ];
  if (summary.spans.length > 0) {
    lines.push("", "Span                                     Count  Failures     Total       Avg       Max");
    for (const span of summary.spans) {
      lines.push(
        `${span.name.slice(0, 40).padEnd(40)} ${String(span.count).padStart(5)}  ${String(span.failures).padStart(8)}  ${formatMs(span.totalMs).padStart(8)}  ${formatMs(span.avgMs).padStart(8)}  ${formatMs(span.maxMs).padStart(8)}`,
      );
    }
    lines.push("", "Slowest spans:");
    for (const item of summary.slowest) lines.push(`  ${formatMs(item.durationMs).padStart(8)}  ${item.name}${item.failed ? "  (failed)" : ""}`);
  }
  for (const problem of summary.problems) lines.push(`Problem: ${problem}`);
  return `${lines.join("\n")}\n`;
}
