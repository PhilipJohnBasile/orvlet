/** Local, user-initiated OTLP/JSON task trace export (specs/task-run-trace-export.md). */
import { redactSecretText, withoutPrivateShellRows } from "@orvlet/shared";
import type { SessionDebugSnapshot } from "@orvlet/shared";
import type {
  ConversationRow,
  ToolCallRow,
  TurnHeaderRow,
} from "@orvlet/shared/orvlet-protocol-v4";

type TraceValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number };

interface TraceAttribute {
  key: string;
  value: TraceValue;
}

interface TraceStatus {
  code: 0 | 1 | 2;
}

interface TraceSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: 1;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: TraceAttribute[];
  status: TraceStatus;
}

export interface TaskRunTraceCoverage {
  status: "complete" | "partial" | "unknown";
  turnSpansExpected: number;
  turnSpansObserved: number;
  turnSpansMissing: number;
  modelRequestSpansExpected: number | null;
  modelRequestSpansObserved: number;
  modelRequestSpansMissing: number | null;
  modelRequestDebugAvailable: boolean;
  modelRequestRoundsSkipped: number;
  toolSpansExpected: number;
  toolSpansObserved: number;
  toolSpansMissing: number;
}

export interface TaskRunTraceExport {
  text: string;
  fileName: string;
  coverage: TaskRunTraceCoverage;
  redactions: number;
}

export interface TaskRunTraceExportOptions {
  rows: readonly ConversationRow[];
  debug: SessionDebugSnapshot | null;
  /** Injectable only to make fixture output stable; production uses Web Crypto. */
  randomBytes?: (length: number) => Uint8Array;
}

interface OtlpJsonTrace {
  resourceSpans: Array<{
    resource: { attributes: TraceAttribute[] };
    scopeSpans: Array<{
      scope: { name: string; version: string };
      spans: TraceSpan[];
    }>;
  }>;
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomId(bytes: number, randomBytes: (length: number) => Uint8Array): string {
  const value = randomBytes(bytes);
  if (value.length !== bytes) throw new Error("Invalid trace ID generator result");
  if (value.every((byte) => byte === 0)) value[value.length - 1] = 1;
  return hex(value);
}

function secureRandomBytes(length: number): Uint8Array {
  if (typeof globalThis.crypto?.getRandomValues !== "function") {
    throw new Error("Secure random IDs are unavailable");
  }
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

function stringAttribute(key: string, value: string): TraceAttribute {
  return { key, value: { stringValue: redactSecretText(value) } };
}

function integerAttribute(key: string, value: number): TraceAttribute {
  return { key, value: { intValue: String(Math.trunc(value)) } };
}

function booleanAttribute(key: string, value: boolean): TraceAttribute {
  return { key, value: { boolValue: value } };
}

function durationAttribute(key: string, value: number | undefined): TraceAttribute[] {
  return value !== undefined && Number.isFinite(value) && value >= 0
    ? [{ key, value: { doubleValue: value } }]
    : [];
}

/** Convert observed epoch milliseconds to OTLP's decimal-string nanoseconds without large-number multiplication. */
function unixNanos(milliseconds: number): string | null {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return null;
  const seconds = Math.floor(milliseconds / 1_000);
  if (!Number.isSafeInteger(seconds)) return null;
  const nanosWithinSecond = Math.round((milliseconds - seconds * 1_000) * 1_000_000);
  const total = BigInt(seconds) * 1_000_000_000n + BigInt(nanosWithinSecond);
  return total >= 0n ? total.toString() : null;
}

function timeRange(startMs: number, endMs: number): { start: string; end: string } | null {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  const start = unixNanos(startMs);
  const end = unixNanos(endMs);
  return start !== null && end !== null ? { start, end } : null;
}

function countRedactionMarkers(text: string): number {
  return ["[REDACTED]", "[USER_PATH]", "[EMAIL]"].reduce((total, marker) => {
    let count = 0;
    let index = text.indexOf(marker);
    while (index >= 0) {
      count += 1;
      index = text.indexOf(marker, index + marker.length);
    }
    return total + count;
  }, 0);
}

function observedTurnEnd(turn: TurnHeaderRow): number | undefined {
  const end = turn.endedAt ?? turn.recordedEndedAt;
  return typeof end === "number" && Number.isFinite(end) ? end : undefined;
}

function turnStatus(turn: TurnHeaderRow): TraceStatus {
  return { code: turn.state === "failed" ? 2 : turn.state === "completedSuccess" ? 1 : 0 };
}

function toolStatus(tool: ToolCallRow): TraceStatus {
  if (tool.status === "success") return { code: 1 };
  if (tool.status === "error" || tool.status === "cancelled") return { code: 2 };
  return { code: 0 };
}

function resourceAttributes(coverage: TaskRunTraceCoverage): TraceAttribute[] {
  const attributes = [
    stringAttribute("service.name", "Orvlet"),
    stringAttribute("orvlet.trace.coverage.status", coverage.status),
    integerAttribute("orvlet.trace.coverage.turn_spans_expected", coverage.turnSpansExpected),
    integerAttribute("orvlet.trace.coverage.turn_spans_observed", coverage.turnSpansObserved),
    integerAttribute("orvlet.trace.coverage.turn_spans_missing", coverage.turnSpansMissing),
    integerAttribute(
      "orvlet.trace.coverage.model_request_spans_observed",
      coverage.modelRequestSpansObserved,
    ),
    integerAttribute(
      "orvlet.trace.coverage.model_request_rounds_skipped",
      coverage.modelRequestRoundsSkipped,
    ),
    booleanAttribute(
      "orvlet.trace.coverage.model_request_debug_available",
      coverage.modelRequestDebugAvailable,
    ),
    integerAttribute("orvlet.trace.coverage.tool_spans_expected", coverage.toolSpansExpected),
    integerAttribute("orvlet.trace.coverage.tool_spans_observed", coverage.toolSpansObserved),
    integerAttribute("orvlet.trace.coverage.tool_spans_missing", coverage.toolSpansMissing),
  ];
  if (coverage.modelRequestSpansExpected !== null) {
    attributes.push(
      integerAttribute(
        "orvlet.trace.coverage.model_request_spans_expected",
        coverage.modelRequestSpansExpected,
      ),
    );
  } else {
    attributes.push(
      stringAttribute("orvlet.trace.coverage.model_request_spans_expected", "unknown"),
    );
  }
  if (coverage.modelRequestSpansMissing !== null) {
    attributes.push(
      integerAttribute(
        "orvlet.trace.coverage.model_request_spans_missing",
        coverage.modelRequestSpansMissing,
      ),
    );
  } else {
    attributes.push(
      stringAttribute("orvlet.trace.coverage.model_request_spans_missing", "unknown"),
    );
  }
  return attributes;
}

function calculateCoverage(input: {
  turnSpansExpected: number;
  turnSpansObserved: number;
  expectedModelRequests: number | null;
  observedModelRequests: number;
  debugAvailable: boolean;
  skippedRequestRounds: number;
  toolSpansExpected: number;
  toolSpansObserved: number;
}): TaskRunTraceCoverage {
  const turnSpansMissing = input.turnSpansExpected - input.turnSpansObserved;
  const toolSpansMissing = input.toolSpansExpected - input.toolSpansObserved;
  const modelRequestSpansMissing =
    input.expectedModelRequests === null || !input.debugAvailable
      ? null
      : Math.max(0, input.expectedModelRequests - input.observedModelRequests);
  const requestCoverage =
    !input.debugAvailable || input.expectedModelRequests === null
      ? "unknown"
      : input.expectedModelRequests === input.observedModelRequests &&
          input.skippedRequestRounds === 0
        ? "complete"
        : "partial";
  const status =
    turnSpansMissing > 0 || toolSpansMissing > 0 || requestCoverage === "partial"
      ? "partial"
      : requestCoverage === "unknown"
        ? "unknown"
        : "complete";
  return {
    status,
    turnSpansExpected: input.turnSpansExpected,
    turnSpansObserved: input.turnSpansObserved,
    turnSpansMissing,
    modelRequestSpansExpected: input.expectedModelRequests,
    modelRequestSpansObserved: input.observedModelRequests,
    modelRequestSpansMissing,
    modelRequestDebugAvailable: input.debugAvailable,
    modelRequestRoundsSkipped: input.skippedRequestRounds,
    toolSpansExpected: input.toolSpansExpected,
    toolSpansObserved: input.toolSpansObserved,
    toolSpansMissing,
  };
}

/** Build a privacy-bounded, read-only trace from persisted task rows and available runtime observations. */
export function buildTaskRunTraceExport(
  input: TaskRunTraceExportOptions,
  exportedAt = new Date(),
): TaskRunTraceExport {
  const randomBytes = input.randomBytes ?? secureRandomBytes;
  const traceId = randomId(16, randomBytes);
  const visibleRows = withoutPrivateShellRows(input.rows);
  const turns = visibleRows.filter((row): row is TurnHeaderRow => row.kind === "turnHeader");
  const tools = visibleRows.filter((row): row is ToolCallRow => row.kind === "toolCall");
  const turnSpanByTurnId = new Map<string, string>();
  const spans: TraceSpan[] = [];
  let turnSpansObserved = 0;
  let toolSpansObserved = 0;

  for (const turn of turns) {
    const end = observedTurnEnd(turn);
    const range =
      typeof turn.startedAt === "number" && typeof end === "number"
        ? timeRange(turn.startedAt, end)
        : null;
    if (!range) continue;
    const spanId = randomId(8, randomBytes);
    turnSpanByTurnId.set(turn.turnId, spanId);
    turnSpansObserved += 1;
    spans.push({
      traceId,
      spanId,
      name: "Orvlet task turn",
      kind: 1,
      startTimeUnixNano: range.start,
      endTimeUnixNano: range.end,
      attributes: [
        stringAttribute("orvlet.span.type", "turn"),
        stringAttribute("orvlet.turn.state", turn.state),
      ],
      status: turnStatus(turn),
    });
  }

  const seenRequests = new Set<string>();
  let modelRequestSpansObserved = 0;
  let modelRequestRoundsSkipped = 0;
  for (const round of input.debug?.rounds ?? []) {
    const requestKey = `${round.turnId ?? ""}\u0000${round.requestId}`;
    if (seenRequests.has(requestKey)) {
      modelRequestRoundsSkipped += 1;
      continue;
    }
    seenRequests.add(requestKey);
    const parentSpanId = round.turnId ? turnSpanByTurnId.get(round.turnId) : undefined;
    const duration = round.timing?.durationMs;
    const end = round.recordedAt;
    const start =
      typeof duration === "number" && Number.isFinite(duration) && duration >= 0
        ? end - duration
        : Number.NaN;
    const range = parentSpanId ? timeRange(start, end) : null;
    if (!range || !parentSpanId) {
      modelRequestRoundsSkipped += 1;
      continue;
    }
    modelRequestSpansObserved += 1;
    const attributes = [
      stringAttribute("orvlet.span.type", "model_request"),
      integerAttribute("orvlet.request.index", round.requestIndex),
      ...durationAttribute("orvlet.request.duration_ms", duration),
      ...durationAttribute("orvlet.request.admission_wait_ms", round.timing?.admissionWaitMs),
      ...durationAttribute("orvlet.request.first_event_ms", round.timing?.firstEventMs),
      ...durationAttribute("orvlet.request.first_content_ms", round.timing?.firstContentMs),
    ];
    spans.push({
      traceId,
      spanId: randomId(8, randomBytes),
      parentSpanId,
      name: "Orvlet model request",
      kind: 1,
      startTimeUnixNano: range.start,
      endTimeUnixNano: range.end,
      attributes,
      status: { code: 1 },
    });
  }

  for (const tool of tools) {
    const parentSpanId = turnSpanByTurnId.get(tool.turnId);
    const range =
      typeof tool.startedAt === "number" && typeof tool.endedAt === "number"
        ? timeRange(tool.startedAt, tool.endedAt)
        : null;
    if (!range || !parentSpanId) continue;
    toolSpansObserved += 1;
    const safeName = redactSecretText(tool.toolName)
      .replace(/\p{Cc}/gu, " ")
      .slice(0, 120);
    spans.push({
      traceId,
      spanId: randomId(8, randomBytes),
      parentSpanId,
      name: safeName ? `Orvlet tool ${safeName}` : "Orvlet tool call",
      kind: 1,
      startTimeUnixNano: range.start,
      endTimeUnixNano: range.end,
      attributes: [
        stringAttribute("orvlet.span.type", "tool_call"),
        stringAttribute("orvlet.tool.name", safeName),
        stringAttribute("orvlet.tool.status", tool.status),
      ],
      status: toolStatus(tool),
    });
  }

  const expectedModelRequests = turns.every(
    (turn) => typeof turn.performance?.modelRequestCount === "number",
  )
    ? turns.reduce((total, turn) => total + (turn.performance?.modelRequestCount ?? 0), 0)
    : null;
  const coverage = calculateCoverage({
    turnSpansExpected: turns.length,
    turnSpansObserved,
    expectedModelRequests,
    observedModelRequests: modelRequestSpansObserved,
    debugAvailable: input.debug !== null,
    skippedRequestRounds: modelRequestRoundsSkipped,
    toolSpansExpected: tools.length,
    toolSpansObserved,
  });
  const trace: OtlpJsonTrace = {
    resourceSpans: [
      {
        resource: { attributes: resourceAttributes(coverage) },
        scopeSpans: [
          {
            scope: { name: "orvlet.task-run-trace", version: "1" },
            spans,
          },
        ],
      },
    ],
  };
  const date = Number.isFinite(exportedAt.getTime())
    ? exportedAt.toISOString().slice(0, 10)
    : "undated";
  const text = `${JSON.stringify(trace, null, 2)}\n`;
  return {
    text,
    fileName: `Orvlet-task-run-${date}.otlp.json`,
    coverage,
    redactions: countRedactionMarkers(text),
  };
}

/** Plain-language preview copy kept in English as the only shipped interface language. */
export function taskRunTraceCoverageText(coverage: TaskRunTraceCoverage): string {
  const requestText = !coverage.modelRequestDebugAvailable
    ? coverage.modelRequestSpansExpected === null
      ? "Model request count and observed timing are unknown"
      : `${coverage.modelRequestSpansExpected} model request span${coverage.modelRequestSpansExpected === 1 ? "" : "s"} expected; observed timing is unavailable`
    : coverage.modelRequestSpansExpected === null
      ? `${coverage.modelRequestSpansObserved} model request spans observed; expected count unknown`
      : `${coverage.modelRequestSpansObserved} of ${coverage.modelRequestSpansExpected} model request spans observed`;
  const debugText = coverage.modelRequestDebugAvailable
    ? "request debug available"
    : "request debug unavailable";
  const missing = [
    coverage.turnSpansMissing > 0 ? `${coverage.turnSpansMissing} turn spans missing times` : "",
    coverage.modelRequestSpansMissing !== null && coverage.modelRequestSpansMissing > 0
      ? `${coverage.modelRequestSpansMissing} model request spans missing`
      : "",
    coverage.toolSpansMissing > 0
      ? `${coverage.toolSpansMissing} tool spans missing times or turn links`
      : "",
    coverage.modelRequestRoundsSkipped > 0
      ? `${coverage.modelRequestRoundsSkipped} request rounds lacked timing or a turn`
      : "",
  ]
    .filter(Boolean)
    .join("; ");
  return `Coverage: ${coverage.status}. ${requestText}; ${debugText}.${missing ? ` ${missing}.` : ""}`;
}
