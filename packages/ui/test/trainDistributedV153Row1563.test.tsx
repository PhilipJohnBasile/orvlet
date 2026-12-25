import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingRequest, TrainingResult, TrainingStateView } from "@orvlet/shared";
import type { DistributedRunSummary } from "@orvlet/shared/train-and-export";
import { TrainTab } from "../src/settings/model-library/TrainTab.js";
import { TestProviders } from "./providerTestHarness.js";
import { buildDistributedRequest } from "../src/settings/model-library/TrainDistributedV153Row1563.js";

const model = { id: "orvlet/base", name: "Base", source: "orvlet", format: "mlx", path: "/models/base", sizeBytes: 100, kind: "chat", readiness: "ready" } as const;

const readyState = {
  addon: {
    python: "/python",
    managed: false,
    managedPath: "/data/training/python",
    assessment: {
      python: "3.14.0",
      executable: "/python",
      prefix: "/python-env",
      virtualEnvironment: true,
      machine: "arm64",
      packages: { mlx: "0.32.0", "mlx-lm": "0.31.3" },
      training: { ok: true },
      ggufConversion: { ok: false, reason: "Not installed" },
    },
  },
  jobs: [],
  adapters: [],
  converterAvailable: false,
  engineAvailable: false,
  modelsDirectory: "/models",
} as unknown as TrainingStateView;

const summary = (patch: Partial<DistributedRunSummary> = {}): DistributedRunSummary => ({
  jobId: "dist-20261014000000-abc123",
  status: "completed",
  reason: null,
  startedAt: 1,
  finishedAt: 2,
  workload: "selfcheck",
  modelId: null,
  datasetName: null,
  ranks: [
    { rank: 0, route: "local", host: null },
    { rank: 1, route: "ssh", host: "mac-b.local" },
  ],
  steps: 4,
  stepsApplied: 4,
  epochs: 1,
  recoveries: 0,
  firstLoss: 0.5,
  lastLoss: 0.25,
  modelRevision: "a".repeat(64),
  dataRevision: "b".repeat(64),
  finalParamsDigest: "c".repeat(64),
  checkpointDir: "/data/training/distributed/x/checkpoints",
  journal: [{ at: 1, epoch: 1, kind: "step-applied", rank: null, step: 3, detail: "loss 0.250000" }],
  ...patch,
});

const click = (element: Element | null) => act(async () => element?.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));

async function openComputeSection(container: HTMLElement) {
  const trigger = container.querySelector<HTMLElement>('[data-testid="train-subtab-select"]');
  assert.ok(trigger);
  await act(async () => trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  const option = document.querySelector<HTMLElement>('[data-testid="train-subtab-compute"]');
  assert.ok(option);
  await click(option);
}

test("buildDistributedRequest declares local and ssh ranks and refuses incomplete forms", () => {
  const base = { workload: "selfcheck" as const, model: "", dataset: null, localRanks: "1", hosts: "mac-b.local", remotePython: "/usr/bin/python3", remoteScript: "/x/rank.py", steps: "6", learningRate: "0.1", requestId: "0b6c1d8e-76a0-4a52-9b3a-1d6d7e6e0a11" };
  const built = buildDistributedRequest(base);
  assert.ok("request" in built);
  assert.deepEqual(built.request.ranks, [{ route: "local", host: null }, { route: "ssh", host: "mac-b.local" }]);
  assert.deepEqual(built.request.remote, { python: "/usr/bin/python3", workerScript: "/x/rank.py" });
  assert.ok("problem" in buildDistributedRequest({ ...base, hosts: "" }), "one rank is not distributed");
  assert.ok("problem" in buildDistributedRequest({ ...base, remotePython: "python3" }), "remote paths must be absolute");
  assert.ok("problem" in buildDistributedRequest({ ...base, steps: "0" }));
  assert.ok("problem" in buildDistributedRequest({ ...base, learningRate: "-1" }));
  assert.ok("problem" in buildDistributedRequest({ ...base, workload: "sft-lora" }), "a LoRA run needs a model and a dataset");
  const sft = buildDistributedRequest({ ...base, workload: "sft-lora", model: "orvlet/base", dataset: "/tmp/data.jsonl", hosts: "", localRanks: "2" });
  assert.ok("request" in sft && sft.request.workload.kind === "sft-lora" && sft.request.remote === undefined);
});

test("the Train tab offers a distributed run, sends the validated request and shows the run with its journal", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  let finishRun: ((value: TrainingResult) => void) | undefined;
  const platform = {
    selectFile: async () => "/tmp/data.jsonl",
    trainAndExport: async (request: TrainingRequest): Promise<TrainingResult> => {
      calls.push(request);
      if (request.op === "state") return { ok: true, state: readyState };
      if (request.op === "listDistributedRuns") return { ok: true, distributedRuns: finishRun ? [] : [summary()] };
      if (request.op === "runDistributedTraining") return new Promise((resolve) => (finishRun = resolve));
      if (request.op === "cancelDistributedTraining") return { ok: true };
      return { ok: true };
    },
  } as unknown as IPlatformService;
  try {
    await act(async () =>
      root.render(
        <TestProviders platform={platform}>
          <TrainTab active models={[model]} onLibraryChanged={() => {}} onReveal={() => {}} />
        </TestProviders>,
      ),
    );
    await openComputeSection(container);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const card = container.querySelector('[data-testid="train-distributed"]');
    assert.ok(card, "the Distributed run card appears with a ready Python add-on");
    assert.equal(container.querySelectorAll('[data-testid="train-distributed-run-row"]').length, 1);
    assert.match(card!.textContent ?? "", /2 ranks \(1 remote\)/u);
    assert.match(card!.textContent ?? "", /loss 0\.5000 → 0\.2500/u);
    assert.match(card!.textContent ?? "", /Journal \(1\)/u);

    // The form refuses a single rank without calling Main.
    const ranks = container.querySelector<HTMLInputElement>('[aria-label="Local ranks"]')!;
    const setValue = (element: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(element, value);
      element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    };
    await act(async () => setValue(ranks, "1"));
    await click(container.querySelector('[data-testid="train-distributed-run"]'));
    assert.match(container.querySelector('[data-testid="train-distributed-error"]')?.textContent ?? "", /at least two ranks/u);
    assert.equal(calls.filter((request) => request.op === "runDistributedTraining").length, 0);

    await act(async () => setValue(ranks, "2"));
    await click(container.querySelector('[data-testid="train-distributed-run"]'));
    const submitted = calls.find((request) => request.op === "runDistributedTraining");
    assert.ok(submitted && submitted.op === "runDistributedTraining");
    assert.deepEqual(submitted.ranks, [{ route: "local", host: null }, { route: "local", host: null }]);
    assert.equal(submitted.workload.kind, "selfcheck");
    assert.equal(submitted.steps, 8);
    assert.ok(container.querySelector('[data-testid="train-distributed-cancel"]'), "a running job can be cancelled");
    assert.equal(container.querySelector<HTMLButtonElement>('[data-testid="train-distributed-run"]')!.disabled, true);

    await click(container.querySelector('[data-testid="train-distributed-cancel"]'));
    const cancel = calls.find((request) => request.op === "cancelDistributedTraining");
    assert.ok(cancel && cancel.op === "cancelDistributedTraining" && cancel.requestId === submitted.requestId);

    await act(async () => finishRun?.({ ok: true, distributedRun: summary({ status: "cancelled", reason: "cancelled" }) }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.equal(container.querySelector('[data-testid="train-distributed-cancel"]'), null);
    assert.equal(container.querySelector<HTMLButtonElement>('[data-testid="train-distributed-run"]')!.disabled, false);
  } finally {
    await act(async () => root.unmount());
  }
});

test("row 1563: a dead-sshd run's exit 255 reason is shown on the Train card, never as success", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const failed = summary({
    status: "failed",
    reason: "rank 1 ended (code 255, signal null)",
    stepsApplied: 0,
    journal: [{ at: 1, epoch: 1, kind: "rank-failed", rank: 1, step: null, detail: "exited: rank 1 ended (code 255, signal null)" }],
  });
  const platform = {
    trainAndExport: async (request: TrainingRequest): Promise<TrainingResult> => {
      if (request.op === "state") return { ok: true, state: readyState };
      if (request.op === "listDistributedRuns") return { ok: true, distributedRuns: [failed] };
      return { ok: true, distributedRuns: [] };
    },
  } as unknown as IPlatformService;
  try {
    await act(async () =>
      root.render(
        <TestProviders platform={platform}>
          <TrainTab active models={[model]} onLibraryChanged={() => {}} onReveal={() => {}} />
        </TestProviders>,
      ),
    );
    await openComputeSection(container);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const card = container.querySelector('[data-testid="train-distributed"]');
    assert.ok(card, "the Distributed run card appears");
    const row = container.querySelector('[data-testid="train-distributed-run-row"]');
    assert.ok(row, "the failed run is listed");
    assert.match(row!.textContent ?? "", /code 255/u, "the ssh exit code is visible on the card");
    assert.doesNotMatch(row!.textContent ?? "", /completed/iu, "the failed run is not presented as success");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a failed distributed run shows Main's reason as text", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const platform = {
    trainAndExport: async (request: TrainingRequest): Promise<TrainingResult> => {
      if (request.op === "state") return { ok: true, state: readyState };
      if (request.op === "runDistributedTraining") return { ok: false, error: "A distributed training run is already running." };
      return { ok: true, distributedRuns: [] };
    },
  } as unknown as IPlatformService;
  try {
    await act(async () =>
      root.render(
        <TestProviders platform={platform}>
          <TrainTab active models={[model]} onLibraryChanged={() => {}} onReveal={() => {}} />
        </TestProviders>,
      ),
    );
    await openComputeSection(container);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    await click(container.querySelector('[data-testid="train-distributed-run"]'));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.match(container.querySelector('[data-testid="train-distributed-error"]')?.textContent ?? "", /already running/u);
  } finally {
    await act(async () => root.unmount());
  }
});
