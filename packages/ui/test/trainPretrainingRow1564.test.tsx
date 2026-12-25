// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/trainPretrainingRow1564.test.tsx
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingRequest, TrainingResult, TrainingStateView } from "@orvlet/shared";
import type { PretrainingExperimentView, PretrainingReport } from "@orvlet/shared/train-and-export";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TrainPretrainingRow1564 } from "../src/settings/model-library/TrainPretrainingRow1564.js";
import { testDom } from "./domGlobals.js";

const digest = (value: string) => value.repeat(64).slice(0, 64);
const score = { samples: 8, syntaxValid: 8, barsComplete: 2, playable: 2, syntaxValidRate: 1, playableRate: 0.25, playableInterval95: [0.07, 0.59] as [number, number], memorizedFromTrain: 0, novelPlayable: 2 };
const completed: PretrainingReport = {
  format: "orvlet.pretraining-report",
  version: 1,
  name: "abc tiny",
  status: "completed",
  createdAt: "2026-10-13T10:00:00Z",
  license: { spdxId: "CC0-1.0", attribution: "", source: "" },
  splits: { train: { documents: 700, sha256: digest("a"), file: "splits/train.jsonl" }, validation: { documents: 90, sha256: digest("b"), file: "splits/validation.jsonl" } },
  architecture: { contextLength: 128, dModel: 64, layers: 2, heads: 4, feedForward: 256, vocabSize: 384, parameters: 131392, type: "decoder-only-transformer" },
  heldOut: {
    validationLoss: 1.7,
    validationTokens: 6000,
    validationPerplexity: 5.47,
    validationBitsPerToken: 2.45,
    validationBitsPerByte: 1.1,
    testLoss: 1.72,
    testTokens: 5800,
    baselines: { uniformLoss: 5.95, unigramLoss: 4.6, untrainedModelLoss: 6.4 },
    improvementOverUniform: 4.2,
    improvementOverUnigram: 2.9,
    improvementOverUntrained: 4.7,
  },
  reload: { modelSha256: digest("c"), tokenizerSha256: digest("d"), inMemoryValidationLoss: 1.7, reloadedValidationLoss: 1.7, lossDelta: 0, greedyOutputsMatch: true, ok: true },
  domain: { kind: "abc", temperature: 0.8, maxNewTokens: 320, trained: { ...score, playback: [{ index: 1, midi: "t.mid", midiSha256: digest("e"), wav: "t.wav", wavSha256: digest("f"), seconds: 12, check: { ok: true, problems: [], frames: 1, expectedFrames: 1, rms: 5000 } }] }, untrained: { ...score, playable: 0, syntaxValid: 0, barsComplete: 0, playableRate: 0, syntaxValidRate: 0, novelPlayable: 0 }, validationDocumentsPlayableRate: 1, claim: "notation only" },
  rejections: [],
  warnings: ["Validation loss rose from 1.7 at step 400 to 1.9 at the final step."],
  notEstablished: ["Valid notation is not audio quality, singing or music-video generation."],
};
const rejected: PretrainingReport = {
  format: "orvlet.pretraining-report",
  version: 1,
  name: "leaky",
  status: "rejected",
  createdAt: "2026-10-13T09:00:00Z",
  rejections: [{ code: "split_leakage", message: "1 held-out document(s) duplicate or nearly duplicate training or validation documents.", details: {} }],
  warnings: [],
  notEstablished: [],
};
const views: PretrainingExperimentView[] = [
  { id: "abc-tiny-aaaaaa", path: "/data/training/pretraining/abc-tiny-aaaaaa", report: completed, attested: true, verification: { ok: false, findings: [{ code: "tokenizer_drift", message: "tokenizer.json changed after the run." }], measurements: {}, verifiedAt: "2026-10-13T11:00:00Z" },
    route: { format: "orvlet.pretraining-route", version: 1, kind: "external", providerId: "stub-compute", uploaded: [{ role: "corpus", sha256: digest("a"), bytes: 1000 }], budgetMaxCents: 100, quotedCents: 40, recordedAt: 1 } },
  { id: "leaky-bbbbbb", path: "/data/training/pretraining/leaky-bbbbbb", report: rejected, attested: false, attestationProblem: "A rejected experiment has no artifacts to attest." },
];
const state = (jobs: TrainingStateView["jobs"] = []): TrainingStateView => ({
  addon: { managed: false, managedPath: "/training/python" },
  jobs,
  adapters: [],
  converterAvailable: false,
  engineAvailable: false,
  modelsDirectory: "/models",
  pretraining: views,
});

test("the card shows attested held-out evidence, domain scores, rejections and verification findings", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    return { ok: true };
  };
  const platform = { selectFile: async () => "/corpus/tunes.abc" } as unknown as IPlatformService;
  try {
    await act(async () => root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <TrainPretrainingRow1564 state={state()} call={call} ready={true} />
        </PlatformProvider>
      </OrvletIntlProvider>,
    ));
    const text = container.textContent ?? "";
    assert.match(text, /Artifacts attested/u);
    assert.match(text, /Held-out: validation loss 1\.700/u);
    assert.match(text, /Reload from disk: reproduced the held-out loss and greedy output/u);
    assert.match(text, /ABC notation: 8\/8 parse, 2\/8 fill their bars \(untrained model: 0\/8\)/u);
    assert.match(text, /Ran on external provider stub-compute: 1 approved file uploaded, quoted 40 of 100 approved cents\./u);
    assert.match(text, /Warning: Validation loss rose/u);
    assert.match(text, /Not established: Valid notation is not audio quality/u);
    assert.match(text, /split_leakage: 1 held-out document/u);
    assert.match(text, /Verification: tokenizer_drift: tokenizer\.json changed after the run\./u);
    assert.equal(container.querySelectorAll("[data-testid='pretraining-verify']").length, 1, "a rejected experiment has nothing to verify");

    const verify = container.querySelector<HTMLButtonElement>("[data-testid='pretraining-verify']")!;
    await act(async () => verify.click());
    assert.deepEqual(calls.at(-1), { op: "verifyPretraining", experimentId: "abc-tiny-aaaaaa" });
  } finally {
    await act(async () => root.unmount());
  }
});

test("Start stays disabled until corpus, name and license are chosen and sends a bounded request", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const platform = { selectFile: async () => "/corpus/tunes.abc" } as unknown as IPlatformService;
  try {
    await act(async () => root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <TrainPretrainingRow1564 state={{ ...state(), pretraining: [] }} call={async (request) => { calls.push(request); return { ok: true }; }} ready={true} />
        </PlatformProvider>
      </OrvletIntlProvider>,
    ));
    const start = () => container.querySelector<HTMLButtonElement>("[data-testid='pretraining-start']")!;
    assert.equal(start().disabled, true);
    await act(async () => container.querySelector<HTMLButtonElement>("[data-testid='pretraining-choose-corpus']")!.click());
    assert.equal(container.querySelector("[data-testid='pretraining-corpus']")?.textContent, "/corpus/tunes.abc");
    assert.equal(start().disabled, true, "a license has not been declared");
    assert.equal(calls.length, 0, "choosing a file sends nothing");
  } finally {
    await act(async () => root.unmount());
  }
});

test("the card is hidden without the add-on unless experiments already exist", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const platform = {} as unknown as IPlatformService;
  try {
    await act(async () => root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <TrainPretrainingRow1564 state={{ ...state(), pretraining: [] }} call={async () => ({ ok: true })} ready={false} />
        </PlatformProvider>
      </OrvletIntlProvider>,
    ));
    assert.equal(container.querySelector("[data-testid='train-pretraining']"), null);
    await act(async () => root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <TrainPretrainingRow1564 state={state()} call={async () => ({ ok: true })} ready={false} />
        </PlatformProvider>
      </OrvletIntlProvider>,
    ));
    assert.ok(container.querySelector("[data-testid='train-pretraining']"));
    assert.equal(container.querySelector("[data-testid='pretraining-start']"), null, "no start control without a usable add-on");
  } finally {
    await act(async () => root.unmount());
  }
});

test("an external provider is an explicit choice: upload review, ceiling and approval come before Start, and Start sends the approved digests", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  const corpusDigest = "c".repeat(64);
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    if (request.op === "planPretrainingUpload") {
      return { ok: true, uploadPlan: { providerId: request.providerId, providerLabel: "Stub compute", quoteCents: 40, files: [{ role: "corpus", name: "tunes.abc", sha256: corpusDigest, bytes: 2048 }] } };
    }
    return { ok: true };
  };
  const platform = { selectFile: async () => "/corpus/tunes.abc" } as unknown as IPlatformService;
  const withProviders = { ...state(), pretraining: [], externalPretrainingProviders: [{ id: "stub-compute", label: "Stub compute" }] };
  try {
    await act(async () => root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <TrainPretrainingRow1564 state={withProviders} call={call} ready={true} />
        </PlatformProvider>
      </OrvletIntlProvider>,
    ));
    const q = <T extends HTMLElement>(id: string) => container.querySelector<T>(`[data-testid='${id}']`);
    const change = async (element: HTMLInputElement, checked: boolean) => {
      await act(async () => {
        element.click();
      });
      assert.equal(element.checked, checked);
    };
    assert.equal((q<HTMLInputElement>("pretraining-route-local"))!.checked, true, "local is the default");
    await act(async () => q<HTMLButtonElement>("pretraining-choose-corpus")!.click());
    const setValue = async (element: HTMLInputElement, value: string) =>
      act(async () => {
        const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
        setter.call(element, value);
        element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
      });
    await setValue(q<HTMLInputElement>("pretraining-name")!, "abc external");
    // Radix Select needs pointer-capture and scroll APIs the test DOM lacks.
    const proto = testDom.window.Element.prototype as unknown as Record<string, unknown>;
    proto.hasPointerCapture ??= () => false;
    proto.setPointerCapture ??= () => {};
    proto.releasePointerCapture ??= () => {};
    proto.scrollIntoView ??= () => {};
    const trigger = q<HTMLButtonElement>("pretraining-license")!;
    await act(async () => {
      trigger.dispatchEvent(new testDom.window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    });
    const option = [...testDom.window.document.querySelectorAll<HTMLElement>("[role='option']")].find((item) => item.textContent === "CC0-1.0")!;
    await act(async () => {
      option.dispatchEvent(new testDom.window.PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" }));
      option.click();
    });
    await change(q<HTMLInputElement>("pretraining-route-stub-compute")!, true);
    assert.equal(q("pretraining-upload-plan"), null, "no upload list before a review");
    assert.equal(q<HTMLButtonElement>("pretraining-start")!.disabled, true);
    await act(async () => q<HTMLButtonElement>("pretraining-review-upload")!.click());
    const planCall = calls.find((item) => item.op === "planPretrainingUpload");
    assert.ok(planCall && planCall.op === "planPretrainingUpload");
    assert.equal(planCall.providerId, "stub-compute");
    assert.equal(planCall.experiment.route.kind, "local", "reviewing the upload does not carry any approval");
    const text = q("pretraining-upload-plan")!.textContent ?? "";
    assert.match(text, /Stub compute would receive exactly 1 file and quoted 40 cents/u);
    assert.match(text, /corpus: tunes\.abc · 2,048 bytes · cccccccccccc…/u);
    assert.equal((q<HTMLInputElement>("pretraining-budget"))!.value, "40");
    assert.equal(calls.some((item) => item.op === "startPretraining"), false, "nothing started");
    // Start stays disabled until the ceiling covers the quote and the upload is approved.
    assert.equal(q<HTMLButtonElement>("pretraining-start")!.disabled, true, "not approved yet");
    await act(async () => q<HTMLInputElement>("pretraining-acknowledge")!.click());
    assert.equal(q<HTMLButtonElement>("pretraining-start")!.disabled, false);
    await setValue(q<HTMLInputElement>("pretraining-budget")!, "10");
    assert.equal(q<HTMLButtonElement>("pretraining-start")!.disabled, true, "a ceiling below the quote cannot start");
    await setValue(q<HTMLInputElement>("pretraining-budget")!, "75");
    await act(async () => q<HTMLButtonElement>("pretraining-start")!.click());
    const started = calls.find((item) => item.op === "startPretraining");
    assert.ok(started && started.op === "startPretraining");
    assert.deepEqual(started.experiment.route, { kind: "external", providerId: "stub-compute", uploadScope: { approvedFileSha256: [corpusDigest] }, budget: { maxCents: 75, acknowledged: true } });
    // Switching back to local drops the reviewed plan.
    await change(q<HTMLInputElement>("pretraining-route-local")!, true);
    assert.equal(q("pretraining-upload-plan"), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("the route picker is absent when the build has no external provider", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={{} as unknown as IPlatformService}>
          <TrainPretrainingRow1564 state={{ ...state(), pretraining: [] }} call={async () => ({ ok: true })} ready={true} />
        </PlatformProvider>
      </OrvletIntlProvider>,
    ));
    assert.equal(container.querySelector("[data-testid='pretraining-route-picker']"), null);
  } finally {
    await act(async () => root.unmount());
  }
});
