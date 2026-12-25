// Engine monitor and memory estimate (specs/orvlet-engine.md, "Engine monitor", "Memory estimate"):
// the shared estimate against known models, Browse recommendation, the protocol shapes, Main's
// monitor (never starting the engine) and activity, the menu bar rate, and the Engine page's pure
// state helpers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import {
  estimateModelFit,
  macMemoryTierGB,
  modelSizeTier,
  ORVLET_ENGINE_OVERHEAD_BYTES,
  quantizationBitsPerWeight,
} from "../packages/shared/src/local-model-fit.ts";
import {
  hostOrvletEngineRequestSchema,
  hostOrvletEngineResultSchema,
  orvletEngineOutputMessageSchema,
  type OrvletEngineModel,
  type OrvletEngineSearchResult,
  type OrvletEngineStatus,
} from "../packages/shared/src/orvlet-engine.ts";
import {
  orvletEngineMonitorSnapshotSchema,
  type OrvletEngineLogEntry,
  type OrvletEngineMonitorSnapshot,
} from "../packages/shared/src/orvlet-engine-monitor.ts";
import { answerOrvletEngineRequest, createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import type { OrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { orvletEngineMenuStatus, orvletEngineRateLabel } from "../packages/desktop/src/main/desktopEngineMenu.ts";
import { menuBarTitleFor } from "../packages/desktop/src/main/desktopNativeMenuTemplates.ts";
import {
  estimateRowText,
  filterSearchResults,
  libraryFitInput,
  recommendSearchResults,
  searchFitInput,
} from "../packages/ui/src/settings/model-library/modelLibraryShared.ts";
import {
  filterLogEntries,
  logEntryText,
  MEMORY_SEGMENT_FILL,
  MEMORY_SEGMENT_SWATCH,
  memorySegments,
  rateSeries,
  recentRequests,
  shouldPollEngineMonitor,
  sparklinePoints,
} from "../packages/ui/src/settings/model-library/engineMonitorShared.ts";

const GIB = 1024 ** 3;
const permissive = { id: "apache-2.0", category: "permissive" as const, requiresAcceptance: false, summary: "ok" };

function model(overrides: Partial<OrvletEngineModel>): OrvletEngineModel {
  return { id: "x", name: "x", source: "orvlet", format: "mlx", path: "/m/x", sizeBytes: GIB, kind: "chat", readiness: "", ...overrides };
}

function result(overrides: Partial<OrvletEngineSearchResult>): OrvletEngineSearchResult {
  return { id: "o/m", author: "o", format: "mlx", downloads: 1, likes: 0, gated: "false", license: permissive, tags: [], ...overrides };
}

// ── Memory estimate ──

test("a 7B Q4_K_M GGUF at 8K context: weights + KV cache + engine overhead", () => {
  // Qwen2.5-7B-Instruct Q4_K_M: 4,683,073,504 bytes; 28 layers × 4 KV heads × 128 × (K+V) × 2 bytes.
  const perToken = 28 * 4 * 128 * 2 * 2;
  const qwen7b = model({ format: "gguf", sizeBytes: 4_683_073_504, contextTokens: 32_768, kvBytesPerToken: perToken, quantization: "Q4_K_M" });
  const on16 = estimateModelFit(libraryFitInput(qwen7b, 16 * GIB, 8_192));
  assert.equal(on16.kvCacheBytes, perToken * 8_192);
  assert.equal(on16.overheadBytes, ORVLET_ENGINE_OVERHEAD_BYTES);
  assert.equal(on16.overheadBytes, 3 * GIB);
  assert.equal(on16.requiredBytes, 4_683_073_504 + perToken * 8_192 + 3 * GIB);
  assert.equal(on16.contextTokens, 8_192);
  assert.equal(on16.level, "fits", "about 49% of 16 GB");
  assert.equal(estimateModelFit(libraryFitInput(qwen7b, 8 * GIB, 8_192)).level, "too-large");
  assert.match(on16.explanation, /KV cache for a 8K context plus 3\.0 GB of runtime overhead/);
  const row = estimateRowText(on16, libraryFitInput(qwen7b, 16 * GIB, 8_192));
  assert.equal(row, "Weights 4.4 GB + KV cache 448 MB at 8K + overhead 3.0 GB ≈ 7.8 GB (49% of 16.0 GB)");
});

test("an MLX 8B at its full context and a chosen context capped at the trained window", () => {
  // Llama 3.1 8B 4-bit: 32 layers, 8 KV heads, head size 128; 128K trained window.
  const llama = model({ sizeBytes: 4.5 * GIB, layers: 32, kvHeads: 8, headSize: 128, contextTokens: 131_072 });
  assert.equal(estimateModelFit(libraryFitInput(llama, 64 * GIB, 8_192)).kvCacheBytes, 131_072 * 8_192);
  assert.equal(estimateModelFit(libraryFitInput(llama, 64 * GIB, "full")).kvCacheBytes, 131_072 * 131_072);
  const small = model({ sizeBytes: GIB, layers: 28, kvHeads: 8, headSize: 128, contextTokens: 4_096 });
  assert.equal(libraryFitInput(small, 64 * GIB, 32_768).contextTokens, 4_096, "never beyond the trained window");
  // A 16 GB Mac: 32K context is a tight fit, 8K fits.
  assert.equal(estimateModelFit(libraryFitInput(llama, 16 * GIB, 32_768)).level, "tight");
  assert.equal(estimateModelFit(libraryFitInput(llama, 16 * GIB, 8_192)).level, "fits");
});

test("quantization labels map to bits per weight", () => {
  assert.equal(quantizationBitsPerWeight("Q4_K_M"), 4.85);
  assert.equal(quantizationBitsPerWeight("q8_0"), 8.5);
  assert.equal(quantizationBitsPerWeight("BF16"), 16);
  assert.equal(quantizationBitsPerWeight("4-bit"), 4.5);
  assert.equal(quantizationBitsPerWeight("8bit"), 8.5);
  assert.equal(quantizationBitsPerWeight("mystery"), undefined);
});

test("a GGUF search result is estimated from its parameters and marked as assumed", () => {
  const untagged = searchFitInput(result({ format: "gguf", parameterCount: 7_000_000_000, contextTokens: 32_768 }), 32 * GIB);
  assert.equal(untagged.weightsBytes, Math.round((7e9 * 4.85) / 8));
  assert.equal(untagged.weightsAssumed, true);
  assert.equal(untagged.kvCacheAssumed, true);
  assert.equal(untagged.kvCacheBytesPerToken, 144 * 1024);
  const estimate = estimateModelFit(untagged);
  assert.equal(estimate.assumed, true);
  assert.match(estimate.explanation, /assumed from its parameter count/);
  assert.match(estimateRowText(estimate, untagged) ?? "", /\(assumed\)/);
  const q8 = searchFitInput(result({ format: "gguf", parameterCount: 7_000_000_000, quantization: "Q8_0" }), 32 * GIB);
  assert.equal(q8.weightsBytes, Math.round((7e9 * 8.5) / 8));
  // MLX listing sizes come from the listing, not assumed.
  const mlx = searchFitInput(result({ weightBytes: 4 * GIB, parameterCount: 8e9 }), 32 * GIB);
  assert.equal(mlx.weightsAssumed, undefined);
});

test("Recommended for this Mac keeps comfortable fits, largest tier first, then downloads", () => {
  const results = [
    result({ id: "o/tiny", weightBytes: 0.5 * GIB, parameterCount: 1e9, downloads: 900 }),
    result({ id: "o/mid-a", weightBytes: 4.5 * GIB, parameterCount: 8e9, downloads: 10 }),
    result({ id: "o/mid-b", weightBytes: 4.2 * GIB, parameterCount: 8e9, downloads: 500 }),
    result({ id: "o/big", weightBytes: 18 * GIB, parameterCount: 32e9, downloads: 5_000 }),
    result({ id: "o/unknown" }),
  ];
  assert.deepEqual(recommendSearchResults(results, 32 * GIB, 8_192).map((entry) => entry.id), ["o/mid-b", "o/mid-a", "o/tiny"]);
  assert.deepEqual(
    filterSearchResults(results, { size: "any", fitsOnly: false, recommended: true, context: 8_192 }, 32 * GIB).map((entry) => entry.id),
    ["o/mid-b", "o/mid-a", "o/tiny"],
  );
  assert.equal(modelSizeTier(7.9 * GIB), 2);
  assert.equal(modelSizeTier(200 * GIB), 7);
  assert.equal(macMemoryTierGB(128 * GIB), 128);
  assert.equal(macMemoryTierGB(36 * GIB), 36);
  assert.equal(macMemoryTierGB(17.9 * GIB), 18);
});

// ── Protocol ──

function status(overrides: Partial<OrvletEngineStatus> = {}): OrvletEngineStatus {
  return {
    state: "ready",
    model: { id: "m", name: "Qwen3-0.6B-4bit", format: "mlx", contextTokens: 8_192, weightsBytes: 335 * 1024 ** 2, loadedAt: 1, loadSeconds: 0.4, supportsTools: true, kvBits: 16 },
    memory: {
      budgetBytes: 12 * GIB, availableBytes: 6 * GIB, reservedBytes: GIB, mlxActiveBytes: 400 * 1024 ** 2, mlxCacheBytes: 0,
      mlxPeakBytes: 500 * 1024 ** 2, processFootprintBytes: 600 * 1024 ** 2, physicalBytes: 16 * GIB, kvCacheBytes: 50 * 1024 ** 2,
    },
    conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
    requestsServed: 3, requestsWaiting: 0, promptReuse: true, retainedPromptTokens: 120, lastReusedPromptTokens: 100, idleUnloadSeconds: 900,
    ...overrides,
  };
}

function snapshot(): OrvletEngineMonitorSnapshot {
  return {
    status: status(),
    metrics: {
      startedAt: 1, uptimeSeconds: 10,
      totals: { requests: 3, completed: 2, rejected: 1, failed: 0, cancelled: 0, generationRequests: 2, promptTokens: 200, cachedPromptTokens: 100, outputTokens: 40, promptCacheHits: 1, promptCacheReuseRatio: 0.5 },
      live: { generating: false, outputTokens: 0 },
      lastGenerationTokensPerSecond: 90, medianGenerationTokensPerSecond: 85,
      recent: [
        { id: "a", time: 1, method: "POST", route: "/v1/chat/completions", model: "m", status: 200, outcome: "completed", promptTokens: 100, cachedPromptTokens: 0, outputTokens: 20, generationTokensPerSecond: 80, durationMilliseconds: 400 },
        { id: "b", time: 2, method: "POST", route: "/v1/chat/completions", status: 400, outcome: "rejected", errorCode: "invalid_input", durationMilliseconds: 2 },
        { id: "c", time: 3, method: "POST", route: "/v1/messages", model: "m", status: 200, outcome: "completed", promptTokens: 100, cachedPromptTokens: 100, outputTokens: 20, generationTokensPerSecond: 90, durationMilliseconds: 300 },
      ],
    },
    system: { physicalBytes: 16 * GIB, availableBytes: 6 * GIB, swapUsedBytes: 0, memoryStatusLevel: 60, metalAllocatedBytes: 450 * 1024 ** 2 },
    logs: [
      { time: "2026-09-26T12:00:00.123Z", level: "info", event: "engine.started", fields: { port: 50_000 } },
      { time: "2026-09-26T12:00:01.000Z", level: "warn", event: "request", fields: { route: "/v1/chat/completions", errorCode: "invalid_input" } },
      { time: "2026-09-26T12:00:02.000Z", level: "error", event: "model.load_failed", fields: { model: "broken" } },
    ],
    logFile: "/data/engine/logs/engine.log",
  };
}

test("monitor, activity and host messages validate", () => {
  assert.equal(orvletEngineMonitorSnapshotSchema.safeParse(snapshot()).success, true);
  assert.equal(
    orvletEngineOutputMessageSchema.safeParse({ type: "event", event: "activity", activity: { generating: true, model: "m", tokensPerSecond: 42.5, outputTokens: 17 } }).success,
    true,
  );
  assert.equal(orvletEngineOutputMessageSchema.safeParse({ type: "event", event: "activity", activity: { generating: true, prompt: "hi", outputTokens: 1 } }).success, false, "no extra fields");
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "monitor", logLimit: 300 }).success, true);
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "monitor", logLimit: 5000 }).success, false);
  assert.equal(
    hostOrvletEngineResultSchema.safeParse({ type: "orvlet-engine-result", requestId: crypto.randomUUID(), ok: true, state: { process: "running", generation: 1 }, monitor: snapshot() }).success,
    true,
  );
  assert.equal(
    orvletEngineMonitorSnapshotSchema.safeParse({ ...snapshot(), logs: [{ time: "t", level: "info", event: "request", fields: { body: { nested: true } } }] }).success,
    false,
    "log fields are scalars only",
  );
});

// ── Main ──

function fakeProcess(answers: Record<string, unknown>) {
  const activity = new Set<(value: { generating: boolean; model?: string; tokensPerSecond?: number; outputTokens: number }) => void>();
  const requests: string[] = [];
  const process: OrvletEngineProcess = {
    pid: 4242, port: 50_001, version: "0.1.0", capabilities: [],
    async request(method) {
      requests.push(method);
      return answers[method];
    },
    onStatus: () => () => {},
    onDownloads: () => () => {},
    onActivity(listener) {
      activity.add(listener);
      return () => activity.delete(listener);
    },
    onExit: () => () => {},
    async stop() {},
  };
  return { process, requests, emit: (value: Parameters<Parameters<NonNullable<OrvletEngineProcess["onActivity"]>>[0]>[0]) => { for (const listener of activity) listener(value); } };
}

test("Main's monitor never starts the engine and reads a running one over the control channel", async () => {
  if (process.platform !== "darwin" || process.arch !== "arm64") return;
  const fake = fakeProcess({ monitor: snapshot(), status: status() });
  let starts = 0;
  const supervisor = createOrvletEngineSupervisor({
    executablePath: process.execPath,
    env: {},
    logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => {
      starts += 1;
      return fake.process;
    },
  });
  const stopped = await answerOrvletEngineRequest(supervisor, { type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "monitor" });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.monitor, undefined);
  assert.equal(starts, 0, "reading the monitor does not start the engine");

  await supervisor.start();
  const running = await answerOrvletEngineRequest(supervisor, { type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "monitor", logLimit: 50 });
  assert.equal(running.ok, true);
  assert.equal(running.monitor?.metrics.totals.requests, 3);
  assert.deepEqual(fake.requests, ["status", "monitor"]);

  const seen: Array<string | undefined> = [];
  supervisor.onActivity((activity) => seen.push(orvletEngineRateLabel(activity)));
  fake.emit({ generating: true, model: "m", tokensPerSecond: 42.46, outputTokens: 12 });
  assert.equal(supervisor.state().activity?.tokensPerSecond, 42.46);
  assert.match(orvletEngineMenuStatus(supervisor.state()), /generating 42\.5 tok\/s$/u);
  fake.emit({ generating: false, model: "m", outputTokens: 30 });
  assert.equal(supervisor.state().activity, undefined);
  assert.deepEqual(seen, ["42.5 tok/s", undefined]);
  await supervisor.dispose();
});

test("the menu bar title shows the rate after the waiting count", () => {
  const none = { waiting: [], running: [] } as unknown as Parameters<typeof menuBarTitleFor>[0];
  const waiting = { waiting: [{}, {}], running: [] } as unknown as Parameters<typeof menuBarTitleFor>[0];
  assert.equal(menuBarTitleFor(none), "");
  assert.equal(menuBarTitleFor(none, "42 tok/s"), "42 tok/s");
  assert.equal(menuBarTitleFor(waiting, "120 tok/s"), "2 · 120 tok/s");
  assert.equal(menuBarTitleFor(waiting, "…"), "2", "no rate before the second token");
  assert.equal(orvletEngineRateLabel({ generating: true, tokensPerSecond: 123.6, outputTokens: 5 }), "124 tok/s");
  assert.equal(orvletEngineRateLabel({ generating: true, tokensPerSecond: 40, outputTokens: 5 }), "40 tok/s");
  assert.equal(orvletEngineRateLabel({ generating: false, outputTokens: 5 }), undefined);
});

// ── Engine page state ──

test("polling runs only while the tab is shown, the window is visible and nothing failed", () => {
  assert.equal(shouldPollEngineMonitor({ tabActive: true, documentVisible: true, failed: false }), true);
  assert.equal(shouldPollEngineMonitor({ tabActive: false, documentVisible: true, failed: false }), false);
  assert.equal(shouldPollEngineMonitor({ tabActive: true, documentVisible: false, failed: false }), false);
  assert.equal(shouldPollEngineMonitor({ tabActive: true, documentVisible: true, failed: true }), false);
});

test("memory segments never exceed physical memory and leave out what is not measured", () => {
  const segments = memorySegments(snapshot());
  assert.deepEqual(segments.map((segment) => segment.key), ["weights", "kv", "engine", "other", "free"]);
  const total = segments.reduce((sum, segment) => sum + segment.bytes, 0);
  assert.equal(total, 16 * GIB);
  assert.equal(segments.find((segment) => segment.key === "engine")?.bytes, (600 - 335 - 50) * 1024 ** 2);
  const unmeasured = memorySegments({ ...snapshot(), system: { physicalBytes: 16 * GIB } });
  assert.deepEqual(unmeasured.map((segment) => segment.key), ["weights", "kv", "engine"]);
  const overfull = memorySegments({ ...snapshot(), system: { physicalBytes: GIB, availableBytes: GIB } });
  assert.ok(overfull.reduce((sum, segment) => sum + segment.share, 0) <= 1);
});

test("log filtering by level and text, and one line per entry", () => {
  const logs: OrvletEngineLogEntry[] = snapshot().logs;
  assert.equal(filterLogEntries(logs, "all", "").length, 3);
  assert.deepEqual(filterLogEntries(logs, "warn", "").map((entry) => entry.event), ["request", "model.load_failed"]);
  assert.deepEqual(filterLogEntries(logs, "error", "").map((entry) => entry.event), ["model.load_failed"]);
  assert.deepEqual(filterLogEntries(logs, "all", "INVALID").map((entry) => entry.event), ["request"]);
  // Local time, formatted like the Recent requests table (specs/orvlet-engine.md, "Engine monitor").
  assert.equal(
    logEntryText(logs[0]!),
    `${new Date(Date.parse(logs[0]!.time)).toLocaleTimeString()} info engine.started port=50000`,
  );

});

test("log times are shown in local time, not UTC", () => {
  // A child process with a fixed zone proves the conversion: 12:00 UTC is 08:00 in New York (EDT).
  const script = [
    'import { formatEngineLogTime, logLineText } from "./packages/ui/src/settings/model-library/engineMonitorShared.ts";',
    'const entry = { time: "2026-09-26T12:00:00.123Z", level: "info", event: "request", fields: { route: "/v1/chat/completions", status: 200 } };',
    'console.log(JSON.stringify([formatEngineLogTime(entry.time), formatEngineLogTime("not a time"), ...[false, true].flatMap(stats => [logLineText(entry, stats), logLineText({...entry, event: "engine.started"}, stats)])]));',
  ].join("\n");
  const output = execFileSync(process.execPath, [...process.execArgv, "--input-type=module", "-e", script], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, TZ: "America/New_York", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" },
    encoding: "utf8",
  });
  const [local, unreadable, ...lines] = JSON.parse(output.trim().split("\n").at(-1)!) as string[];
  assert.match(local, /^8:00:00\s?AM$/u);
  assert.equal(unreadable, "not a time");
  assert.equal(lines.length, 4);
  for (const line of lines) assert.ok(line.startsWith(`${local} info `), line);
});

test("every memory legend swatch is visible on a light card", () => {
  // "Available" was a 5 % tint (bg-surface-hover) and vanished on light cards.
  for (const [key, swatch] of Object.entries(MEMORY_SEGMENT_SWATCH)) {
    const visible = /\bbg-(primary|icon-blue|foreground-subtle|foreground-subtlest)\b/u.test(swatch) || /\bborder-foreground-subtle\b/u.test(swatch);
    assert.ok(visible, `${key}: ${swatch}`);
    assert.ok(!/(^|\s)bg-surface-hover(\s|$)/u.test(swatch) || /\bborder-/u.test(swatch), `${key}: ${swatch}`);
  }
  assert.match(MEMORY_SEGMENT_SWATCH.free, /border-foreground-subtle/u);
  assert.match(MEMORY_SEGMENT_FILL.free, /ring-border/u);
});

test("rates, sparkline and recent requests", () => {
  const recent = snapshot().metrics.recent;
  assert.deepEqual(rateSeries(recent), [80, 90]);
  assert.equal(sparklinePoints([], 100, 20), "");
  assert.equal(sparklinePoints([0, 10], 100, 20), "2.0,18.0 98.0,2.0");
  assert.deepEqual(recentRequests(recent).map((entry) => entry.id), ["c", "b", "a"]);
});

test("context shift shows on the Engine page's request rows and log lines (specs/orvlet-engine-context-shift.md)", async () => {
  const { contextShiftText, requestTokensText } = await import("../packages/ui/src/settings/model-library/engineMonitorShared.ts");
  const { engineRequestStatsText } = await import("../packages/shared/src/orvlet-engine-log-format.ts");
  const { orvletEngineRequestSummarySchema } = await import("../packages/shared/src/orvlet-engine-monitor.ts");
  const entry = orvletEngineRequestSummarySchema.parse({
    id: "r1", time: 1, method: "POST", route: "/v1/chat/completions", outcome: "completed", promptTokens: 400,
    outputTokens: 700, durationMilliseconds: 10, contextShifts: 1, discardedTokens: 255, truncatedPromptTokens: 510,
  });
  assert.equal(contextShiftText(entry), " · context trimmed: 1 shift (255 dropped), 510 prompt tokens cut");
  assert.match(requestTokensText(entry), /400 → 700 · context trimmed/u);
  assert.equal(contextShiftText({ contextShifts: null, truncatedPromptTokens: 0 }), "");
  const line = engineRequestStatsText({
    time: "2026-09-30T10:00:00Z", level: "info", event: "request",
    fields: { method: "POST", route: "/v1/chat/completions", outcome: "completed", promptTokens: 400, outputTokens: 700, contextShifts: 1, truncatedPromptTokens: 510 },
  } as never);
  assert.match(line, /context trimmed: 1 shift, 510 prompt tokens cut/u);
});
