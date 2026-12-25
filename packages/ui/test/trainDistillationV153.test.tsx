// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/trainDistillationV153.test.tsx
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingRequest, TrainingResult, TrainingStateView } from "@orvlet/shared";
import type { DistillationCurriculumView, DistillationExperimentView, DistillationReport } from "@orvlet/shared/train-and-export";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TrainDistillationV153 } from "../src/settings/model-library/TrainDistillationV153.js";
import { testDom } from "./domGlobals.js";

const digest = (letter: string) => letter.repeat(64);
const identity = (modelId: string) => ({ modelId, revisionSHA256: digest("a"), tokenizerSHA256: digest("b"), vocabSize: 151936, license: "apache-2.0" });
const metrics = (model: string, exact: number, lenient: number, kl: number) => ({ model, examples: 48, positions: 200, teacherKL: kl, referenceNLL: kl, exactMatch: Math.round(exact * 48), exactMatchRate: exact, lenientMatch: Math.round(lenient * 48), lenientMatchRate: lenient, outputs: [] });
const report: DistillationReport = {
  format: "orvlet.distillation-report",
  version: 1,
  name: "logit full",
  status: "completed",
  createdAt: "2026-10-17T10:00:00Z",
  objective: { kind: "on-policy", label: "on-policy-top-k-approximate-kl", payload: "topk", temperature: 1, topK: 16, hardLabelWeight: null, mask: "completion" },
  teacher: identity("mlx-community/Qwen3-1.7B-4bit"),
  student: identity("mlx-community/Qwen3-0.6B-bf16"),
  alignment: "identical",
  training: { iterations: 10, updates: 10, batchSize: 8, learningRate: 0.0001, lora: { rank: 8, scale: 10, numLayers: 16 }, trainableParameters: 100, seed: 1, maxSequenceLength: 128, firstLoss: 2, finalLoss: 1, trainSeconds: 10, peakMemoryBytes: 1 },
  teacherCost: { teacherForwardTokens: 1200, teacherSeconds: 3.5, studentRolloutTokens: 300, studentRolloutSeconds: 2, currency: "local-compute" },
  onPolicy: { rolloutsPerStep: 8, maxInFlight: 4, maxNewTokens: 16, temperature: 1, teacherTokenBudget: 2000, scoreDeadlineSeconds: 30, queue: { submitted: 40, admitted: 38, stale: 2 }, peakInFlight: 4, chargedTeacherTokens: 1500 },
  evaluation: {
    heldOutExamples: 48,
    metricNotes: "notes",
    originalStudent: metrics("original-student", 0, 1, 2.5),
    teacher: null,
    reloadedAdapter: metrics("reloaded-adapter", 0.5, 0.75, 1.2),
    reloadedFusedExport: metrics("reloaded-fused-export", 0.5, 0.75, 1.2),
    deltaAdapter: { teacherKL: -1.3, referenceNLL: -1.3, exactMatchRate: 0.5, lenientMatchRate: -0.25, lostCorrect: 12, newlyCorrect: 0 },
    deltaFusedExport: { teacherKL: -1.3, referenceNLL: -1.3, exactMatchRate: 0.5, lenientMatchRate: -0.25, lostCorrect: 12, newlyCorrect: 0 },
    reloadCheck: { inMemoryTeacherKL: 1, reloadedTeacherKL: 1, absoluteGap: 0, greedyOutputsMatch: true },
  },
  rejections: [],
  warnings: [],
  notEstablished: ["Top-16 training renormalises over the teacher's kept tokens."],
};
const run: DistillationExperimentView = { id: "logit-full-aaaaaa", path: "/data/training/distillation/experiments/logit-full-aaaaaa", report, attested: true };
const curriculum = (decisions: Record<string, "accepted" | "rejected">): DistillationCurriculumView => {
  const items = [
    { id: "item-00000", prompt: "What is 2 times 3?", completion: "6", teacherTokens: 2, finished: true, seed: 1 },
    { id: "item-00001", prompt: "What is 4 times 3?", completion: "13", teacherTokens: 2, finished: true, seed: 2 },
  ];
  const accepted = Object.values(decisions).filter((value) => value === "accepted").length;
  const rejected = Object.values(decisions).filter((value) => value === "rejected").length;
  return {
    id: "mul-cccccc",
    name: "mul",
    path: "/data/training/distillation/curricula/mul-cccccc",
    curriculumSHA256: digest("c"),
    curriculum: { format: "orvlet.distillation-curriculum", version: 1, teacher: identity("teacher"), generation: { temperature: 0, maxNewTokens: 16, seed: 1552, chatTemplate: "user" }, promptsSHA256: digest("d"), cost: { teacherGeneratedTokens: 4, teacherSeconds: 1, peakMemoryBytes: 1, currency: "local-compute" }, items },
    review: { format: "orvlet.distillation-review", version: 1, curriculumSHA256: digest("c"), decisions, updatedAt: 1 },
    counts: { accepted, rejected, pending: 2 - accepted - rejected },
  };
};
const state = (curricula: DistillationCurriculumView[]): TrainingStateView => ({
  addon: { managed: false, managedPath: "/training/python" },
  jobs: [],
  adapters: [],
  converterAvailable: false,
  engineAvailable: false,
  modelsDirectory: "/models",
  distillations: [run],
  distillationCurricula: curricula,
});
const models = [
  { id: "teacher", name: "teacher", source: "t", format: "mlx", path: "/m/t", sizeBytes: 1, kind: "chat" as const, readiness: "ready" },
  { id: "student", name: "student", source: "t", format: "safetensors", path: "/m/s", sizeBytes: 1, kind: "chat" as const, readiness: "ready" },
];

async function render(view: TrainingStateView, call: (request: TrainingRequest) => Promise<TrainingResult>) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const platform = { selectFile: async () => "/data/held-out.jsonl" } as unknown as IPlatformService;
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <TrainDistillationV153 state={view} models={models} call={call} ready={true} />
        </PlatformProvider>
      </OrvletIntlProvider>,
    ),
  );
  return { container, root };
}

test("a run shows its exact objective label, attested held-out comparison, regressions and bounded teacher work", async () => {
  const { container, root } = await render(state([]), async () => ({ ok: true }));
  try {
    const text = container.textContent ?? "";
    assert.match(text, /on-policy-top-k-approximate-kl \(k=16\): held-out exact match 0\.0% → 50\.0%, lenient 100\.0% → 75\.0%, teacher KL 2\.500 → 1\.200/u);
    assert.match(text, /Artifacts attested/u);
    assert.match(text, /0 newly correct, 12 regressed/u);
    assert.match(text, /38 admitted of 40 submitted, at most 4 in flight; 1,500 of 2,000 budget tokens charged/u);
    assert.match(text, /Not established: Top-16 training renormalises/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("teacher answers must all be reviewed before the student can train on them", async () => {
  const calls: TrainingRequest[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    return { ok: true };
  };
  const { container, root } = await render(state([curriculum({ "item-00000": "accepted" })]), call);
  try {
    assert.match(container.querySelector("[data-testid='distillation-review-counts']")?.textContent ?? "", /1 accepted · 0 rejected · 1 pending/u);
    assert.match(container.querySelector("[data-testid='distillation-review-problem']")?.textContent ?? "", /1 teacher answer is not reviewed yet/u);
    assert.equal(container.querySelector<HTMLButtonElement>("[data-testid='distillation-sequence-start']")!.disabled, true);
    await act(async () => container.querySelector<HTMLButtonElement>("[data-testid='distillation-review-toggle']")!.click());
    const items = container.querySelectorAll("[data-testid='distillation-item']");
    assert.equal(items.length, 2);
    const reject = [...items[1]!.querySelectorAll("button")].find((button) => button.textContent === "Reject")!;
    await act(async () => reject.click());
    assert.deepEqual(calls.at(-1), { op: "reviewDistillationCurriculum", curriculumId: "mul-cccccc", curriculumSHA256: digest("c"), decisions: [{ itemId: "item-00001", decision: "rejected" }] });
  } finally {
    await act(async () => root.unmount());
  }
  const reviewed = await render(state([curriculum({ "item-00000": "accepted", "item-00001": "rejected" })]), call);
  try {
    assert.equal(reviewed.container.querySelector("[data-testid='distillation-review-problem']"), null, "a fully reviewed curriculum has no blocking problem");
  } finally {
    await act(async () => reviewed.root.unmount());
  }
});
