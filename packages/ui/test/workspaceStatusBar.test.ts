// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/workspaceStatusBar.test.ts
// The task status bar, model request monitor and loaded models popover (specs/status-bar.md).
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { OrvletEngineSupervisorState, SessionDebugSnapshot } from "@orvlet/shared";
import {
  DEFAULT_STATUS_BAR_ITEMS,
  loadedModelRows,
  modelRequestRows,
  parseStatusBarItems,
  usageChipLabel,
  serializeStatusBarItems,
  statusBarFacts,
  statusBarTaskPhaseKey,
  toggleStatusBarItem,
} from "../src/status-bar/statusBarModel.js";
import { ModelRequestTable } from "../src/status-bar/ModelRequestMonitorDialog.js";

type Entry = SessionDebugSnapshot["networkEntries"][number];

function entry(requestId: string, statusType: Entry["statusType"], recordedAt: number, extra: Partial<Entry> = {}): Entry {
  return {
    eventKey: `${requestId}-${statusType}-${recordedAt}`,
    traceId: "t",
    recordedAt,
    statusType,
    requestId,
    providerId: "local",
    modelId: "qwen",
    querySource: "main_turn",
    requestHeaders: {},
    responseHeaders: {},
    requestHeaderCount: 0,
    responseHeaderCount: 0,
    ...extra,
  };
}

const snapshot: SessionDebugSnapshot = {
  sessionId: "s1",
  rounds: [
    {
      eventKey: "r1",
      requestId: "a",
      requestIndex: 1,
      recordedAt: 3,
      usage: { inputTokens: 1000, outputTokens: 40, cachedInputTokens: 600 },
      hitRate: 0.6,
      generationDurationMs: 1000,
      tokensPerSecond: 40,
      timing: { durationMs: 1200, firstContentMs: 200, cadence: { deltaCount: 40, firstDeltaMs: 150, truncated: false, meanMs: 25, p50Ms: 25, p95Ms: 30, maxMs: 50, stddevMs: 3 } },
    },
  ],
  networkEntries: [
    entry("a", "model_request_started", 1, { attempt: 1, maxAttempts: 3 }),
    entry("a", "model_request_completed", 3, { durationMs: 1200, statusCode: 200, responseHeaderCount: 4 }),
    entry("title", "model_request_started", 4, { querySource: "session_title" }),
    entry("title", "model_request_completed", 5, { querySource: "session_title", durationMs: 90 }),
    entry("b", "model_request_started", 6, { attempt: 1, maxAttempts: 0 }),
    entry("b", "model_stream_stalled", 7, { idleMs: 30_000 }),
    entry("c", "model_request_started", 8),
    entry("c", "model_request_failed", 9, { statusCode: 500, message: "Server error" }),
  ],
  cache: { hitRateRequestCount: 1, totalInputTokens: 1000, totalCacheReadTokens: 600, hitRate: 0.6 },
};

test("item preferences keep known items in bar order and fall back to the default", () => {
  assert.deepEqual(parseStatusBarItems(null), [...DEFAULT_STATUS_BAR_ITEMS]);
  assert.deepEqual(parseStatusBarItems("not json"), [...DEFAULT_STATUS_BAR_ITEMS]);
  assert.deepEqual(parseStatusBarItems(JSON.stringify({ items: ["cost", "bogus", "speed", "cost"] })), ["cost", "speed"]);
  assert.deepEqual(parseStatusBarItems(JSON.stringify({ items: [] })), []);
  assert.equal(serializeStatusBarItems(["cost", "speed"]), JSON.stringify({ items: ["speed", "cost"] }));
  assert.deepEqual(toggleStatusBarItem(["speed", "cost"], "cache"), ["speed", "cache", "cost"]);
  assert.deepEqual(toggleStatusBarItem(["speed", "cost"], "speed"), ["cost"]);
});

test("the bar's facts come from the latest round, the cache and the request list", () => {
  const facts = statusBarFacts(snapshot);
  assert.equal(facts.tokensPerSecond, 40);
  assert.equal(facts.firstTokenMs, 150);
  assert.equal(facts.cacheHitRate, 0.6);
  assert.equal(facts.requestCount, 4);
  assert.equal(facts.runningCount, 1, "the stalled request is still open");
  assert.equal(facts.completedMainTurnCount, 1);
  const empty = statusBarFacts(null);
  assert.equal(empty.tokensPerSecond, undefined);
  assert.equal(empty.requestCount, 0);
});

test("monitor rows group status events by request id, latest first, with round numbers", () => {
  const rows = modelRequestRows(snapshot);
  assert.deepEqual(rows.map((row) => [row.requestId, row.status]), [
    ["c", "failed"],
    ["b", "stalled"],
    ["title", "completed"],
    ["a", "completed"],
  ]);
  const a = rows.find((row) => row.requestId === "a")!;
  assert.equal(a.attempt, 1);
  assert.equal(a.maxAttempts, 3);
  assert.equal(a.statusCode, 200);
  assert.equal(a.inputTokens, 1000);
  assert.equal(a.tokensPerSecond, 40);
  assert.equal(a.firstTokenMs, 150);
  assert.equal(rows.find((row) => row.requestId === "c")?.message, "Server error");
  const html = renderToStaticMarkup(createElement(ModelRequestTable, { rows, selectedId: "a", onSelect: () => undefined }));
  assert.match(html, /data-model-request-status="failed"/);
  assert.match(html, /Session title/);
  assert.match(html, /Agent step/);
  assert.match(html, /1\/∞/);
  assert.match(html, /1,000 \/ 40/);
  assert.match(html, /40\.0/);
  assert.match(renderToStaticMarkup(createElement(ModelRequestTable, { rows: [], selectedId: null, onSelect: () => undefined })), /No model request since the agent started/);
});

test("loaded models list the engine's models and loaded runtime models, with what can be unloaded", () => {
  const engine = {
    process: "running",
    generation: 1,
    status: {
      state: "ready",
      model: { id: "mlx/qwen3-8b", name: "Qwen3 8B", format: "mlx", contextTokens: 32768, weightsBytes: 5 * 1024 ** 3, loadedAt: 1, loadSeconds: 2, supportsTools: true },
      embeddingModel: "nomic-embed",
      imageModel: null,
    },
  } as unknown as OrvletEngineSupervisorState;
  const rows = loadedModelRows(engine, [
    {
      baseUrl: "http://127.0.0.1:11434/v1",
      name: "Ollama",
      runtime: "ollama",
      management: { unload: true },
      models: [
        { modelId: "llama3.2", loaded: true, memoryBytes: 3 * 1024 ** 3 },
        { modelId: "phi4", loaded: false },
      ],
    },
    { baseUrl: "http://127.0.0.1:8080/v1", runtime: "llama-cpp", management: { unload: false }, models: [{ modelId: "gguf", loaded: true }] },
  ]);
  assert.deepEqual(rows.map((row) => [row.name, row.kind, row.unload.kind]), [
    ["Qwen3 8B", "chat", "engine"],
    ["nomic-embed", "embedding", "none"],
    ["llama3.2", "chat", "runtime"],
    ["gguf", "chat", "none"],
  ]);
  assert.equal(rows[0]?.detail, "5.0 GB · 32,768 context");
  assert.equal(rows[2]?.where, "Ollama (http://127.0.0.1:11434/v1)");
  assert.deepEqual(rows[2]?.unload, { kind: "runtime", baseUrl: "http://127.0.0.1:11434/v1", model: "llama3.2", runtime: "ollama" });
  // A stopped engine shows nothing of its own.
  assert.deepEqual(loadedModelRows({ process: "stopped", generation: 0 } as OrvletEngineSupervisorState, []), []);
});

test("the open task's phase key follows its workspace identity and task id, never a path alone", () => {
  const local = { workspacePath: "/work/app", sessions: [{ sessionId: "t1", phase: "running" }, { sessionId: "t2", phase: "idle" }] };
  const remote = {
    workspacePath: "/work/app",
    workspaceIdentity: "remote:ssh:box:/work/app",
    endpointKey: "remote-1",
    sessions: [{ sessionId: "t1", phase: "completedInterrupted" }],
  };
  assert.equal(statusBarTaskPhaseKey([local, remote], { workspacePath: "/work/app", taskId: "t1" }), ":running");
  assert.equal(
    statusBarTaskPhaseKey([local, remote], { workspacePath: "/work/app", workspaceIdentity: "remote:ssh:box:/work/app", taskId: "t1" }),
    "remote-1:completedInterrupted",
    "a remote task with the same path is kept apart from the local one",
  );
  assert.equal(statusBarTaskPhaseKey([local], { workspacePath: "/work/app", workspaceIdentity: "  ", taskId: "t1" }), ":running");
  assert.equal(statusBarTaskPhaseKey([local], { workspacePath: "/work/app", taskId: "missing" }), "");
  assert.equal(statusBarTaskPhaseKey([local], { workspacePath: "/work/app", taskId: null }), "");
  // Stopping or interrupting the running task changes the key; that is what makes the bar re-read.
  const stopped = { ...local, sessions: [{ sessionId: "t1", phase: "completedInterrupted" }] };
  assert.notEqual(
    statusBarTaskPhaseKey([stopped], { workspacePath: "/work/app", taskId: "t1" }),
    statusBarTaskPhaseKey([local], { workspacePath: "/work/app", taskId: "t1" }),
  );
});

test("usage chip label shows the cost or the word Usage", () => {
  assert.equal(usageChipLabel("$0.42"), "$0.42");
  assert.equal(usageChipLabel(undefined), "Usage");
  assert.equal(usageChipLabel("  "), "Usage");
});
