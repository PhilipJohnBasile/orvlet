// Load progress and load cancellation (specs/orvlet-engine-load-progress.md): the runtime-validated
// event, Main's relay (immediate for phase changes, coalesced for progress, the eviction carried),
// cancelLoad gated on the engine's capability, the menu bar status line and the card's view.
import assert from "node:assert/strict";
import test from "node:test";
import {
  hostOrvletEngineRequestSchema,
  isOrvletEngineLoadActive,
  orvletEngineLoadProgressSchema,
  orvletEngineOutputMessageSchema,
  type OrvletEngineLoadProgress,
  type OrvletEngineStatus,
  type OrvletEngineSupervisorState,
} from "../packages/shared/src/orvlet-engine.ts";
import { answerOrvletEngineRequest, createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import type { OrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { orvletEngineMenuStatus } from "../packages/desktop/src/main/desktopEngineMenu.ts";
import { describeEngineLoad } from "../packages/ui/src/settings/local-models/orvletEngineShared.ts";

const GIB = 1024 ** 3;

function event(phase: OrvletEngineLoadProgress["phase"], extra: Partial<OrvletEngineLoadProgress> = {}): OrvletEngineLoadProgress {
  return { loadId: "load-1", model: "lmstudio/Qwen3-0.6B-Q8_0.gguf", phase, at: 1_000, ...extra };
}

function status(overrides: Partial<OrvletEngineStatus> = {}): OrvletEngineStatus {
  return {
    state: "loading",
    model: null,
    loadingModel: "lmstudio/Qwen3-0.6B-Q8_0.gguf",
    memory: {
      budgetBytes: 12 * GIB, availableBytes: 6 * GIB, reservedBytes: GIB, mlxActiveBytes: 0, mlxCacheBytes: 0,
      mlxPeakBytes: 0, processFootprintBytes: 600 * 1024 ** 2, physicalBytes: 16 * GIB,
    },
    conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
    requestsServed: 0, requestsWaiting: 1, promptReuse: true, retainedPromptTokens: 0, lastReusedPromptTokens: 0, idleUnloadSeconds: 900,
    ...overrides,
  } as OrvletEngineStatus;
}

test("load events validate at runtime and refuse incomplete or unknown shapes", () => {
  for (const valid of [
    event("started", { format: "gguf", weightsBytes: 804_753_568 }),
    event("evicting", { evictedModel: "older" }),
    event("progress", { fraction: 0.42, estimated: false }),
    event("succeeded", { seconds: 1.25 }),
    event("failed", { error: { code: "resource_pressure", message: "Not enough memory." } }),
    event("cancelled", { error: { code: "load_cancelled", message: "The model load was cancelled." } }),
  ]) {
    assert.equal(orvletEngineLoadProgressSchema.safeParse(valid).success, true, valid.phase);
    assert.equal(
      orvletEngineOutputMessageSchema.safeParse({ type: "event", event: "loadProgress", loadProgress: valid }).success,
      true,
    );
  }
  for (const invalid of [
    event("progress"),
    event("progress", { fraction: 1.5 }),
    event("evicting"),
    event("failed"),
    { ...event("started"), phase: "unloadingOther" },
    { ...event("started"), extra: true },
    { ...event("started"), loadId: "" },
  ]) {
    assert.equal(orvletEngineLoadProgressSchema.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
  assert.equal(isOrvletEngineLoadActive(event("progress", { fraction: 0.1 })), true);
  assert.equal(isOrvletEngineLoadActive(event("succeeded")), false);
  assert.equal(isOrvletEngineLoadActive(undefined), false);
  assert.equal(
    hostOrvletEngineRequestSchema.safeParse({ type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "cancelLoad" }).success,
    true,
  );
});

function fakeProcess(capabilities: string[]) {
  const loadListeners = new Set<(value: OrvletEngineLoadProgress) => void>();
  const requests: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const process: OrvletEngineProcess = {
    pid: 4242, port: 50_002, version: "0.1.0", capabilities,
    async request(method, params) {
      requests.push({ method, ...(params ? { params } : {}) });
      if (method === "status") return status();
      if (method === "cancelLoad") return { cancelled: true, model: "lmstudio/Qwen3-0.6B-Q8_0.gguf" };
      return undefined;
    },
    onStatus: () => () => {},
    onDownloads: () => () => {},
    onLoadProgress(listener) {
      loadListeners.add(listener);
      return () => loadListeners.delete(listener);
    },
    onExit: () => () => {},
    async stop() {},
  };
  return { process, requests, emit: (value: OrvletEngineLoadProgress) => { for (const listener of loadListeners) listener(value); } };
}

function supervisorFor(fake: ReturnType<typeof fakeProcess>) {
  return createOrvletEngineSupervisor({
    executablePath: process.execPath,
    env: {},
    logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => fake.process,
  });
}

test("Main relays load events, coalesces progress and keeps the eviction visible", async (t) => {
  if (process.platform !== "darwin" || process.arch !== "arm64") return;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = fakeProcess(["load-progress"]);
  const supervisor = supervisorFor(fake);
  await supervisor.start();
  const notified: Array<OrvletEngineSupervisorState["loadProgress"]> = [];
  supervisor.onStateChange((state) => notified.push(state.loadProgress));

  fake.emit(event("started", { format: "gguf" }));
  fake.emit(event("evicting", { evictedModel: "older-model", at: 1_001 }));
  assert.deepEqual(notified.map((value) => value?.phase), ["started", "evicting"], "phase changes are published at once");

  fake.emit(event("progress", { fraction: 0.2, estimated: false, at: 1_002 }));
  fake.emit(event("progress", { fraction: 0.4, estimated: false, at: 1_003 }));
  assert.equal(notified.length, 2, "progress is coalesced");
  assert.equal(supervisor.state().loadProgress?.fraction, 0.4, "state() is always current");
  assert.equal(supervisor.state().loadProgress?.evictedModel, "older-model", "the eviction stays with its load");
  t.mock.timers.tick(1_000);
  assert.equal(notified.length, 3);
  assert.equal(notified[2]?.fraction, 0.4);

  fake.emit(event("succeeded", { seconds: 1.5, at: 1_004 }));
  assert.equal(notified.at(-1)?.phase, "succeeded");
  // A late event of an older load never replaces a newer load.
  fake.emit({ ...event("progress", { fraction: 0.9 }), loadId: "load-0", at: 10 });
  assert.equal(supervisor.state().loadProgress?.loadId, "load-1");
  await supervisor.dispose();
});

test("cancelLoad reaches only an engine with the load-progress capability and never starts one", async () => {
  if (process.platform !== "darwin" || process.arch !== "arm64") return;
  const capable = fakeProcess(["load-progress"]);
  const supervisor = supervisorFor(capable);
  const idle = await answerOrvletEngineRequest(supervisor, { type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "cancelLoad" });
  assert.equal(idle.ok, true);
  assert.equal(capable.requests.length, 0, "no engine is started to cancel a load");
  await supervisor.start();
  const answer = await answerOrvletEngineRequest(supervisor, {
    type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "cancelLoad", model: "lmstudio/Qwen3-0.6B-Q8_0.gguf",
  });
  assert.equal(answer.ok, true);
  assert.deepEqual(capable.requests.at(-1), { method: "cancelLoad", params: { model: "lmstudio/Qwen3-0.6B-Q8_0.gguf" } });
  await supervisor.dispose();

  const old = fakeProcess([]);
  const oldSupervisor = supervisorFor(old);
  await oldSupervisor.start();
  const refused = await answerOrvletEngineRequest(oldSupervisor, { type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "cancelLoad" });
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /cannot cancel a load/u);
  assert.equal(old.requests.some((request) => request.method === "cancelLoad"), false);
  await oldSupervisor.dispose();
});

test("the menu bar shows the load's percentage only while it reports one", () => {
  const base: OrvletEngineSupervisorState = { process: "running", generation: 1, port: 50_002, status: status() };
  assert.equal(orvletEngineMenuStatus(base), "Orvlet Engine: loading lmstudio/Qwen3-0.6B-Q8_0.gguf…");
  assert.equal(
    orvletEngineMenuStatus({ ...base, loadProgress: event("progress", { fraction: 0.416 }) }),
    "Orvlet Engine: loading lmstudio/Qwen3-0.6B-Q8_0.gguf (42%)",
  );
  assert.equal(
    orvletEngineMenuStatus({ ...base, loadProgress: event("progress", { fraction: 0.4, model: "another" }) }),
    "Orvlet Engine: loading lmstudio/Qwen3-0.6B-Q8_0.gguf…",
    "a value from another model's load is not shown",
  );
});

test("the card shows determinate, estimated, indeterminate and terminal loads", () => {
  assert.equal(describeEngineLoad(undefined), null);
  assert.equal(describeEngineLoad(event("succeeded")), null);
  const started = describeEngineLoad(event("started"));
  assert.equal(started?.active, true);
  assert.equal(started?.percent, null, "indeterminate before the first value");
  assert.equal(started?.model, "lmstudio/Qwen3-0.6B-Q8_0.gguf", "Cancel load names the model on screen");
  const gguf = describeEngineLoad(event("progress", { fraction: 0.5, estimated: false, evictedModel: "older" }));
  assert.equal(gguf?.percent, 50);
  assert.equal(gguf?.percentLabel, "50%");
  assert.equal(gguf?.evicted, "older");
  assert.equal(describeEngineLoad(event("progress", { fraction: 0.3, estimated: true }))?.percentLabel, "about 30%");
  const cancelled = describeEngineLoad(event("cancelled", { error: { code: "load_cancelled", message: "The model load was cancelled." } }));
  assert.equal(cancelled?.active, false);
  assert.match(cancelled?.title ?? "", /was cancelled\.$/u);
  const failed = describeEngineLoad(event("failed", { error: { code: "resource_pressure", message: "Not enough memory." } }));
  assert.equal(failed?.error, "Not enough memory.");
});
