import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { trainingRequestSchema } from "@orvlet/shared";
import type { MetalKernelRunResult, TrainingRequest, TrainingResult, TrainingStateView } from "@orvlet/shared";
import { TrainMetalKernelCard } from "../src/settings/model-library/TrainMetalKernelCard.js";

const state = {
  addon: { managed: false, managedPath: "/data/training/python" },
  jobs: [],
  adapters: [],
  converterAvailable: false,
  engineAvailable: true,
  modelsDirectory: "/models",
} satisfies TrainingStateView;

const completed = (requestId: string): MetalKernelRunResult => ({
  requestId,
  status: "completed",
  exitCode: 0,
  signal: null,
  elapsedMs: 420,
  resultJson: '{"tag":"orvlet.metal-kernel","outputs":[{"values":[1,2.7182817,7.389056,20.085537]}]}',
  resultTruncated: false,
  diagnostics: "",
  diagnosticsTruncated: false,
});

async function settle() {
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

test("Run kernel needs a fresh approval each run and sends exactly the edited request", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    return request.op === "runMetalKernel" ? { ok: true, metalKernel: completed(request.requestId) } : { ok: true };
  };
  try {
    await act(async () => root.render(<TrainMetalKernelCard state={state} call={call} />));
    const run = () => container.querySelector<HTMLButtonElement>('[data-testid="train-metal-kernel-run"]')!;
    const approve = () => container.querySelector<HTMLButtonElement>('[data-testid="train-metal-kernel-approve"]')!;
    assert.equal(run().disabled, true, "no run without approval");
    assert.match(container.textContent ?? "", /claims no speed gain/u);

    const editor = container.querySelector<HTMLTextAreaElement>('[data-testid="train-metal-kernel-request"]')!;
    const edited = editor.value.replace("elementwise_exp", "my_kernel");
    const setValue = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(editor, edited);
      editor.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => approve().click());
    assert.equal(run().disabled, false);
    await act(async () => run().click());
    await settle();

    const sent = calls.at(-1);
    assert.equal(sent?.op, "runMetalKernel");
    assert.equal(sent?.op === "runMetalKernel" && sent.request, edited);
    assert.equal(sent?.op === "runMetalKernel" && sent.approved, true);
    assert.equal(trainingRequestSchema.safeParse(sent).success, true);
    const result = container.querySelector('[data-testid="train-metal-kernel-result"]');
    assert.equal(result?.getAttribute("data-status"), "completed");
    assert.match(container.querySelector('[data-testid="train-metal-kernel-output"]')?.textContent ?? "", /20\.085537/u);
    assert.equal(run().disabled, true, "the approval is spent by the run");
  } finally {
    await act(async () => root.unmount());
  }
});

test("Cancel is offered while a run is pending, targets that run and shows the cancelled status", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  let finishRun: ((result: TrainingResult) => void) | undefined;
  const call = (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    if (request.op === "runMetalKernel") return new Promise((resolve) => (finishRun = resolve));
    return Promise.resolve({ ok: true });
  };
  try {
    await act(async () => root.render(<TrainMetalKernelCard state={state} call={call} />));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="train-metal-kernel-approve"]')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="train-metal-kernel-run"]')!.click());
    const cancel = container.querySelector<HTMLButtonElement>('[data-testid="train-metal-kernel-cancel"]');
    assert.ok(cancel, "Cancel appears while the kernel runs");
    assert.equal(container.querySelector<HTMLTextAreaElement>('[data-testid="train-metal-kernel-request"]')!.disabled, true);
    await act(async () => cancel.click());
    const runCall = calls.find((request) => request.op === "runMetalKernel");
    const cancelCall = calls.find((request) => request.op === "cancelMetalKernel");
    assert.ok(runCall?.op === "runMetalKernel" && cancelCall?.op === "cancelMetalKernel");
    assert.equal(cancelCall.requestId, runCall.requestId);
    await act(async () => finishRun?.({ ok: true, metalKernel: { ...completed(runCall.requestId), status: "cancelled", exitCode: null, signal: "SIGTERM", resultJson: "" } }));
    await settle();
    assert.equal(container.querySelector('[data-testid="train-metal-kernel-result"]')?.getAttribute("data-status"), "cancelled");
    assert.equal(container.querySelector('[data-testid="train-metal-kernel-cancel"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a failed run shows the Engine's diagnostic and the card is hidden without the Engine", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    if (request.op !== "runMetalKernel") return { ok: true };
    return { ok: true, metalKernel: { ...completed(request.requestId), status: "failed", exitCode: 1, resultJson: "", diagnostics: "kernel_failed: error: use of undeclared identifier 'valu'" } };
  };
  try {
    await act(async () => root.render(<TrainMetalKernelCard state={state} call={call} />));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="train-metal-kernel-approve"]')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="train-metal-kernel-run"]')!.click());
    await settle();
    assert.equal(container.querySelector('[data-testid="train-metal-kernel-result"]')?.getAttribute("data-status"), "failed");
    assert.match(container.querySelector('[data-testid="train-metal-kernel-diagnostics"]')?.textContent ?? "", /undeclared identifier/u);
    await act(async () => root.render(<TrainMetalKernelCard state={{ ...state, engineAvailable: false }} call={call} />));
    assert.equal(container.querySelector('[data-testid="train-metal-kernel"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});
