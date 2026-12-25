import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletEngineModel, TrainingRequest, TrainingResult, TrainingStateView } from "@orvlet/shared";
import { TrainModelSurgery } from "../src/settings/model-library/TrainModelSurgery.js";
import { describePruneCut, describeStackGrowth, parseLayerRanges, parseNumber, parseTokenList, parseWeights, surgeryRequest } from "../src/settings/model-library/trainSurgeryModel.js";

const chat = (id: string) => ({ id, name: id, source: "library", format: "safetensors", path: `/m/${id}`, sizeBytes: 1, kind: "chat", readiness: "ready" }) satisfies OrvletEngineModel;
const state = { addon: { python: "/p", managed: false, managedPath: "/d", assessment: { python: "3", executable: "/p", training: { ok: true }, ggufConversion: { ok: true }, coremlPalettization: { ok: true }, packages: {} } }, jobs: [], adapters: [], converterAvailable: false, engineAvailable: true, modelsDirectory: "/m" } as unknown as TrainingStateView;

test("range and weight parsing", () => {
  assert.deepEqual(parseLayerRanges("0:20, 8:28"), [[0, 20], [8, 28]]);
  assert.throws(() => parseLayerRanges(""), /at least one/u);
  assert.throws(() => parseLayerRanges("0-20"), /START:END/u);
  assert.deepEqual(parseWeights("0.5, 0.5", 2), [0.5, 0.5]);
  assert.equal(parseWeights("", 2), undefined);
  assert.throws(() => parseWeights("1", 2), /one per checkpoint/u);
});

test("number and token list parsing", () => {
  assert.equal(parseNumber(" 2.5 ", "Factor"), 2.5);
  assert.throws(() => parseNumber("", "Factor"), /Factor must be a number/u);
  assert.throws(() => parseNumber("abc", "Factor"), /must be a number/u);
  assert.deepEqual(parseTokenList("<a>, <b>,,"), ["<a>", "<b>"]);
  assert.throws(() => parseTokenList(" , "), /at least one/u);
});

test("request building and result wording", () => {
  assert.equal(surgeryRequest("build", { kind: "stack", model: "a", ranges: [[0, 2]] }, " out ").name, "out");
  assert.equal(surgeryRequest("preview", { kind: "stack", model: "a", ranges: [[0, 2]] }).name, undefined);
  const growth = describeStackGrowth({ layersBefore: 4, layersAfter: 6, parametersBefore: 100, parametersAfter: 150, weightBytesBefore: 2048, weightBytesAfter: 3072, kvCacheBytesPerTokenBefore: 1024, kvCacheBytesPerTokenAfter: 1536 });
  assert.match(growth[0] ?? "", /4 -> 6 layers/u);
  assert.match(growth[1] ?? "", /\+50\.0%/u);
  assert.equal(growth.length, 4);
  const cut = describePruneCut({ layersBefore: 4, layersAfter: 2, ranking: [], removedLayers: [1, 2], predictedLossChange: 0.1, measuredRankingLossChange: 0.12, measuredHeldOutLossChange: -0.01 });
  assert.match(cut[1] ?? "", /Predicted loss change \+0\.1000; measured \+0\.1200 .* -0\.0100/u);
});

async function choose(label: string, value: string) {
  const trigger = testDom.window.document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  assert.ok(trigger, `missing ${label} select`);
  await act(async () => trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === value);
  assert.ok(option, `missing ${value} option`);
  await act(async () => option.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
}

async function fill(label: string, value: string) {
  const input = testDom.window.document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
  assert.ok(input, `missing ${label} input`);
  const setValue = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(input, value);
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

test("the card previews a stack, builds it, and shows the engine refusal", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const seen: TrainingRequest[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    seen.push(request);
    if (request.op === "modelSurgery" && request.mode === "preview") {
      return { ok: true, surgery: { kind: "stack", lines: [], stack: { layersBefore: 2, layersAfter: 3, parametersBefore: 10, parametersAfter: 15, weightBytesBefore: 20, weightBytesAfter: 30, kvCacheBytesPerTokenBefore: null, kvCacheBytesPerTokenAfter: null } } };
    }
    throw new Error("embed.weight differs in shape");
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<TrainModelSurgery models={[chat("a"), chat("b")]} state={state} call={call} />));
    assert.equal(container.querySelectorAll('input[type="checkbox"]').length, 2, "merge lists the Library models");
    await choose("Surgery kind", "Stack layers");
    const preview = container.querySelector<HTMLButtonElement>('[data-testid="surgery-stack-plan"]')!;
    const build = container.querySelector<HTMLButtonElement>('[data-testid="surgery-stack-run"]')!;
    assert.equal(preview.disabled, true);
    await choose("Model to stack", "a");
    await fill("Layer ranges", "0:2, 1:2");
    await fill("Stacked model name", "a-deeper");
    await act(async () => preview.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(seen.at(-1), { op: "modelSurgery", mode: "preview", surgery: { kind: "stack", model: "a", ranges: [[0, 2], [1, 2]] } });
    assert.match(container.querySelector('[data-testid="surgery-result"]')?.textContent ?? "", /2 -> 3 layers[\s\S]*\+50\.0%/u);
    await act(async () => build.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.equal(seen.at(-1)?.op === "modelSurgery" && seen.at(-1)?.name, "a-deeper");
    assert.equal(container.querySelector('[data-testid="surgery-error"]')?.textContent, "embed.weight differs in shape");
    await fill("Layer ranges", "oops");
    await act(async () => preview.click());
    assert.match(container.querySelector('[data-testid="surgery-error"]')?.textContent ?? "", /START:END/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("the card is hidden without models", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<TrainModelSurgery models={[]} state={state} call={async () => ({ ok: true })} />));
    assert.equal(container.querySelector('[data-testid="train-model-surgery"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});
