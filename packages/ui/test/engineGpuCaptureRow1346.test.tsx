// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/engineGpuCaptureRow1346.test.tsx
// Row 1346: the Engine page's Metal GPU capture card. It reports capture unsupported whenever the
// running engine cannot capture, offers exactly one capture at a time, ties the last trace to its
// request, and states that the trace stays local (specs/orvlet-engine-power-and-diagnostics.md).
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { OrvletEngineGpuCaptureStatus } from "@orvlet/shared/orvlet-engine";
import { orvletEngineMonitorSnapshotSchema, type OrvletEngineRequestSummary } from "@orvlet/shared/orvlet-engine-monitor";
import {
  EngineGpuCaptureCard,
  gpuCaptureOutcomeText,
  gpuCaptureState,
  gpuCaptureStateText,
  type GpuCaptureState,
} from "../src/settings/model-library/EngineGpuCaptureCard.js";

const requestId = "0f8f4d4e-3b3a-4f0e-9a51-5b9c7c2d1e6f";
const status = (overrides: Partial<OrvletEngineGpuCaptureStatus> = {}): OrvletEngineGpuCaptureStatus => ({
  available: true, armed: false, capturingRequestId: null, modelSupported: true, last: null, ...overrides,
});
const recent: OrvletEngineRequestSummary[] = [{
  id: requestId, time: 1_800_000_000, method: "POST", route: "/v1/chat/completions", model: "mlx-community/Qwen3-0.6B-4bit",
  status: 200, outcome: "completed", outputTokens: 48, durationMilliseconds: 900,
}];

function card(state: GpuCaptureState, extra: Record<string, unknown> = {}) {
  return renderToStaticMarkup(createElement(EngineGpuCaptureCard, {
    state, settingOn: true, directory: "/Users/someone/Traces", last: null, recent, busy: false,
    onToggle: () => undefined, onChooseFolder: () => undefined, onCapture: () => undefined, onCancel: () => undefined,
    onReveal: () => undefined, ...extra,
  }));
}

test("the state follows the running engine, the saved switch and the engine's own report", () => {
  assert.deepEqual(gpuCaptureState({ running: false, settingOn: true, status: status() }), { kind: "not-running" });
  assert.deepEqual(gpuCaptureState({ running: true, settingOn: false, status: undefined }), { kind: "unsupported", reason: "switch-off" });
  assert.deepEqual(gpuCaptureState({ running: true, settingOn: true, status: status({ available: false }) }),
    { kind: "unsupported", reason: "restart" }, "the switch was turned on after the engine started");
  assert.deepEqual(gpuCaptureState({ running: true, settingOn: true, status: status({ modelSupported: false }) }),
    { kind: "unsupported", reason: "gguf" });
  assert.deepEqual(gpuCaptureState({ running: true, settingOn: true, status: status({ armed: true }) }), { kind: "armed" });
  assert.deepEqual(gpuCaptureState({ running: true, settingOn: true, status: status({ capturingRequestId: requestId }) }),
    { kind: "capturing", requestId });
  assert.deepEqual(gpuCaptureState({ running: true, settingOn: true, status: status() }), { kind: "ready" });
  assert.match(gpuCaptureStateText({ kind: "unsupported", reason: "restart" }), /Stop and start the Orvlet Engine to apply/u);
  assert.match(gpuCaptureStateText({ kind: "unsupported", reason: "gguf" }), /MLX models only/u);
  // One capture per engine run (Metal crashes on a second capture in the same process).
  assert.deepEqual(gpuCaptureState({ running: true, settingOn: true, status: status({ restartRequired: true }) }),
    { kind: "unsupported", reason: "captured" });
  assert.deepEqual(gpuCaptureState({ running: true, settingOn: true, status: status({ restartRequired: true, capturingRequestId: requestId }) }),
    { kind: "capturing", requestId }, "the running capture is still shown");
  assert.match(gpuCaptureStateText({ kind: "unsupported", reason: "captured" }), /One capture per engine run.*Stop and start the Orvlet Engine to capture again\./u);
});

test("unsupported states disable capture and say why; the privacy note is always shown", () => {
  for (const state of [
    { kind: "not-running" },
    { kind: "unsupported", reason: "switch-off" },
    { kind: "unsupported", reason: "restart" },
    { kind: "unsupported", reason: "gguf" },
    { kind: "unsupported", reason: "captured" },
  ] as GpuCaptureState[]) {
    const html = card(state);
    assert.match(html, /data-testid="engine-gpu-capture-arm"[^>]*disabled=""|disabled=""[^>]*data-testid="engine-gpu-capture-arm"/u);
    assert.match(html, /Orvlet never reads, uploads or attaches it/u);
    assert.match(html, /tokens and activations/u, "the trace's private content is disclosed");
  }
  assert.match(card({ kind: "unsupported", reason: "switch-off" }), /Capture unsupported: Allow GPU capture is off\./u);
});

test("ready offers exactly one capture, which needs a chosen folder; armed and capturing offer cancel", () => {
  const ready = card({ kind: "ready" });
  assert.match(ready, /Capture next request/u);
  assert.doesNotMatch(ready, /data-testid="engine-gpu-capture-arm"[^>]*disabled=""/u);
  assert.match(ready, /Trace folder: <span class="font-mono">\/Users\/someone\/Traces<\/span>/u);
  const noFolder = card({ kind: "ready" }, { directory: undefined });
  assert.match(noFolder, /Choose a trace folder first\./u);
  assert.match(noFolder, /Trace folder: not chosen/u);
  const armed = card({ kind: "armed" });
  assert.match(armed, /Armed: the next request that runs a model will be captured\./u);
  assert.match(armed, /Cancel capture/u);
  assert.doesNotMatch(armed, /Capture next request/u, "a second capture cannot be armed");
  const capturing = card({ kind: "capturing", requestId });
  assert.match(capturing, /Capturing request 0f8f4d4e…/u);
  assert.match(capturing, /Cancel capture/u);
});

test("the last trace is tied to its request with Reveal in Finder; a failure says why", () => {
  const trace = { path: "/Users/someone/Traces/orvlet-engine-20261006-190000.gputrace", requestId, bytes: 52_428_800, startedAt: 1_800_000_000, finishedAt: 1_800_000_001 };
  const text = gpuCaptureOutcomeText(trace, recent);
  assert.match(text, /Last trace at .*: \/Users\/someone\/Traces\/orvlet-engine-20261006-190000\.gputrace \(/u);
  assert.match(text, /Request 0f8f4d4e \(POST \/v1\/chat\/completions, completed, 48 output tokens\)\./u);
  const html = card({ kind: "ready" }, { last: trace });
  assert.match(html, /Reveal in Finder/u);
  const failed = gpuCaptureOutcomeText({ error: "The capture was cancelled; its partial trace was removed.", requestId }, []);
  assert.match(failed, /ended without a trace: The capture was cancelled; its partial trace was removed\. Request 0f8f4d4e\./u);
  assert.doesNotMatch(card({ kind: "ready" }, { last: { error: "Metal did not write a trace." } }), /Reveal in Finder/u);
});

test("the monitor snapshot carries the capture status and tolerates engines without it", () => {
  const base = {
    metrics: {
      startedAt: 1, uptimeSeconds: 1,
      totals: { requests: 0, completed: 0, rejected: 0, failed: 0, cancelled: 0, generationRequests: 0, promptTokens: 0,
        cachedPromptTokens: 0, outputTokens: 0, promptCacheHits: 0, promptCacheReuseRatio: 0 },
      live: { generating: false, model: null, tokensPerSecond: null, outputTokens: 0 },
      recent: [],
    },
    system: { physicalBytes: 1 },
    logs: [],
  };
  assert.equal(orvletEngineMonitorSnapshotSchema.parse(base).gpuCapture, undefined);
  const parsed = orvletEngineMonitorSnapshotSchema.parse({ ...base, gpuCapture: status({ last: { path: "/a.gputrace", requestId } }) });
  assert.equal(parsed.gpuCapture?.last?.path, "/a.gputrace");
  assert.equal(orvletEngineMonitorSnapshotSchema.safeParse({ ...base, gpuCapture: { ...status(), capturingRequestId: "x" } }).success, false);
});
