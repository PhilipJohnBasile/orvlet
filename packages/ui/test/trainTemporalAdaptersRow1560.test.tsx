import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingRequest, TrainingResult } from "@orvlet/shared";
import { admitTemporalAdapterPlan, TEMPORAL_ADAPTER_REFERENCE_ROUTE } from "@orvlet/shared/train-and-export";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainTemporalAdaptersV153Row1560 } from "../src/settings/model-library/TrainTemporalAdaptersV153Row1560.js";

const document = testDom.window.document;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
async function click(testId: string) {
  const element = document.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  assert.ok(element, testId);
  await act(async () => element.click());
  await flush();
}
const clip = (id: string, split: "train" | "heldout", digit: string) => ({
  id, sha256: digit.repeat(64), split, license: "CC0-1.0", trainingPermitted: true, containsPeople: false, consentedSubjects: false,
  container: "npz-raw-v1" as const, frames: 8, fps: 8, width: 8, height: 8, audio: { sampleRate: 800, samples: 800 },
  provenance: "fixture", path: `/clips/${id}.npz`,
});

test("the card loads a manifest through Main, reviews the plan and qualifies only an admitted reference route", async () => {
  const requests: TrainingRequest[] = [];
  const clips = [clip("train-0", "train", "a"), clip("held-0", "heldout", "b")];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    requests.push(request);
    if (request.op === "loadTemporalClipManifest") return { ok: true, temporalManifest: { clips } };
    if (request.op === "reviewTemporalAdapterPlan") {
      const { path: _a, ...a } = request.plan.clips[0]!;
      const { path: _b, ...b } = request.plan.clips[1]!;
      return {
        ok: true,
        temporalAdmission: admitTemporalAdapterPlan({
          route: request.plan.route, target: request.plan.target,
          platform: { os: "darwin", arch: "arm64", memoryBytes: 64 * 2 ** 30, freeDiskBytes: 50 * 2 ** 30 },
          clips: [a, b], encoders: request.plan.encoders, hyperparameters: request.plan.hyperparameters,
        }),
      };
    }
    throw new Error(`Unexpected ${request.op}`);
  };
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(
      <PlatformProvider platform={{ selectFile: async () => "/clips/manifest.json" } as IPlatformService}>
        <TrainTemporalAdaptersV153Row1560 call={call} disabled={false} />
      </PlatformProvider>,
    ));
    assert.equal(document.querySelector<HTMLButtonElement>('[data-testid="train-temporal-review"]')!.disabled, true);
    await click("train-temporal-manifest");
    assert.match(document.querySelector('[data-testid="train-temporal-manifest-path"]')!.textContent!, /2 clips/u);
    await click("train-temporal-review");
    const review = requests.find((request) => request.op === "reviewTemporalAdapterPlan");
    assert.ok(review?.op === "reviewTemporalAdapterPlan");
    assert.deepEqual(review.plan.route, TEMPORAL_ADAPTER_REFERENCE_ROUTE);
    assert.equal(review.plan.encoders.text, null);
    const panel = document.querySelector('[data-testid="train-temporal-admission"]')!;
    assert.equal(panel.getAttribute("data-admitted"), "true");
    assert.equal(panel.getAttribute("data-status"), "qualified");
    assert.equal(document.querySelector<HTMLButtonElement>('[data-testid="train-temporal-qualify"]')!.disabled, false);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a mismatched encoder shows the refusal and keeps training disabled", async () => {
  const clips = [clip("train-0", "train", "a"), clip("held-0", "heldout", "b")];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    if (request.op === "loadTemporalClipManifest") return { ok: true, temporalManifest: { clips } };
    if (request.op === "reviewTemporalAdapterPlan") {
      return {
        ok: true,
        temporalAdmission: admitTemporalAdapterPlan({
          route: request.plan.route, target: "local",
          platform: { os: "darwin", arch: "arm64", memoryBytes: 64 * 2 ** 30, freeDiskBytes: 50 * 2 ** 30 },
          clips: clips.map(({ path: _path, ...rest }) => rest), encoders: { ...request.plan.encoders, video: "some-other-vae" }, hyperparameters: request.plan.hyperparameters,
        }),
      };
    }
    throw new Error("unexpected");
  };
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(
      <PlatformProvider platform={{ selectFile: async () => "/clips/manifest.json" } as IPlatformService}>
        <TrainTemporalAdaptersV153Row1560 call={call} disabled={false} />
      </PlatformProvider>,
    ));
    await click("train-temporal-manifest");
    await click("train-temporal-review");
    const panel = document.querySelector('[data-testid="train-temporal-admission"]')!;
    assert.equal(panel.getAttribute("data-admitted"), "false");
    assert.ok(panel.querySelector('[data-code="encoder-mismatch"]'));
    assert.equal(document.querySelector<HTMLButtonElement>('[data-testid="train-temporal-qualify"]')!.disabled, true);
  } finally {
    await act(async () => root.unmount());
  }
});
