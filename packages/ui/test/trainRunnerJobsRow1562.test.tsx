import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, OrvletEngineModel, TrainingRequest } from "@orvlet/shared";
import type { RunnerTrainingJob, RunnerTrainingReview, RunnerTrainingView } from "@orvlet/shared/train-and-export";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainRunnerJobsRow1562 } from "../src/settings/model-library/TrainRunnerJobsRow1562.js";
import type { TrainCall } from "../src/settings/model-library/TrainTab.js";

const document = testDom.window.document;
// Radix Select scrolls the chosen option into view; jsdom has no layout.
testDom.window.HTMLElement.prototype.scrollIntoView ??= () => {};
const flush = async () => act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
async function click(element: HTMLElement) {
  await act(async () => element.click());
  await flush();
}
async function fill(element: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(element, value);
    element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}
async function choose(testId: string, text: RegExp) {
  await click(document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!);
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => text.test(item.textContent ?? ""));
  assert.ok(option, `option ${text}`);
  await click(option);
}

const IDENTITY = "ssh://runner/~/orvlet-training";
const model: OrvletEngineModel = { id: "orvlet/smol", name: "SmolLM", source: "test", format: "mlx", path: "/models/smol", sizeBytes: 1, kind: "chat", readiness: "ready" };

test("Runner training jobs: nothing is sent before the reviewed upload, the typed identity and the approval match", async () => {
  const requests: TrainingRequest[] = [];
  let review: RunnerTrainingReview | undefined;
  let job: RunnerTrainingJob | undefined;
  const view = (): RunnerTrainingView => ({
    environments: [{ name: "trainer", identity: IDENTITY, python: "/opt/orvlet-py/bin/python" }],
    jobs: job ? [job] : [],
    reviews: review && !job ? [review] : [],
  });
  const call: TrainCall = async (request) => {
    requests.push(request);
    if (request.op === "reviewRunnerTrainingUpload") {
      review = {
        id: "c5f64113-7929-49f4-a99d-69c2817953df", environment: "trainer", identity: IDENTITY, workload: request.workload, modelId: "orvlet/smol", datasetName: "train.jsonl",
        datasetSHA256: "b".repeat(64), trainExamples: 20, validExamples: 4, files: [{ role: "data", name: "inputs/data/train.jsonl", bytes: 100, sha256: "c".repeat(64) }],
        totalBytes: 100, uploadSHA256: "d".repeat(64), createdAt: 1,
      };
    }
    if (request.op === "submitRunnerTrainingJob") {
      job = {
        id: "d334276d-c33f-463b-97a5-34dc65ba7f0d", remoteId: "t-0123456789ab", environment: "trainer", identity: IDENTITY, reviewId: review!.id, workload: review!.workload,
        modelId: "orvlet/smol", datasetName: "train.jsonl", datasetSHA256: "b".repeat(64), trainExamples: 20, validExamples: 4, uploadSHA256: "d".repeat(64), uploadBytes: 100, uploadFiles: 1,
        budget: request.budget, retention: request.retention, state: "succeeded", progress: { iteration: 12, iterations: 12, trainLoss: 0.5 },
        remote: { state: "succeeded", manifestSHA256: "e".repeat(64), wallSeconds: 30, cpuSeconds: 29 }, events: [{ at: 1, kind: "succeeded", message: "The runner reports the training succeeded." }], createdAt: 1, updatedAt: 1,
      };
    }
    return { ok: true, runnerTraining: view() };
  };
  const platform = { selectFile: async () => "/data/train.jsonl" } as unknown as IPlatformService;
  const root = createRoot(document.getElementById("root")!);
  const input = (label: string) => document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  const byTestId = <T extends HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`)!;
  try {
    await act(async () => root.render(<PlatformProvider platform={platform}><TrainRunnerJobsRow1562 call={call} models={[model]} disabled={false} /></PlatformProvider>));
    await flush();
    assert.deepEqual(requests.map((item) => item.op), ["listRunnerTraining"], "opening the card only reads local state");
    await choose("runner-training-environment", /trainer/u);
    await choose("runner-training-model", /SmolLM/u);
    await click(byTestId("runner-training-dataset"));
    await fill(input("Iterations"), "12");
    await click(byTestId<HTMLButtonElement>("runner-training-review"));
    const reviewRequest = requests.find((item) => item.op === "reviewRunnerTrainingUpload");
    assert.ok(reviewRequest && reviewRequest.op === "reviewRunnerTrainingUpload");
    assert.equal(reviewRequest.workload.kind, "sft-lora");
    assert.equal(reviewRequest.workload.kind === "sft-lora" && reviewRequest.workload.hyperparameters.iterations, 12);
    const approval = byTestId("runner-training-approval");
    assert.match(approval.textContent ?? "", new RegExp(`d{64}`, "u"), "the upload digest is shown");
    assert.match(approval.textContent ?? "", /ssh:\/\/runner/u);
    const send = byTestId<HTMLButtonElement>("runner-training-submit");
    assert.equal(send.disabled, true);
    await fill(byTestId<HTMLInputElement>("runner-training-confirm"), "ssh://elsewhere/~/x");
    await click(input("Approve upload"));
    assert.equal(byTestId<HTMLButtonElement>("runner-training-submit").disabled, true, "a different identity keeps Send disabled");
    await fill(byTestId<HTMLInputElement>("runner-training-confirm"), IDENTITY);
    await fill(input("Wall-clock limit (minutes)"), "45");
    assert.equal(byTestId<HTMLButtonElement>("runner-training-submit").disabled, false);
    assert.equal(requests.some((item) => item.op === "submitRunnerTrainingJob"), false, "nothing was sent yet");
    await click(byTestId<HTMLButtonElement>("runner-training-submit"));
    const submit = requests.find((item) => item.op === "submitRunnerTrainingJob");
    assert.ok(submit && submit.op === "submitRunnerTrainingJob");
    assert.deepEqual([submit.confirmIdentity, submit.uploadSHA256, submit.budget.maxMinutes, submit.retention, submit.approveUpload], [IDENTITY, "d".repeat(64), 45, "keep-on-runner", true]);
    await flush();
    assert.match(document.body.textContent ?? "", /Iteration 12 of 12/u);
    await click(byTestId<HTMLButtonElement>("runner-job-import"));
    assert.ok(requests.some((item) => item.op === "importRunnerTrainingOutputs"));
  } finally {
    await act(async () => root.unmount());
  }
});

test("Runner training jobs: an image adapter job offers the evaluation on this Mac, not Library admission", async () => {
  const job: RunnerTrainingJob = {
    id: "d334276d-c33f-463b-97a5-34dc65ba7f0e", remoteId: "t-0123456789ac", environment: "trainer", identity: IDENTITY, reviewId: "c5f64113-7929-49f4-a99d-69c2817953de",
    workload: { kind: "diffusion-lora", modelPath: "/models/klein", runnerModelPath: "/models/klein", datasetPath: "/data/caption", rank: 8, alpha: 8, steps: 40, learningRate: 0.0001, resolution: 256, seed: 0, device: "cpu", dtype: "bfloat16", gradientCheckpointing: false },
    modelId: "klein", datasetName: "caption", datasetSHA256: "b".repeat(64), trainExamples: 16, validExamples: 4, uploadSHA256: "d".repeat(64), uploadBytes: 100, uploadFiles: 3,
    budget: { maxMinutes: 200 }, retention: "delete-after-import", state: "succeeded", events: [], createdAt: 1, updatedAt: 1,
    imported: { directory: "/x/outputs", manifestSHA256: "e".repeat(64), files: [], importedAt: 2, adapterSHA256: "f".repeat(64), tensorCount: 240 },
    evaluation: { improved: true, zeroScaleIdentity: true, baseLoss: 0.47, adapterLoss: 0.16, basePixelMSE: 0.07, adapterPixelMSE: 0.05, directory: "/x/evaluation", evaluatedAt: 3 },
  };
  const requests: TrainingRequest[] = [];
  const call: TrainCall = async (request) => {
    requests.push(request);
    return { ok: true, runnerTraining: { environments: [{ name: "trainer", identity: IDENTITY, python: "python3" }], jobs: [job], reviews: [] } };
  };
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(<PlatformProvider platform={{} as IPlatformService}><TrainRunnerJobsRow1562 call={call} models={[]} disabled={false} /></PlatformProvider>));
    await flush();
    assert.match(document.querySelector('[data-testid="runner-job-evaluation"]')?.textContent ?? "", /Accepted on this Mac: held-out flow loss 0\.4700 → 0\.1600/u);
    assert.equal(document.querySelector('[data-testid^="runner-admit-"]'), null, "no Library admission for an image adapter");
    await click(document.querySelector<HTMLButtonElement>('[data-testid="runner-job-evaluate"]')!);
    assert.ok(requests.some((item) => item.op === "evaluateRunnerTrainingAdapter"));
  } finally {
    await act(async () => root.unmount());
  }
});
