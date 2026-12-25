import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingRequest } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainAudioAdapterV153Row1558 } from "../src/settings/model-library/TrainAudioAdapterV153Row1558.js";
import type { TrainCall } from "../src/settings/model-library/TrainTab.js";

const document = testDom.window.document;
Object.defineProperty(testDom.window.HTMLElement.prototype, "scrollIntoView", { configurable: true, value: () => undefined });
const flush = async () => act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
async function click(element: Element) {
  await act(async () => {
    element.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
  });
  await flush();
}

test("the audio adapter card sends one request and shows Main's rejection without claiming training", async () => {
  const requests: TrainingRequest[] = [];
  const call: TrainCall = async (request) => {
    requests.push(request);
    return {
      ok: true,
      audioTraining: {
        status: "rejected",
        stage: "admission",
        rejections: [{ code: "incompatible-codec", clipId: "c1", message: "Clip is 44100 Hz; whisper-log-mel-80@16000 needs 16000 Hz without silent resampling." }],
      },
    };
  };
  const platform = {
    selectFile: async () => "/data/manifest.json",
    selectDirectory: async () => "/models/whisper-tiny",
  } as unknown as IPlatformService;
  const root = createRoot(document.getElementById("root")!);
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === label);
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <TrainAudioAdapterV153Row1558 call={call} disabled={false} />
        </PlatformProvider>,
      ),
    );
    assert.equal(button("Check and train")?.disabled, true, "needs a manifest and a model folder first");
    await click(button("Choose manifest")!);
    await click(button("Choose speech model folder")!);
    assert.equal(button("Check and train")?.disabled, false);
    await click(button("Check and train")!);
    assert.deepEqual(requests, [
      { op: "trainAudioAdapter", routeId: "local-mlx-whisper-lora", manifestPath: "/data/manifest.json", modelDirectory: "/models/whisper-tiny", name: "speech-adapter" },
    ]);
    const text = document.body.textContent ?? "";
    assert.match(text, /Rejected before training \(admission\)/u);
    assert.match(text, /incompatible-codec \(c1\)/u);
    assert.doesNotMatch(text, /Word error on/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a completed run shows the pinned model revision, speaker disjointness, consent and the paired comparison", async () => {
  const measurement = (wer: number) => ({ clips: 80, referenceWords: 1000, normalizedWer: wer, exactWer: wer });
  const comparison = { referenceWords: 1000, baseErrors: 150, adapterErrors: 120, baseWer: 0.15, adapterWer: 0.12, delta: -0.03, ci95Low: -0.045, ci95High: -0.015, resamples: 2000, seed: 1558, significantImprovement: true };
  const call: TrainCall = async () => ({
    ok: true,
    audioTraining: {
      status: "completed",
      outputDirectory: "/data/training/audio-adapters/a-1",
      provenancePath: "/data/training/audio-adapters/a-1/provenance.json",
      provenance: {
        measurements: { base: measurement(0.15), adapterReloaded: measurement(0.12), fusedReloaded: measurement(0.12) },
        model: { id: "mlx-community/whisper-tiny-asr-fp16", revision: `sha256:${"a".repeat(64)}`, revisionSource: "content-digest" },
        heldOutEvidence: { speakerDisjoint: true, sessionDisjoint: true, trainSpeakers: 25, testSpeakers: 8 },
        consent: { status: "not-applicable" },
        comparison: { normalized: comparison, exact: comparison },
        limits: [],
      },
    },
  } as never);
  const platform = { selectFile: async () => "/data/manifest.json", selectDirectory: async () => "/models/whisper-tiny" } as unknown as IPlatformService;
  const root = createRoot(document.getElementById("root")!);
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === label);
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <TrainAudioAdapterV153Row1558 call={call} disabled={false} />
        </PlatformProvider>,
      ),
    );
    await click(button("Choose manifest")!);
    await click(button("Choose speech model folder")!);
    await click(button("Check and train")!);
    const text = document.body.textContent ?? "";
    assert.match(text, /Model mlx-community\/whisper-tiny-asr-fp16 at sha256:aaaaaaaaaaaa \(content-digest\)/u);
    assert.match(text, /Held-out speakers: 8, none shared with training/u);
    assert.match(text, /Voice consent: not-applicable/u);
    assert.match(text, /-3\.00 points \(95% interval -4\.50 points to -1\.50 points\): a significant improvement/u);
  } finally {
    await act(async () => root.unmount());
  }
});
