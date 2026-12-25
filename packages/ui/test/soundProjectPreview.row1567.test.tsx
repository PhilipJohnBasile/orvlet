// specs/sound-timeline.md "Desktop preview": the sound project view over real generated assets.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/soundProjectPreview.row1567.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { measureLoudness } from "@orvlet/shared/sound-loudness";
import type { SoundProject } from "@orvlet/shared/sound-project";
import { loopSeamDeltaRatio, synthesize } from "@orvlet/shared/sound-synth";
import { decodeWavMono16, encodeWavMono16, measureLevels, quantize16 } from "@orvlet/shared/sound-wav";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { SoundProjectPreviewContent } from "../src/previewPaneSoundContent.js";
import { isSoundProjectPath, layoutSoundTimeline, parseSoundProject, renderSoundMixPreview, soundAssetPath } from "../src/lib/soundProjectPreview.js";

const RATE = 48_000;

function makeAsset(id: string, kind: "impact" | "wind", seconds: number) {
  const result = synthesize({ kind, durationSeconds: seconds, seed: 3, sampleRate: RATE });
  const wav = encodeWavMono16(quantize16(result.samples).pcm, RATE);
  const samples = decodeWavMono16(wav).samples;
  const levels = measureLevels(samples);
  return {
    wav,
    asset: {
      id, file: `assets/${id}.wav`, sha256: createHash("sha256").update(wav).digest("hex"), bytes: wav.byteLength, samples: samples.length,
      durationSeconds: samples.length / RATE, peakDbfs: levels.peakDbfs, rmsDbfs: levels.rmsDbfs, integratedLufs: measureLoudness(samples, RATE).integratedLufs,
      loopable: result.loopable,
      ...(result.loop ? { loop: { seamDeltaRatio: Math.round(loopSeamDeltaRatio(samples) * 1000) / 1000, crossfadeSeconds: result.loop.crossfadeSeconds } } : {}),
      source: { route: "orvlet.procedural-dsp/1", kind, seed: 3, settings: { durationSeconds: seconds } },
      provenance: { routeId: "orvlet.procedural-dsp/1", model: null, license: "Generated" },
      createdAt: "2026-10-14T10:00:00.000Z",
    },
  };
}

function fixture() {
  const slam = makeAsset("slam", "impact", 1);
  const wind = makeAsset("wind", "wind", 2);
  const project: SoundProject = {
    object: "orvlet.sound-project", version: 1, name: "Hallway", sampleRate: RATE, createdAt: "2026-10-14T10:00:00.000Z",
    assets: [slam.asset, wind.asset],
    tracks: [{ id: "fx", name: "Effects", gainDb: 0, muted: false }, { id: "amb", name: "Ambience", gainDb: -6, muted: false }],
    clips: [
      { id: "slam-1", assetId: "slam", trackId: "fx", startSeconds: 1.5, durationSeconds: 1, assetOffsetSeconds: 0, loop: false, fadeInSeconds: 0.05, fadeOutSeconds: 0.2, gainDb: -3 },
      { id: "wind-1", assetId: "wind", trackId: "amb", startSeconds: 0, durationSeconds: 5, assetOffsetSeconds: 0, loop: true, fadeInSeconds: 0.5, fadeOutSeconds: 1, gainDb: 0 },
    ],
    jobs: [{ id: "job-1", route: "orvlet.procedural-dsp/1", state: "completed", request: { kind: "impact" }, assetId: "slam", requestedAt: "2026-10-14T10:00:00.000Z" }],
  };
  const files = new Map<string, Uint8Array>([["/p/assets/slam.wav", slam.wav], ["/p/assets/wind.wav", wind.wav]]);
  return { project, files };
}

test("parsing, paths and lane layout", () => {
  const { project } = fixture();
  assert.equal(isSoundProjectPath("/work/p/sound-project.json"), true);
  assert.equal(isSoundProjectPath("/work/p/other.json"), false);
  assert.equal(soundAssetPath("/p/sound-project.json", "assets/a.wav"), "/p/assets/a.wav");
  assert.equal(parseSoundProject("{not json"), null);
  assert.equal(parseSoundProject(JSON.stringify({ object: "orvlet.sound-project" })), null);
  const parsed = parseSoundProject(JSON.stringify(project));
  assert.deepEqual(parsed?.problems, []);
  const layout = layoutSoundTimeline(project);
  assert.equal(layout.totalSeconds, 5);
  const fx = layout.lanes.find((lane) => lane.trackId === "fx")!;
  assert.equal(fx.clips[0]!.leftPercent, 30);
  assert.equal(fx.clips[0]!.widthPercent, 20);
  assert.equal(layout.ticks[0]!.percent, 0);
  assert.ok(layout.ticks.length >= 3);
  const broken = parseSoundProject(JSON.stringify({ ...project, clips: [{ ...project.clips[0]!, trackId: "nope" }] }));
  assert.ok(broken && broken.problems.some((problem) => problem.includes("missing track")));
});

test("the mix preview equals the pure export render and refuses a changed asset", async () => {
  const { project, files } = fixture();
  const read = async (file: string) => files.get(`/p/${file}`)!;
  const mix = await renderSoundMixPreview(project, read);
  assert.equal(mix.durationSeconds, 5);
  assert.equal(mix.clippedSamples, 0);
  assert.ok(mix.loudness.integratedLufs !== null);
  const decoded = decodeWavMono16(mix.wav);
  const measured = measureLevels(decoded.samples);
  assert.ok(Math.abs(measured.peakDbfs - mix.levels.peakDbfs) <= 0.05 && Math.abs(measured.rmsDbfs - mix.levels.rmsDbfs) <= 0.05, `${JSON.stringify(measured)} vs ${JSON.stringify(mix.levels)}`);
  const tampered = new Uint8Array(files.get("/p/assets/slam.wav")!);
  tampered[100] = (tampered[100]! + 1) & 0xff;
  await assert.rejects(renderSoundMixPreview(project, async (file) => (file.includes("slam") ? tampered : files.get(`/p/${file}`)!)), /no longer matches/u);
  await assert.rejects(renderSoundMixPreview({ ...project, clips: [] }, read), /no clips/u);
});

test("the view shows tracks, clips, assets, jobs and renders a playable mix", async () => {
  const { project, files } = fixture();
  const urls: Blob[] = [];
  const url = URL as unknown as { createObjectURL: (blob: Blob) => string; revokeObjectURL: (value: string) => void };
  url.createObjectURL = (blob) => {
    urls.push(blob);
    return `blob:test/${urls.length}`;
  };
  url.revokeObjectURL = () => undefined;
  const container = testDom.window.document.getElementById("root")!;
  const reactRoot = createRoot(container);
  const readBytes = async (path: string) => {
    const bytes = files.get(path);
    if (!bytes) throw new Error(`missing ${path}`);
    return bytes;
  };
  await act(async () =>
    reactRoot.render(
      <OrvletIntlProvider>
        <SoundProjectPreviewContent content={JSON.stringify(project)} path="/p/sound-project.json" readBytes={readBytes} fallback={<p data-testid="fallback">code</p>} />
      </OrvletIntlProvider>,
    ),
  );
  const doc = testDom.window.document;
  const q = <T extends HTMLElement = HTMLElement>(selector: string) => doc.querySelector<T>(selector);
  assert.equal(q("[data-testid=fallback]"), null);
  assert.equal(q("[data-testid=sound-project-name]")!.textContent, "Hallway");
  const clip = q("[data-testid=sound-clip-slam-1]")!;
  assert.equal(clip.dataset.startSeconds, "1.5");
  assert.equal(clip.dataset.durationSeconds, "1");
  assert.equal(clip.dataset.fadeOutSeconds, "0.2");
  assert.equal(q("[data-testid=sound-clip-wind-1]")!.dataset.loop, "true");
  assert.match(q("[data-testid=sound-asset-levels-slam]")!.textContent ?? "", /peak -?\d+(\.\d+)? dBFS, RMS .* LUFS/u);
  assert.ok(q("[data-testid=sound-job-job-1]")!.textContent!.includes("completed"));

  // An asset player loads the exact file.
  await act(async () => q("[data-testid=sound-play-slam]")!.click());
  assert.ok(q("[data-testid=sound-asset-audio-slam]"));
  assert.equal(urls.at(-1)!.type, "audio/wav");

  await act(async () => q("[data-testid=sound-mix-preview]")!.click());
  const deadline = Date.now() + 15_000;
  while (!q("[data-testid=sound-mix-audio]") && Date.now() < deadline) await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.ok(q("[data-testid=sound-mix-audio]"), q("[data-testid=sound-mix-error]")?.textContent ?? "no mix");
  assert.match(q("[data-testid=sound-mix-levels]")!.textContent ?? "", /Mix 5\.000 s - peak .* LUFS, clipped samples 0/u);

  // A file that is not a sound project shows the fallback.
  await act(async () =>
    reactRoot.render(
      <OrvletIntlProvider>
        <SoundProjectPreviewContent content={'{"a":1}'} path="/p/sound-project.json" readBytes={readBytes} fallback={<p data-testid="fallback">code</p>} />
      </OrvletIntlProvider>,
    ),
  );
  assert.ok(q("[data-testid=fallback]"));
  assert.equal(q("[data-testid=sound-project-preview]"), null);
  await act(async () => reactRoot.unmount());
});
