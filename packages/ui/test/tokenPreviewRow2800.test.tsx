import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { TrainingRequest, TrainingResult } from "@orvlet/shared";
import type { TokenPreview } from "@orvlet/shared/train-and-export";
import { parseHyperparameters, presetForm } from "../src/settings/model-library/trainShared.js";
import { TrainTokenPreviewRow2800 } from "../src/settings/model-library/TrainTokenPreviewRow2800.js";
const document = testDom.window.document;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
const form = (patch: Record<string, string | boolean>) => parseHyperparameters({ ...presetForm("quick"), maxSequenceLength: "64", maskPrompt: true, sequencePacking: true, batchSize: "2", ...patch });
const parsed = form({});
const settings = { maxSequenceLength: 64, maskPrompt: true, sequencePacking: true, batchSize: 2 };
const preview: TokenPreview = {
  maskMode: "assistant-only", maxSequenceLength: 64, samples: 3, totalTokens: 150, keptTokens: 128, trainedTokens: 70, droppedTokens: 22,
  truncatedSamples: 1, samplesWithoutTrainedTokens: 1, longestSampleTokens: 86, packedSequences: 2,
  rows: [
    { index: 1, tokens: 86, promptTokens: 20, trainedTokens: 44, keptTokens: 64, droppedTokens: 22, truncated: true, noTrainedTokens: false, trainedSpans: [[20, 64]] },
    { index: 2, tokens: 30, promptTokens: 30, trainedTokens: 0, keptTokens: 30, droppedTokens: 0, truncated: false, noTrainedTokens: true, trainedSpans: [] },
    { index: 0, tokens: 34, promptTokens: 8, trainedTokens: 26, keptTokens: 34, droppedTokens: 0, truncated: false, noTrainedTokens: false, trainedSpans: [[8, 34]] },
  ],
  rowsOmitted: 0,
  views: [{ index: 1, shownTokens: 3, totalTokens: 86, tokens: [{ text: "Hi", trained: false }, { text: " there", trained: true }, { text: "!", trained: true }] }],
};

test("the panel requests a preview for the exact dataset and settings, shows the report, and goes stale on change", async () => {
  const requests: TrainingRequest[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => { requests.push(request); return { ok: true, tokenPreview: preview }; };
  const root = createRoot(document.getElementById("root")!);
  const render = (props: Partial<React.ComponentProps<typeof TrainTokenPreviewRow2800>> = {}) => act(async () => root.render(
    <TrainTokenPreviewRow2800 call={call} model="m1" preparedDatasetId="11111111-1111-4111-8111-111111111111" parsed={parsed} disabled={false} {...props} />));
  try {
    await render();
    assert.equal(document.querySelector('[data-testid="train-token-preview-report"]'), null);
    const button = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Preview tokens"))!;
    await act(async () => button.click()); await flush();
    assert.deepEqual(requests, [{ op: "previewTokens", model: "m1", preparedDatasetId: "11111111-1111-4111-8111-111111111111", ...settings }]);
    const text = document.body.textContent!;
    assert.match(text, /70 of 128 kept tokens are trained on \(55%, assistant answer only\)/u);
    assert.match(text, /1 samples are cut at 64 tokens; 22 tokens are dropped/u);
    assert.match(text, /Packing builds 2 sequences/u);
    assert.match(text, /Sample 2: 86 tokens, cut to 64 \(22 dropped\), 44 trained/u);
    assert.match(text, /Sample 3: 30 tokens, nothing left to train on/u);
    const spans = [...document.querySelectorAll('[data-testid="token-preview-view"] span[data-trained]')].map((s) => s.getAttribute("data-trained"));
    assert.deepEqual(spans, ["false", "true", "true"]);
    await render({ parsed: form({ maxSequenceLength: "128" }) });
    assert.equal(document.querySelector('[data-testid="train-token-preview-report"]'), null, "a changed context limit discards the report");
    await render({ parsed: form({ maxSequenceLength: "abc" }) });
    assert.equal([...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Preview tokens"))!.disabled, true);
    await render({ model: "" });
    assert.equal(document.querySelector('[data-testid="train-token-preview"]'), null);
  } finally { await act(async () => root.unmount()); }
});

test("a refused preview shows Main's message and no report", async () => {
  const call = async (): Promise<TrainingResult> => { throw new Error("The dataset has errors; fix them before previewing tokens."); };
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(<TrainTokenPreviewRow2800 call={call} model="m1" datasetPath="/data/x.jsonl" parsed={parsed} disabled={false} />));
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Preview tokens"))!.click()); await flush();
    assert.match(document.querySelector('[role="alert"]')!.textContent!, /fix them before previewing/u);
    assert.equal(document.querySelector('[data-testid="train-token-preview-report"]'), null);
  } finally { await act(async () => root.unmount()); }
});
