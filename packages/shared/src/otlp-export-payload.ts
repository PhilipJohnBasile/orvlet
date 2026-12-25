// OTLP/JSON payload builders for the optional user-owned OTLP export (row 3129;
// specs/task-run-trace-export.md, "Optional OTLP HTTP export"). Pure: aggregate usage counters and
// redacted model/tool names only; no task titles, projects, session ids, messages or file paths.
import { redactSecretTextWithCount } from "./secret-text-redaction.js";
import type { AppUsageSnapshot } from "./usage-stats.js";

/** Host-side values the payload must hide, matching the support bundle's redaction. */
export interface OtlpExportRedactionOptions {
  /** This machine's host name; bounded mentions become `[HOSTNAME]`. */
  hostName?: string;
}

const HOSTNAME_REDACTION_MARKER = "[HOSTNAME]";
const LOCAL_PATH_REDACTION_MARKER = "[LOCAL_PATH]";
const LOCAL_PATH_PATTERN = /(^|[\s"'=(:,;])((?:[A-Za-z]:[\\/]|\\\\|\/|~[\\/])[^\s"'<>]*)/gu;
const USER_PATH_PATTERN = /\[USER_PATH\](?:[\\/][^\s"'<>]*)?/gu;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function hostPatterns(hostName: string | undefined): RegExp[] {
  const host = hostName?.trim() ?? "";
  return [...new Set([host, host.replace(/\.local$/iu, "")])]
    .filter((name) => name.length >= 3)
    .sort((left, right) => right.length - left.length)
    .map((name) => new RegExp(`(?<![A-Za-z0-9-])${escapeRegExp(name)}(?![A-Za-z0-9-])`, "giu"));
}

type OtlpAttributeValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean };
interface OtlpAttribute {
  key: string;
  value: OtlpAttributeValue;
}

/**
 * The support bundle's redaction plus this machine's host name and any local path. An absolute
 * path (`/Volumes/Client/model.gguf`, `[USER_PATH]/client/model.gguf`, `C:\models\…`) names a
 * local file, so it never leaves in a model or tool name.
 */
function safeText(value: string, max = 200, redaction: OtlpExportRedactionOptions = {}): string {
  let text = redactSecretTextWithCount(value, { emails: true }).text;
  for (const pattern of hostPatterns(redaction.hostName)) {
    text = text.replace(pattern, HOSTNAME_REDACTION_MARKER);
  }
  text = text.replace(
    LOCAL_PATH_PATTERN,
    (_match, prefix: string) => `${prefix}${LOCAL_PATH_REDACTION_MARKER}`,
  );
  text = text.replace(USER_PATH_PATTERN, LOCAL_PATH_REDACTION_MARKER);
  return text.replace(/\p{Cc}/gu, " ").slice(0, max);
}

function stringAttribute(
  key: string,
  value: string,
  redaction: OtlpExportRedactionOptions = {},
): OtlpAttribute {
  return { key, value: { stringValue: safeText(value, 200, redaction) } };
}

function intAttribute(key: string, value: number): OtlpAttribute {
  const safe = Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
  return { key, value: { intValue: String(safe) } };
}

function doubleAttribute(key: string, value: number): OtlpAttribute {
  const safe = Number.isFinite(value) ? value : 0;
  return { key, value: { doubleValue: safe } };
}

function unixNanos(at: Date): string {
  const milliseconds = at.getTime();
  const seconds = Math.floor(milliseconds / 1_000);
  const nanosWithinSecond = Math.round((milliseconds - seconds * 1_000) * 1_000_000);
  return (BigInt(seconds) * 1_000_000_000n + BigInt(nanosWithinSecond)).toString();
}

const RESOURCE_ATTRIBUTES = [stringAttribute("service.name", "Orvlet")];

export interface OtlpDiagnosticsTraceBuild {
  body: string;
  spanCount: number;
}

export interface OtlpDiagnosticsMetricsBuild {
  body: string;
  metricCount: number;
}

/** A caller-owned trace/span ID pair; the service supplies fresh random IDs. */
export interface OtlpDiagnosticsIds {
  traceId: string;
  spanId: string;
}

function assertOtlpId(value: string, length: number, label: string): string {
  if (!new RegExp(`^[0-9a-f]{${length}}$`, "u").test(value)) {
    throw new Error(`${label} must be ${length} lowercase hexadecimal characters.`);
  }
  return value;
}

/**
 * One diagnostic span with aggregate usage counters only. The support bundle's usage summary allows
 * these totals; task titles, project folders, session ids, messages and file paths never appear.
 */
export function buildOtlpDiagnosticsTrace(
  usage: AppUsageSnapshot,
  ids: OtlpDiagnosticsIds,
  now: Date = new Date(),
  redaction: OtlpExportRedactionOptions = {},
): OtlpDiagnosticsTraceBuild {
  const traceId = assertOtlpId(ids.traceId, 32, "traceId");
  const spanId = assertOtlpId(ids.spanId, 16, "spanId");
  const time = unixNanos(now);
  const summary = usage.summary;
  const attributes: OtlpAttribute[] = [
    stringAttribute("orvlet.span.type", "diagnostics", redaction),
    stringAttribute("orvlet.usage.range", usage.range, redaction),
    intAttribute("orvlet.usage.sessions", summary.totalSessions),
    intAttribute("orvlet.usage.turns", summary.totalTurns),
    intAttribute("orvlet.usage.tool_calls", summary.toolCallCount),
    intAttribute("orvlet.usage.tokens", summary.totalTokens),
    intAttribute("orvlet.usage.input_tokens", summary.inputTokens),
    intAttribute("orvlet.usage.output_tokens", summary.outputTokens),
    intAttribute("orvlet.usage.reasoning_tokens", summary.reasoningTokens),
    doubleAttribute("orvlet.usage.tool_error_rate", summary.toolErrorRate),
    doubleAttribute("orvlet.usage.model_error_rate", summary.modelErrorRate),
  ];
  const span = {
    traceId,
    spanId,
    name: "Orvlet diagnostics",
    kind: 1,
    startTimeUnixNano: time,
    endTimeUnixNano: time,
    attributes,
    status: { code: 1 },
  };
  const trace = {
    resourceSpans: [
      {
        resource: { attributes: RESOURCE_ATTRIBUTES },
        scopeSpans: [
          {
            scope: { name: "orvlet.diagnostics", version: "1" },
            spans: [span],
          },
        ],
      },
    ],
  };
  return { body: `${JSON.stringify(trace, null, 2)}\n`, spanCount: 1 };
}

interface OtlpNumberDataPoint {
  timeUnixNano: string;
  asInt?: string;
  asDouble?: number;
  attributes?: OtlpAttribute[];
}
interface OtlpGaugeMetric {
  name: string;
  unit: string;
  gauge: { dataPoints: OtlpNumberDataPoint[] };
}
interface OtlpSumMetric {
  name: string;
  unit: string;
  sum: { aggregationTemporality: 2; isMonotonic: true; dataPoints: OtlpNumberDataPoint[] };
}
type OtlpMetric = OtlpGaugeMetric | OtlpSumMetric;

function intPoint(time: string, value: number, attributes?: OtlpAttribute[]): OtlpNumberDataPoint {
  const safe = Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
  return { timeUnixNano: time, asInt: String(safe), ...(attributes?.length ? { attributes } : {}) };
}

function modelAttributes(modelId: string, redaction: OtlpExportRedactionOptions): OtlpAttribute[] {
  return [stringAttribute("orvlet.model.id", modelId, redaction)];
}

/** Aggregate usage metrics only: no task titles, projects, sessions, messages or file paths. */
export function buildOtlpDiagnosticsMetrics(
  usage: AppUsageSnapshot,
  now: Date = new Date(),
  redaction: OtlpExportRedactionOptions = {},
): OtlpDiagnosticsMetricsBuild {
  const time = unixNanos(now);
  const summary = usage.summary;
  const metrics: OtlpMetric[] = [
    {
      name: "orvlet.usage.sessions",
      unit: "1",
      gauge: { dataPoints: [intPoint(time, summary.totalSessions)] },
    },
    {
      name: "orvlet.usage.turns",
      unit: "1",
      gauge: { dataPoints: [intPoint(time, summary.totalTurns)] },
    },
    {
      name: "orvlet.usage.tool_calls",
      unit: "1",
      gauge: { dataPoints: [intPoint(time, summary.toolCallCount)] },
    },
    {
      name: "orvlet.usage.tokens",
      unit: "1",
      sum: {
        aggregationTemporality: 2,
        isMonotonic: true,
        dataPoints: [
          intPoint(time, summary.inputTokens, [stringAttribute("orvlet.token.type", "input")]),
          intPoint(time, summary.outputTokens, [stringAttribute("orvlet.token.type", "output")]),
          intPoint(time, summary.reasoningTokens, [
            stringAttribute("orvlet.token.type", "reasoning"),
          ]),
          intPoint(time, summary.cacheCreationTokens, [
            stringAttribute("orvlet.token.type", "cache_creation"),
          ]),
          intPoint(time, summary.cacheReadTokens, [
            stringAttribute("orvlet.token.type", "cache_read"),
          ]),
        ],
      },
    },
  ];
  const modelPoints: OtlpNumberDataPoint[] = [];
  const modelTokenPoints: OtlpNumberDataPoint[] = [];
  for (const model of usage.models) {
    if (!model.modelId || model.requestCount <= 0) continue;
    modelPoints.push(intPoint(time, model.requestCount, modelAttributes(model.modelId, redaction)));
    modelTokenPoints.push(
      intPoint(time, model.totalTokens, modelAttributes(model.modelId, redaction)),
    );
  }
  if (modelPoints.length > 0) {
    metrics.push({
      name: "orvlet.usage.model.requests",
      unit: "1",
      sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: modelPoints },
    });
    metrics.push({
      name: "orvlet.usage.model.tokens",
      unit: "1",
      sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: modelTokenPoints },
    });
  }
  const callPoints: OtlpNumberDataPoint[] = [];
  const errorPoints: OtlpNumberDataPoint[] = [];
  for (const tool of usage.tools) {
    if (tool.callCount <= 0) continue;
    const attributes = [stringAttribute("orvlet.tool.name", tool.toolName, redaction)];
    callPoints.push(intPoint(time, tool.callCount, attributes));
    errorPoints.push(intPoint(time, tool.errorCount, attributes));
  }
  if (callPoints.length > 0) {
    metrics.push({
      name: "orvlet.usage.tool.calls",
      unit: "1",
      sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: callPoints },
    });
    metrics.push({
      name: "orvlet.usage.tool.errors",
      unit: "1",
      sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: errorPoints },
    });
  }
  const payload = {
    resourceMetrics: [
      {
        resource: {
          attributes: [
            ...RESOURCE_ATTRIBUTES,
            stringAttribute("orvlet.usage.range", usage.range, redaction),
            stringAttribute("orvlet.usage.source", usage.source, redaction),
          ],
        },
        scopeMetrics: [
          {
            scope: { name: "orvlet.diagnostics", version: "1" },
            metrics,
          },
        ],
      },
    ],
  };
  return {
    body: `${JSON.stringify(payload, null, 2)}\n`,
    metricCount: metrics.reduce((total, metric) => total + dataPointsOf(metric).length, 0),
  };
}

function dataPointsOf(metric: OtlpMetric): OtlpNumberDataPoint[] {
  return "sum" in metric ? metric.sum.dataPoints : metric.gauge.dataPoints;
}
