import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import type { TensorParallelConfig, TensorParallelState } from "@orvlet/shared/tensor-parallel";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TensorParallelCard } from "../src/settings/model-library/TensorParallelCard.js";

const serving: TensorParallelState = {
  process: "serving", origin: "http://127.0.0.1:50123", model: "tensor-parallel/mlx-community--Qwen3-0.6B-bf16",
  baseline: { state: "idle" },
  lastRun: {
    ok: true, strategy: "row1633-megatron-tp-v1", groupID: "one-mac-tp", size: 2, profileCommunication: true, requestIndex: 1,
    promptTokens: 18, outputTokens: 48, finishReason: "length", timeToFirstTokenSeconds: 0.06, decodeTokensPerSecond: 21.25,
    meanDecodeStepMilliseconds: [46.5, 19.25, 26.75, 58], steps: 48, collectives: 2784, collectiveBytes: 15_042_560,
    ranksAgreeOnHiddenStates: true,
    ranks: [
      { rank: 0, heads: [0, 8], kvHeads: [0, 4], intermediate: [0, 1536], holdsEmbeddingAndHead: true, heldWeightBytes: 751_697_920,
        peakMemoryBytes: 773_586_952, stepsServed: 48 },
      { rank: 1, heads: [8, 16], kvHeads: [4, 8], intermediate: [1536, 3072], holdsEmbeddingAndHead: false, heldWeightBytes: 440_530_944,
        peakMemoryBytes: 455_000_000, stepsServed: 48 },
    ],
  },
  singleProcess: { decodeTokensPerSecond: 240.5, prefillSeconds: 0.02, tokensCompared: 48, tokensMatched: 48, maximumLogitDifference: 0.5 },
  layerSharded: { placementSource: "row1197-planner", plannerMemoryBytes: [1, 1], promptTokens: 18, outputTokens: 48,
    timeToFirstTokenSeconds: 0.04, decodeTokensPerSecond: 155.5, meanDecodeStepMilliseconds: [3, 0.5, 1, 2], measuredAt: "2026-10-20T00:00:00Z",
    ranks: [{ rank: 0, firstLayer: 0, endLayerExclusive: 14, holdsEmbeddingAndHead: true, loadedWeightBytes: 1, peakMemoryBytes: 1, stepsServed: 48 },
      { rank: 1, firstLayer: 14, endLayerExclusive: 28, holdsEmbeddingAndHead: false, loadedWeightBytes: 1, peakMemoryBytes: 1, stepsServed: 48 }] },
};

function setValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = element instanceof testDom.window.HTMLTextAreaElement ? testDom.window.HTMLTextAreaElement.prototype : testDom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

test("tensor parallel starts only on Start serving, shows measured numbers beside both baselines, and a lost peer as a cancelled request", async () => {
  let state: TensorParallelState = { process: "stopped", baseline: { state: "idle" } };
  const started: TensorParallelConfig[] = [];
  const platform = {
    getTensorParallelState: async () => structuredClone(state),
    startTensorParallel: async (config: TensorParallelConfig) => { started.push(config); state = structuredClone(serving); return structuredClone(state); },
    stopTensorParallel: async () => { state = { process: "stopped", baseline: { state: "idle" } }; return state; },
    sendTensorParallelPrompt: async () => ({ ok: false, cancelled: true,
      failure: { code: "peer_lost", message: "A ring collective failed: connection reset" } }),
    runTensorParallelBaseline: async () => state,
  } as unknown as IPlatformService;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const find = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  try {
    await act(async () => root.render(
      <OrvletIntlProvider><PlatformProvider platform={platform}><TensorParallelCard active visible /></PlatformProvider></OrvletIntlProvider>));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    assert.match(find("tensor-parallel-state")!.textContent ?? "", /Nothing listens until you press Start serving/);
    assert.equal((find("tensor-parallel-start") as HTMLButtonElement).disabled, true, "nothing to start without the three paths");
    assert.match(find("tensor-parallel-backend")!.textContent ?? "", /Ring \(authenticated TLS, default\)/u);
    assert.match(find("tensor-parallel-plan")!.textContent ?? "", /authenticated TLS ring/u);
    assert.equal(find("tensor-parallel-jaccl"), null);
    await act(async () => {
      setValue(find("tensor-parallel-group-file") as HTMLInputElement, "/tp/group.json");
      setValue(find("tensor-parallel-psk-file") as HTMLInputElement, "/tp/tp.psk");
      setValue(find("tensor-parallel-model-dir") as HTMLInputElement, "/models/qwen");
    });
    assert.equal(started.length, 0);
    await act(async () => { (find("tensor-parallel-start") as HTMLButtonElement).click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    assert.deepEqual(started, [{ backend: "ring", groupFile: "/tp/group.json", pskFile: "/tp/tp.psk", modelDir: "/models/qwen", profileCommunication: true, reference: false }]);
    assert.match(find("tensor-parallel-state")!.textContent ?? "", /Serving tensor-parallel\/mlx-community--Qwen3-0.6B-bf16 through the authenticated ring/);
    assert.equal(find("tensor-parallel-tp-rate")!.textContent, "21.3 tok/s");
    assert.equal(find("tensor-parallel-single-rate")!.textContent, "240.5 tok/s");
    assert.equal(find("tensor-parallel-layer-rate")!.textContent, "155.5 tok/s");
    assert.match(find("tensor-parallel-tp-step")!.textContent ?? "", /46\.50 ms \(compute 19\.25 ms, collective 26\.75 ms, 58 collectives\)/);
    assert.match(find("tensor-parallel-row-layer")!.textContent ?? "", /planner placement/);
    assert.match(find("tensor-parallel-rank-1")!.textContent ?? "", /holds 420 MB of weights, peak memory 434 MB/);
    assert.match(find("tensor-parallel-rank-0")!.textContent ?? "", /with embedding and head/);
    await act(async () => { (find("tensor-parallel-send") as HTMLButtonElement).click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    assert.equal(find("tensor-parallel-answer-error")!.textContent, "Request cancelled: Peer lost: A ring collective failed: connection reset");
  } finally {
    await act(async () => root.unmount());
  }
});

test("row 2399: choosing JACCL reveals its two inputs and previews the real hardware requirement", async () => {
  const platform = {
    getTensorParallelState: async () => ({ process: "stopped", baseline: { state: "idle" } }),
    startTensorParallel: async () => ({ process: "stopped", baseline: { state: "idle" } }),
    stopTensorParallel: async () => ({ process: "stopped", baseline: { state: "idle" } }),
    runTensorParallelBaseline: async () => ({ process: "stopped", baseline: { state: "idle" } }),
  } as unknown as IPlatformService;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const find = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  try {
    await act(async () => root.render(
      <OrvletIntlProvider><PlatformProvider platform={platform}><TensorParallelCard active visible /></PlatformProvider></OrvletIntlProvider>));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    const proto = testDom.window.HTMLElement.prototype as unknown as Record<string, unknown>;
    proto.hasPointerCapture = () => false;
    proto.releasePointerCapture = () => {};
    proto.scrollIntoView = () => {};
    const trigger = find("tensor-parallel-backend") as HTMLButtonElement;
    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes("JACCL"));
    assert.ok(option, "JACCL option should appear");
    await act(async () => {
      option.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.match(trigger.textContent ?? "", /JACCL/u);
    assert.match(find("tensor-parallel-plan")!.textContent ?? "", /JACCL RDMA.*Thunderbolt 5.*direct Thunderbolt.*macOS RDMA enabled.*RDMA in Recovery/u);
    assert.match(find("tensor-parallel-plan")!.textContent ?? "", /MTP: off/u);
    assert.ok(find("tensor-parallel-jaccl-devices"));
    assert.ok(find("tensor-parallel-jaccl-coordinator"));
    assert.equal((find("tensor-parallel-baseline") as HTMLButtonElement).disabled, true, "the baseline stays on the ring");

    // Row 2455: entering a self-assigned link-local coordinator warns without blocking Start serving.
    await act(async () => {
      setValue(find("tensor-parallel-group-file") as HTMLInputElement, "/tp/group.json");
      setValue(find("tensor-parallel-psk-file") as HTMLInputElement, "/tp/tp.psk");
      setValue(find("tensor-parallel-model-dir") as HTMLInputElement, "/models/qwen");
      setValue(find("tensor-parallel-jaccl-devices") as HTMLInputElement, "/tp/devices.json");
      setValue(find("tensor-parallel-jaccl-coordinator") as HTMLInputElement, "169.254.80.1:50000");
    });
    assert.match(find("tensor-parallel-link-warnings")!.textContent ?? "", /self-assigned link-local/u);
    assert.equal((find("tensor-parallel-start") as HTMLButtonElement).disabled, false, "advisory link warnings do not block Start serving");

    // Switching to an IPv6 fe80:: link-local coordinator also warns; a fixed address clears it.
    await act(async () => {
      setValue(find("tensor-parallel-jaccl-coordinator") as HTMLInputElement, "[fe80::1]:50000");
    });
    assert.match(find("tensor-parallel-link-warnings")!.textContent ?? "", /fe80::1/u);
    await act(async () => {
      setValue(find("tensor-parallel-jaccl-coordinator") as HTMLInputElement, "192.168.77.1:50000");
    });
    assert.equal(find("tensor-parallel-link-warnings"), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("row 2455: Main-projected Wi-Fi link warnings render in TensorParallelCard", async () => {
  const platform = {
    getTensorParallelState: async () => ({
      process: "stopped",
      baseline: { state: "idle" },
      linkWarnings: ["Rank 0 (10.0.0.5) is on this Mac's Wi-Fi (en0). A Wi-Fi link is far slower than Thunderbolt and will limit decode speed."],
    }),
    startTensorParallel: async () => ({ process: "stopped", baseline: { state: "idle" } }),
    stopTensorParallel: async () => ({ process: "stopped", baseline: { state: "idle" } }),
    runTensorParallelBaseline: async () => ({ process: "stopped", baseline: { state: "idle" } }),
  } as unknown as IPlatformService;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <OrvletIntlProvider><PlatformProvider platform={platform}><TensorParallelCard active visible /></PlatformProvider></OrvletIntlProvider>));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    assert.match(container.querySelector('[data-testid="tensor-parallel-link-warnings"]')?.textContent ?? "", /Wi-Fi \(en0\)/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("the group is absent without the desktop platform operations", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <OrvletIntlProvider><PlatformProvider platform={{} as IPlatformService}><TensorParallelCard active visible /></PlatformProvider></OrvletIntlProvider>));
    assert.equal(container.querySelector('[data-testid="tensor-parallel"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});
