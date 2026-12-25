// Row 3129: the Host-side optional OTLP/HTTP exporter
// (specs/task-run-trace-export.md, "Optional OTLP HTTP export"). Run with:
// pnpm exec tsx --test packages/services/test/otlpExport.row3129.test.ts
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AppUsageSnapshot } from "@orvlet/shared";
import { otlpExportCredentialKey } from "@orvlet/shared/otlp-export";
import { createRendererCredentialService } from "../src/credential/credentialService.js";
import { createOtlpExportAccess } from "../src/system/otlpExport.js";
import { createSystemService } from "../src/system/systemService.js";

const SECRET = "sk-abcdefghijklmnopqrstuvwxyz012345";
const HEADER_SECRET = "Bearer header-secret-value";
const TITLE = "Private customer merger";
const DIRECTORY = "/Users/alice/private-project";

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
    heatmap: { startDate: "2026-10-08", endDate: "2026-11-06", maxTokens: 700, weeks: [] },
    dailyModelUsage: [{ date: "2026-10-08", models: [{ modelId: SECRET, totalTokens: 700 }] }],
    models: [
      {
        modelId: SECRET,
        totalTokens: 1234,
        inputTokens: 1000,
        outputTokens: 200,
        requestCount: 6,
        share: 1,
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
      { toolName: "read_file", callCount: 11, errorCount: 1, errorRate: 0.1, avgDurationMs: 90 },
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

interface ReceivedRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function startServer(
  handler: (request: ReceivedRequest, response: import("node:http").ServerResponse) => void,
): Promise<{
  server: Server;
  url: string;
  requests: ReceivedRequest[];
  close: () => Promise<void>;
}> {
  const requests: ReceivedRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const received = {
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(received);
      handler(received, response);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("The test server did not bind a port.");
  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

function fakeCredentials() {
  const values = new Map<string, string>();
  return {
    values,
    store: {
      load: async (key: string) => values.get(key) ?? null,
      loadStored: async (key: string) => values.get(key) ?? null,
      save: async (key: string, value: string) => void values.set(key, value),
      delete: async (key: string) => void values.delete(key),
    },
  };
}

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-otlp-row3129-"));
  const credentials = fakeCredentials();
  const settingsPath = join(directory, "otlp-export.json");
  const service = createSystemService({
    otlpExport: {
      credentialStore: credentials.store,
      settingsPath,
      timeoutMs: 5_000,
    },
  });
  return {
    directory,
    credentials,
    settingsPath,
    service,
    close: () => rm(directory, { recursive: true, force: true }),
  };
}

test("export is off by default: opening and saving send nothing, and Test is refused while off", async () => {
  const context = await setup();
  const receiver = await startServer((_request, response) => response.writeHead(200).end());
  try {
    const view = await context.service.getOtlpExportSettings!();
    assert.equal(view.enabled, false);
    assert.deepEqual(view.endpoints, []);
    assert.equal(receiver.requests.length, 0);
    await assert.rejects(
      context.service.exportOtlpDiagnostics!({ usage: usage() }),
      /Turn on OTLP export before sending diagnostics/u,
    );

    const savedWhileOff = await context.service.saveOtlpExportSettings!({
      enabled: false,
      endpoints: [
        {
          signal: "traces",
          url: receiver.url,
          headers: [{ name: "Authorization", value: HEADER_SECRET }],
        },
      ],
    });
    assert.equal(savedWhileOff.enabled, false);
    assert.equal(receiver.requests.length, 0, "saving an endpoint sends nothing");
    const endpoint = savedWhileOff.endpoints[0]!;
    const testWhileOff = await context.service.testOtlpExportEndpoint!({
      endpointId: endpoint.id,
    });
    assert.equal(testWhileOff.status, "error");
    assert.match(testWhileOff.problem, /Turn on OTLP export before testing/u);
    assert.equal(receiver.requests.length, 0, "a disabled exporter makes no outbound request");

    await context.service.saveOtlpExportSettings!({
      enabled: true,
      endpoints: [
        {
          id: endpoint.id,
          signal: endpoint.signal,
          url: endpoint.url,
          headers: [{ name: "Authorization" }],
        },
      ],
    });
    assert.equal(receiver.requests.length, 0, "turning the switch on sends nothing");

    const missing = await context.service.testOtlpExportEndpoint!({
      endpointId: "missing-endpoint",
    });
    assert.equal(missing.status, "error");
    assert.equal(receiver.requests.length, 0, "no network without a Test or Send action");
  } finally {
    await receiver.close();
    await context.close();
  }
});

test("Test sends one empty export with the saved credential header and refuses redirects", async () => {
  const context = await setup();
  const redirectTarget = await startServer((_request, response) => response.writeHead(200).end());
  const receiver = await startServer((request, response) => {
    if (request.url.startsWith("/redirect/")) {
      response
        .writeHead(307, {
          location: `${redirectTarget.url}${request.url.replace("/redirect", "")}`,
        })
        .end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  try {
    const saved = await context.service.saveOtlpExportSettings!({
      enabled: true,
      endpoints: [
        {
          signal: "traces",
          url: receiver.url,
          headers: [{ name: "Authorization", value: HEADER_SECRET }],
        },
      ],
    });
    const endpoint = saved.endpoints[0]!;
    assert.equal(endpoint.url, `${receiver.url}/v1/traces`);
    assert.deepEqual(endpoint.headers, [{ name: "Authorization", hasValue: true }]);
    assert.equal(
      JSON.stringify(saved).includes(HEADER_SECRET),
      false,
      "the value never returns to the caller",
    );

    const settingsText = await readFile(context.settingsPath, "utf8");
    assert.equal(
      settingsText.includes(HEADER_SECRET),
      false,
      "the value never reaches the settings file",
    );
    const credentialKey = otlpExportCredentialKey(endpoint.id, "Authorization", endpoint.url);
    assert.equal(
      context.credentials.values.get(credentialKey),
      HEADER_SECRET,
      "the Host wrote the header value",
    );
    const rendererCredentials = createRendererCredentialService(context.credentials.store);
    const privateMessage = /private to the Host's OTLP exporter/u;
    await assert.rejects(rendererCredentials.load(credentialKey), privateMessage);
    await assert.rejects(rendererCredentials.save(credentialKey, "renderer-value"), privateMessage);
    await assert.rejects(rendererCredentials.delete(credentialKey), privateMessage);
    assert.equal(
      context.credentials.values.get(credentialKey),
      HEADER_SECRET,
      "the renderer changed nothing",
    );

    const result = await context.service.testOtlpExportEndpoint!({ endpointId: endpoint.id });
    assert.equal(result.status, "ok");
    assert.equal(receiver.requests.length, 1, "Test sends exactly one request");
    const sent = receiver.requests[0]!;
    assert.equal(sent.method, "POST");
    assert.equal(sent.url, "/v1/traces");
    assert.equal(sent.headers.authorization, HEADER_SECRET);
    assert.equal(sent.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(sent.body), { resourceSpans: [] });

    const redirecting = await context.service.saveOtlpExportSettings!({
      enabled: true,
      endpoints: [
        ...saved.endpoints.map((savedEndpoint) => ({
          id: savedEndpoint.id,
          signal: savedEndpoint.signal,
          url: savedEndpoint.url,
          headers: savedEndpoint.headers.map((header) => ({ name: header.name })),
        })),
        {
          signal: "traces",
          url: `${receiver.url}/redirect/v1/traces`,
          headers: [],
        },
      ],
    });
    const redirectEndpoint = redirecting.endpoints[1]!;
    const redirected = await context.service.testOtlpExportEndpoint!({
      endpointId: redirectEndpoint.id,
    });
    assert.equal(redirected.status, "error");
    assert.match(redirected.problem, /redirect/iu);
    assert.equal(redirectTarget.requests.length, 0, "a redirect target is never contacted");
  } finally {
    await receiver.close();
    await redirectTarget.close();
    await context.close();
  }
});

test("Send diagnostics sends one redacted trace and metrics set, one attempt per receiver", async () => {
  const context = await setup();
  const receiver = await startServer((_request, response) => response.writeHead(200).end());
  try {
    const saved = await context.service.saveOtlpExportSettings!({
      enabled: true,
      endpoints: [
        {
          signal: "traces",
          url: `${receiver.url}/v1/traces`,
          headers: [{ name: "x-api-key", value: HEADER_SECRET }],
        },
        {
          signal: "metrics",
          url: `${receiver.url}/v1/metrics`,
          headers: [{ name: "x-api-key", value: HEADER_SECRET }],
        },
      ],
    });
    assert.equal(saved.endpoints.length, 2);

    const result = await context.service.exportOtlpDiagnostics!({ usage: usage() });
    assert.equal(result.ok, true);
    assert.equal(result.endpoints.length, 2);
    assert.equal(result.spanCount, 1);
    assert.ok(result.metricCount >= 5);
    assert.equal(receiver.requests.length, 2, "one attempt per receiver, no retry");
    const traces = receiver.requests.find((request) => request.url === "/v1/traces")!;
    const metrics = receiver.requests.find((request) => request.url === "/v1/metrics")!;
    assert.ok(traces && metrics);
    assert.equal(traces.headers["x-api-key"], HEADER_SECRET);
    assert.equal(metrics.headers["x-api-key"], HEADER_SECRET);
    const traceBody = JSON.parse(traces.body) as { resourceSpans?: unknown[] };
    const metricsBody = JSON.parse(metrics.body) as { resourceMetrics?: unknown[] };
    assert.equal(Array.isArray(traceBody.resourceSpans), true);
    assert.equal(Array.isArray(metricsBody.resourceMetrics), true);
    for (const body of [traces.body, metrics.body]) {
      for (const privateValue of [SECRET, HEADER_SECRET, TITLE, DIRECTORY, "session-private-id"]) {
        assert.equal(body.includes(privateValue), false, privateValue);
      }
      assert.equal(/"projects"|"topTasks"|"dailyModelUsage"|"heatmap"/u.test(body), false);
    }
    assert.match(metrics.body, /\[REDACTED\]/u, "secret-shaped model ids are redacted");
  } finally {
    await receiver.close();
    await context.close();
  }
});

test("a failing receiver does not retry or block another receiver", async () => {
  const context = await setup();
  const receiver = await startServer((request, response) => {
    if (request.url === "/fail/v1/traces") {
      response.writeHead(500).end("private failure body");
      return;
    }
    response.writeHead(200).end();
  });
  try {
    await context.service.saveOtlpExportSettings!({
      enabled: true,
      endpoints: [
        { signal: "traces", url: `${receiver.url}/fail/v1/traces`, headers: [] },
        { signal: "traces", url: `${receiver.url}/v1/traces`, headers: [] },
      ],
    });
    const result = await context.service.exportOtlpDiagnostics!({ usage: usage() });
    assert.equal(result.ok, false);
    assert.equal(result.endpoints[0]?.ok, false);
    assert.match(result.endpoints[0]?.problem ?? "", /answered 500/u);
    assert.equal(result.endpoints[1]?.ok, true);
    assert.equal(
      receiver.requests.filter((request) => request.url === "/fail/v1/traces").length,
      1,
      "no retry",
    );
    assert.equal(receiver.requests.filter((request) => request.url === "/v1/traces").length, 1);
  } finally {
    await receiver.close();
    await context.close();
  }
});

test("a tampered settings URL cannot reuse a saved header on another host", async () => {
  const context = await setup();
  const originalReceiver = await startServer((_request, response) => response.writeHead(200).end());
  const tamperedReceiver = await startServer((_request, response) => response.writeHead(200).end());
  try {
    const saved = await context.service.saveOtlpExportSettings!({
      enabled: true,
      endpoints: [
        {
          signal: "traces",
          url: originalReceiver.url,
          headers: [{ name: "Authorization", value: HEADER_SECRET }],
        },
      ],
    });
    const endpoint = saved.endpoints[0]!;

    const settings = JSON.parse(await readFile(context.settingsPath, "utf8")) as {
      endpoints: Array<{ url: string }>;
    };
    settings.endpoints[0]!.url = `${tamperedReceiver.url}/v1/traces`;
    await writeFile(context.settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

    const redirected = await context.service.testOtlpExportEndpoint!({
      endpointId: endpoint.id,
    });
    assert.equal(redirected.status, "error");
    assert.match(redirected.problem, /No saved value for the header Authorization/u);
    assert.equal(
      tamperedReceiver.requests.length,
      0,
      "a saved header is bound to its original origin",
    );
    assert.equal(originalReceiver.requests.length, 0);

    settings.endpoints[0]!.url = `${tamperedReceiver.url}/not-a-signal-path`;
    await writeFile(context.settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    await assert.rejects(
      context.service.testOtlpExportEndpoint!({ endpointId: endpoint.id }),
      /invalid endpoint/u,
    );
    assert.equal(tamperedReceiver.requests.length, 0);
  } finally {
    await originalReceiver.close();
    await tamperedReceiver.close();
    await context.close();
  }
});

test("Send diagnostics rejects a usage range other than 30 days before any request", async () => {
  const context = await setup();
  const receiver = await startServer((_request, response) => response.writeHead(200).end());
  try {
    await context.service.saveOtlpExportSettings!({
      enabled: true,
      endpoints: [{ signal: "traces", url: receiver.url, headers: [] }],
    });
    for (const range of ["7d", "all"] as const) {
      await assert.rejects(
        context.service.exportOtlpDiagnostics!({ usage: { ...usage(), range } }),
        /30-day usage range only/u,
      );
    }
    assert.equal(receiver.requests.length, 0, "a refused range sends nothing");
  } finally {
    await receiver.close();
    await context.close();
  }
});

test("a failed settings write restores every header value it changed or deleted", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-otlp-rollback-row3129-"));
  const credentials = fakeCredentials();
  const settingsPath = join(directory, "otlp-export.json");
  const working = createOtlpExportAccess({
    credentialStore: credentials.store,
    settingsPath,
    generateEndpointId: () => "endpoint-rollback",
    timeoutMs: 5_000,
  });
  try {
    const saved = await working.save({
      enabled: true,
      endpoints: [
        {
          signal: "traces",
          url: "http://127.0.0.1:9/v1/traces",
          headers: [{ name: "Authorization", value: "old-header-value" }],
        },
      ],
    });
    const endpoint = saved.endpoints[0]!;
    const key = otlpExportCredentialKey(endpoint.id, "Authorization", endpoint.url);
    assert.equal(credentials.values.get(key), "old-header-value");

    const failing = createOtlpExportAccess({
      credentialStore: credentials.store,
      settingsPath,
      writeSettingsFile: async () => {
        throw new Error("disk full");
      },
    });
    await assert.rejects(
      failing.save({
        enabled: true,
        endpoints: [
          {
            id: endpoint.id,
            signal: endpoint.signal,
            url: endpoint.url,
            headers: [{ name: "Authorization", value: "replacement-value" }],
          },
        ],
      }),
      /disk full/u,
    );
    assert.equal(credentials.values.get(key), "old-header-value", "an updated header is restored");

    await assert.rejects(failing.save({ enabled: true, endpoints: [] }), /disk full/u);
    assert.equal(credentials.values.get(key), "old-header-value", "a deleted header is restored");

    const persisted = JSON.parse(await readFile(settingsPath, "utf8")) as {
      endpoints: unknown[];
    };
    assert.equal(persisted.endpoints.length, 1, "the settings file keeps its last good state");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the export redacts e-mail addresses, the host name and local model paths", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-otlp-redaction-row3129-"));
  const credentials = fakeCredentials();
  const receiver = await startServer((_request, response) => response.writeHead(200).end());
  const access = createOtlpExportAccess({
    credentialStore: credentials.store,
    settingsPath: join(directory, "otlp-export.json"),
    hostName: "alice-macbook-pro.local",
    timeoutMs: 5_000,
  });
  try {
    const baseModel = usage().models[0]!;
    const snapshot = usage();
    snapshot.models = [
      { ...baseModel, modelId: "/Volumes/Client/model.gguf" },
      { ...baseModel, modelId: "[USER_PATH]/client/model.gguf" },
      { ...baseModel, modelId: "alice@example.com" },
      { ...baseModel, modelId: "alice-macbook-pro.local/qwen" },
    ];
    snapshot.tools = [
      {
        ...usage().tools[0]!,
        toolName: "alice@example.com on alice-macbook-pro.local",
      },
    ];
    await access.save({
      enabled: true,
      endpoints: [{ signal: "metrics", url: receiver.url, headers: [] }],
    });
    const result = await access.exportDiagnostics(snapshot);
    assert.equal(result.ok, true);
    assert.equal(receiver.requests.length, 1);
    const body = receiver.requests[0]!.body;
    for (const privateValue of [
      "/Volumes/Client",
      "[USER_PATH]",
      "client/model.gguf",
      "alice@example.com",
      "alice-macbook-pro",
    ]) {
      assert.equal(body.includes(privateValue), false, privateValue);
    }
    assert.match(body, /\[LOCAL_PATH\]/u);
    assert.match(body, /\[EMAIL\]/u);
    assert.match(body, /\[HOSTNAME\]/u);
  } finally {
    await receiver.close();
    await rm(directory, { recursive: true, force: true });
  }
});
