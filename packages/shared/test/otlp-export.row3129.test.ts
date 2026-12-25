// Row 3129: pure helpers of the optional user-owned OTLP/HTTP export
// (specs/task-run-trace-export.md, "Optional OTLP HTTP export"). Run with:
// pnpm exec tsx --test packages/shared/test/otlp-export.row3129.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { AppUsageSnapshot } from "../src/usage-stats.js";
import {
  DEFAULT_OTLP_EXPORT_SETTINGS,
  buildEmptyOtlpExportBody,
  buildOtlpDiagnosticsMetrics,
  buildOtlpDiagnosticsTrace,
  normalizeOtlpEndpointUrl,
  otlpExportCredentialKey,
  otlpExportSettingsUpdateSchema,
  parseOtlpExportSettingsText,
  serializeOtlpExportSettings,
} from "../src/otlp-export.js";

const SECRET = "sk-abcdefghijklmnopqrstuvwxyz012345";
const TITLE = "Private customer merger";
const DIRECTORY = "/Users/alice/private-project";
const TOOL = "Authorization: Bearer abcdefghijklmnopqrstuvwxyz";

function usage(): AppUsageSnapshot {
  return {
    range: "30d",
    generatedAt: Date.UTC(2026, 10, 6, 12),
    timeZone: "Europe/London",
    source: "agent-db",
    summary: {
      totalTokens: 1234,
      inputTokens: 1000,
      outputTokens: 200,
      reasoningTokens: 20,
      cacheCreationTokens: 10,
      cacheReadTokens: 4,
      cacheHitRate: 0.25,
      totalSessions: 3,
      totalTurns: 7,
      toolCallCount: 11,
      toolErrorRate: 0.1,
      modelErrorRate: 0.05,
      avgTimeToFirstTokenMs: 120,
      avgTurnDurationMs: 1_000,
      activeDays: 2,
      currentStreakDays: 1,
      longestSessionMs: 5_000,
      longestStreakDays: 2,
      peakDayTokens: 700,
      favoriteModel: { modelId: SECRET, totalTokens: 1234, share: 1 },
      costUsd: 0.12,
      unpricedTokens: 0,
    },
    heatmap: {
      startDate: "2026-10-08",
      endDate: "2026-11-06",
      maxTokens: 700,
      weeks: [
        {
          weekIndex: 0,
          days: [
            {
              date: "2026-10-08",
              level: 1,
              totalTokens: 700,
              turnCount: 4,
              toolCallCount: 5,
            },
          ],
        },
      ],
    },
    dailyModelUsage: [{ date: "2026-10-08", models: [{ modelId: SECRET, totalTokens: 700 }] }],
    models: [
      {
        modelId: SECRET,
        providerId: "user-provider",
        totalTokens: 1234,
        inputTokens: 1000,
        outputTokens: 200,
        requestCount: 6,
        share: 1,
        costUsd: 0.12,
      },
    ],
    projects: [
      {
        directory: DIRECTORY,
        sessionCount: 3,
        totalTokens: 1234,
        costUsd: 0.12,
        unpricedTokens: 0,
      },
    ],
    tools: [
      {
        toolName: TOOL,
        callCount: 11,
        errorCount: 1,
        errorRate: 0.1,
        avgDurationMs: 90,
      },
    ],
    topTasks: [
      {
        sessionId: "session-private-id",
        title: TITLE,
        directory: DIRECTORY,
        totalTokens: 1234,
        requestCount: 6,
        costUsd: 0.12,
        unpricedTokens: 0,
        lastActiveAt: Date.UTC(2026, 10, 6),
      },
    ],
  };
}

test("endpoints are normalized per signal and unsafe URLs are refused", () => {
  assert.deepEqual(normalizeOtlpEndpointUrl(" http://127.0.0.1:4318 ", "traces"), {
    ok: true,
    url: "http://127.0.0.1:4318/v1/traces",
  });
  assert.deepEqual(normalizeOtlpEndpointUrl("https://collector.example/otlp", "metrics"), {
    ok: false,
    problem: "Include /v1/metrics in the endpoint path.",
  });
  assert.deepEqual(
    normalizeOtlpEndpointUrl("https://collector.example/otlp/v1/metrics/", "metrics"),
    {
      ok: true,
      url: "https://collector.example/otlp/v1/metrics",
    },
  );
  assert.deepEqual(normalizeOtlpEndpointUrl("https://collector.example/v1/traces", "metrics"), {
    ok: false,
    problem: "This metrics endpoint cannot use the /v1/traces path.",
  });
  for (const bad of [
    "ftp://collector.example/v1/traces",
    "https://user:secret@collector.example/v1/traces",
    "https://collector.example/v1/traces?token=secret",
    "https://collector.example/v1/traces#fragment",
    "not a url",
  ]) {
    assert.equal(normalizeOtlpEndpointUrl(bad, "traces").ok, false, bad);
  }
});

test("the empty export is an OTLP body with no spans or metrics", () => {
  assert.deepEqual(JSON.parse(buildEmptyOtlpExportBody("traces")), { resourceSpans: [] });
  assert.deepEqual(JSON.parse(buildEmptyOtlpExportBody("metrics")), { resourceMetrics: [] });
});

test("settings are off by default and round-trip without header values", () => {
  assert.equal(DEFAULT_OTLP_EXPORT_SETTINGS.enabled, false);
  assert.deepEqual(DEFAULT_OTLP_EXPORT_SETTINGS.endpoints, []);
  const settings = {
    version: 1 as const,
    enabled: true,
    endpoints: [
      {
        id: "endpoint-1234",
        signal: "traces" as const,
        url: "http://127.0.0.1:4318/v1/traces",
        headers: ["Authorization"],
      },
    ],
  };
  assert.deepEqual(parseOtlpExportSettingsText(serializeOtlpExportSettings(settings)), {
    ok: true,
    settings,
  });
  assert.equal(
    parseOtlpExportSettingsText('{"version":2,"enabled":true,"endpoints":[]}').ok,
    false,
  );
  assert.equal(parseOtlpExportSettingsText("{}").ok, false);
  assert.equal(
    otlpExportCredentialKey("endpoint-1234", "Authorization"),
    "otlp-export:endpoint-1234:authorization",
  );
});

test("the update schema refuses unsafe header names and accepts saved-value omission", () => {
  const parsed = otlpExportSettingsUpdateSchema.parse({
    enabled: true,
    endpoints: [
      {
        signal: "traces",
        url: "http://127.0.0.1:4318",
        headers: [{ name: "Authorization" }],
      },
    ],
  });
  assert.equal(parsed.endpoints[0]?.headers[0]?.value, undefined);
  assert.throws(() =>
    otlpExportSettingsUpdateSchema.parse({
      enabled: true,
      endpoints: [
        {
          signal: "traces",
          url: "http://127.0.0.1:4318",
          headers: [{ name: "Content-Type", value: "text/plain" }],
        },
      ],
    }),
  );
  assert.throws(() =>
    otlpExportSettingsUpdateSchema.parse({
      enabled: true,
      endpoints: [
        {
          signal: "traces",
          url: "http://127.0.0.1:4318",
          headers: [{ name: "X-Test", value: "line\nbreak" }],
        },
      ],
    }),
  );
});

test("the trace carries aggregate counters and redacts model and tool strings", () => {
  const built = buildOtlpDiagnosticsTrace(
    usage(),
    {
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "0123456789abcdef",
    },
    new Date(Date.UTC(2026, 10, 6, 12)),
  );
  assert.equal(built.spanCount, 1);
  const body = JSON.parse(built.body) as {
    resourceSpans: Array<{
      resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> };
      scopeSpans: Array<{ spans: Array<{ name: string; attributes: Array<{ key: string }> }> }>;
    }>;
  };
  assert.equal(body.resourceSpans[0]?.resource.attributes[0]?.value.stringValue, "Orvlet");
  assert.equal(body.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.name, "Orvlet diagnostics");
  const keys = body.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes.map(
    (attribute) => attribute.key,
  );
  assert.ok(keys?.includes("orvlet.usage.turns"));
  assert.ok(keys?.includes("orvlet.usage.tool_calls"));
  const text = built.body;
  for (const privateValue of [SECRET, TITLE, DIRECTORY, TOOL, "session-private-id"]) {
    assert.equal(text.includes(privateValue), false, privateValue);
  }
  assert.equal(/"(?:projects|topTasks|dailyModelUsage|heatmap)"/u.test(text), false);
});

test("the metrics carry only aggregate usage and redact model and tool names", () => {
  const built = buildOtlpDiagnosticsMetrics(usage(), new Date(Date.UTC(2026, 10, 6, 12)));
  assert.ok(built.metricCount >= 5);
  const body = JSON.parse(built.body) as {
    resourceMetrics: Array<{
      scopeMetrics: Array<{
        metrics: Array<{
          name: string;
          sum?: {
            dataPoints: Array<{
              attributes?: Array<{ key: string; value: { stringValue?: string } }>;
            }>;
          };
          gauge?: { dataPoints: unknown[] };
        }>;
      }>;
    }>;
  };
  const metrics = body.resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? [];
  assert.ok(metrics.some((metric) => metric.name === "orvlet.usage.model.requests"));
  assert.ok(metrics.some((metric) => metric.name === "orvlet.usage.tool.calls"));
  const text = built.body;
  for (const privateValue of [
    SECRET,
    TITLE,
    DIRECTORY,
    TOOL,
    "session-private-id",
    "user-provider",
  ]) {
    assert.equal(text.includes(privateValue), false, privateValue);
  }
  assert.match(text, /\[REDACTED\]/u);
  assert.equal(/"(?:projects|topTasks|dailyModelUsage|heatmap)"/u.test(text), false);
});

test("the builder refuses malformed random IDs", () => {
  assert.throws(
    () =>
      buildOtlpDiagnosticsTrace(usage(), {
        traceId: "not-hex",
        spanId: "0123456789abcdef",
      }),
    /traceId must be 32 lowercase hexadecimal characters/u,
  );
});

test("e-mail addresses in model and tool names are redacted", () => {
  const snapshot = usage();
  const baseModel = snapshot.models[0]!;
  snapshot.models = [{ ...baseModel, modelId: "alice@example.com" }];
  snapshot.tools = [{ ...snapshot.tools[0]!, toolName: "owner@example.com" }];
  const built = buildOtlpDiagnosticsMetrics(snapshot, new Date(Date.UTC(2026, 10, 6, 12)));
  assert.equal(built.body.includes("alice@example.com"), false);
  assert.equal(built.body.includes("owner@example.com"), false);
  assert.match(built.body, /\[EMAIL\]/u);
});

test("this machine's host name is redacted from model and tool names", () => {
  const snapshot = usage();
  const baseModel = snapshot.models[0]!;
  snapshot.models = [{ ...baseModel, modelId: "alice-macbook-pro.local/qwen" }];
  snapshot.tools = [{ ...snapshot.tools[0]!, toolName: "alice-macbook-pro.local" }];
  const built = buildOtlpDiagnosticsMetrics(snapshot, new Date(Date.UTC(2026, 10, 6, 12)), {
    hostName: "Alice-MacBook-Pro.local",
  });
  assert.equal(built.body.includes("alice-macbook-pro"), false);
  assert.match(built.body, /\[HOSTNAME\]/u);
});

test("local model paths never appear in orvlet.model.id", () => {
  const snapshot = usage();
  const baseModel = snapshot.models[0]!;
  snapshot.models = [
    { ...baseModel, modelId: "/Volumes/Client/model.gguf" },
    { ...baseModel, modelId: "[USER_PATH]/client/model.gguf" },
    { ...baseModel, modelId: "C:\\models\\client\\model.gguf" },
  ];
  const built = buildOtlpDiagnosticsMetrics(snapshot, new Date(Date.UTC(2026, 10, 6, 12)));
  for (const privatePath of ["/Volumes/Client", "[USER_PATH]", "client/model.gguf", "C:\\models"]) {
    assert.equal(built.body.includes(privatePath), false, privatePath);
  }
  assert.match(built.body, /\[LOCAL_PATH\]/u);
});

test("a credential key can be bound to the endpoint origin", () => {
  assert.equal(
    otlpExportCredentialKey("endpoint-1234", "Authorization", "http://127.0.0.1:4318/v1/traces"),
    "otlp-export:endpoint-1234:http%3A%2F%2F127.0.0.1%3A4318:authorization",
  );
  assert.notEqual(
    otlpExportCredentialKey("endpoint-1234", "Authorization", "http://127.0.0.1:4318/v1/traces"),
    otlpExportCredentialKey(
      "endpoint-1234",
      "Authorization",
      "https://collector.example/v1/traces",
    ),
  );
});
