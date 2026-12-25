// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 1565 local routes (specs/media-tool-routes.md, "Local tool routes"): the real Local Host media
// service runs the example media tool (scripts/media-tools/orvlet_media_tool.py) on this Mac with
// real licence-clean models for every modality: procedural sound with a CC0 library (audio),
// ACE-Step 1.5 (MIT, music), FLUX.2 [klein] 4B (Apache-2.0, image) and CogVideoX-2b (Apache-2.0,
// video). Nothing leaves the Mac: no consent, no runner. Opt-in:
//   ORVLET_TEST_MEDIA_LOCAL_PYTHON=<venv python with torch, diffusers, ACE-Step> \
//   ORVLET_TEST_MEDIA_LOCAL_STEPS=sound,music,image,video ORVLET_TEST_MEDIA_EVIDENCE=<dir> \
//   pnpm exec tsx --test tests/media-tool-routes-local.row1565.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createMediaCreationHost, type MediaCreationHost } from "../packages/services/src/media-creation/mediaCreationHost.ts";
import type { MediaJobRecord } from "../packages/services/src/media-creation/mediaCreationTypes.ts";
import { locateMovieTools, probeMedia } from "../packages/services/src/movie-projects/movieMedia.ts";
import { REPO_ROOT } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";

const PYTHON = process.env.ORVLET_TEST_MEDIA_LOCAL_PYTHON?.trim() || undefined;
const steps = new Set((process.env.ORVLET_TEST_MEDIA_LOCAL_STEPS ?? "sound").split(",").map((step) => step.trim()));
const evidenceDir = process.env.ORVLET_TEST_MEDIA_EVIDENCE?.trim() || undefined;
const MODELS = process.env.ORVLET_TEST_MEDIA_MODELS_DIR?.trim() || `${process.env.HOME}/.orvlet/models`;
const CC0_LIBRARY = process.env.ORVLET_TEST_MEDIA_CC0_LIBRARY?.trim();
const TOOL = join(REPO_ROOT, "scripts", "media-tools", "orvlet_media_tool.py");
const want = (step: string) => (!PYTHON ? "ORVLET_TEST_MEDIA_LOCAL_PYTHON is not set" : !steps.has(step) ? `step ${step} not selected` : false);

let root: string;
let workspace: string;
let routesFile: string;
const evidence: Record<string, unknown> = { row: 1565, place: "this Mac", startedAt: new Date().toISOString() };

function routes() {
  const local = (id: string, label: string, args: string[], model: string, license: string, modalities: Record<string, unknown>, timeoutMinutes = 30) => ({
    id, label, on: "local", command: [PYTHON!, "-I", TOOL, ...args], model, license, modalities, timeoutMinutes,
  });
  return {
    schema: 1,
    routes: [
      local("sound-mac", "Procedural sound + Kenney CC0", ["sound", ...(CC0_LIBRARY ? ["--library", CC0_LIBRARY] : [])], "orvlet procedural sound", "Apache-2.0", { audio: { maxCount: 1, maxDurationSeconds: 30 } }),
      local("music-mac", "ACE-Step 1.5", ["music", "--model-dir", `${MODELS}/ACE-Step--Ace-Step1.5`], "ACE-Step/Ace-Step1.5 acestep-v15-turbo", "MIT", { music: { maxCount: 1, minDurationSeconds: 10, maxDurationSeconds: 60 } }),
      local("image-mac", "FLUX.2 klein 4B", ["image", "--model-dir", `${MODELS}/black-forest-labs--FLUX.2-klein-4B`], "black-forest-labs/FLUX.2-klein-4B", "Apache-2.0", { image: { maxCount: 1 } }),
      local("video-mac", "CogVideoX-2b", ["video", "--model-dir", `${MODELS}/zai-org--CogVideoX-2b`, "--text-encoder-dir", `${MODELS}/zai-org--CogVideoX-2b/text_encoder`, "--steps", "6"], "zai-org/CogVideoX-2b", "Apache-2.0", { video: { maxCount: 1, maxDurationSeconds: 6 } }),
    ],
    hybrids: [],
  };
}

const host = (): MediaCreationHost => createMediaCreationHost({ rootDir: () => join(root, "jobs"), toolRoutes: { path: () => routesFile, runnerHost: { env: process.env } }, followIntervalMs: 1_000 });
const ws = () => ({ workspace: { workspacePath: workspace } });

async function settle(media: MediaCreationHost, jobId: string, timeoutMs: number): Promise<MediaJobRecord> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await media.get({ ...ws(), jobId });
    if (job && ["succeeded", "failed", "canceled", "interrupted", "submission-unknown", "timed-out"].includes(job.state)) return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} did not settle: ${job?.state} ${job?.message}`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

async function keep(name: string, value: unknown) {
  evidence[name] = value;
  if (evidenceDir) await writeFile(join(evidenceDir, "local-evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
}

function summary(job: MediaJobRecord) {
  return {
    jobId: job.jobId, routeId: job.routeId, routeKind: job.routeKind, state: job.state, providerJobId: job.providerJobId ?? null,
    history: job.history.map((entry) => `${entry.state}${entry.message ? `: ${entry.message}` : ""}`),
    artifacts: job.artifacts.map((artifact) => ({ path: artifact.path, mime: artifact.mime, bytes: artifact.bytes, sha256: artifact.sha256 })),
    seconds: (job.updatedAt - job.createdAt) / 1_000,
  };
}

async function run(label: string, request: Record<string, unknown>, timeoutMs: number, mime: string, license: string) {
  const media = host();
  try {
    const result = await media.submit({ ...ws(), ...request } as never);
    assert.ok(result.ok, result.ok ? "" : result.message);
    const job = await settle(media, result.ok ? result.job.jobId : "", timeoutMs);
    assert.equal(job.state, "succeeded", job.message);
    assert.equal(job.routeKind, "local");
    assert.equal(job.providerJobId ?? null, null, "a local job has no provider job");
    assert.equal(job.artifacts[0]!.mime, mime);
    const provenance = JSON.parse(await readFile(join(workspace, job.artifacts[0]!.provenancePath), "utf8"));
    assert.ok(String(provenance.tool.license).startsWith(license), provenance.tool.license);
    const record: Record<string, unknown> = { ...summary(job), tool: provenance.tool };
    if (mime === "video/mp4") record.clip = await probeMedia(await locateMovieTools(), join(workspace, job.artifacts[0]!.path));
    await keep(label, record);
    if (evidenceDir) {
      for (const artifact of job.artifacts) {
        const bytes = await readFile(join(workspace, artifact.path));
        if (bytes.byteLength < 2 * 1024 * 1024) await writeFile(join(evidenceDir, `${label}-${artifact.path.split("/").pop()}`), bytes);
        await writeFile(join(evidenceDir, `${label}-${artifact.provenancePath.split("/").pop()}`), await readFile(join(workspace, artifact.provenancePath)));
      }
    }
    return job;
  } finally {
    await media.disposeAllAndWait();
  }
}

before(async () => {
  if (!PYTHON) return;
  root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-media-local-")));
  workspace = join(root, "project");
  await mkdir(workspace, { recursive: true });
  if (evidenceDir) await mkdir(evidenceDir, { recursive: true });
  routesFile = join(root, "media-routes.json");
  await writeFile(routesFile, JSON.stringify(routes()));
  const media = host();
  try {
    const views = await media.listRoutes(ws());
    await keep("routes", views.filter((view) => view.routeId.startsWith("local:tool:")).map((view) => ({ routeId: view.routeId, kind: view.kind, available: view.available, reason: view.reason, modalities: view.modalities, license: view.license })));
  } finally {
    await media.disposeAllAndWait();
  }
});

after(async () => {
  if (!PYTHON) return;
  await keep("finishedAt", new Date().toISOString());
  await rm(root, { recursive: true, force: true });
});

test("sound: procedural audio with a CC0 effect on this Mac", { skip: want("sound"), timeout: 300_000 }, async () => {
  const job = await run("sound", { routeId: "local:tool:sound-mac", modality: "audio", prompt: "a heavy wooden door slam", durationSeconds: 1.5, settings: { seed: 2 } }, 240_000, "audio/wav", "Apache-2.0");
  if (CC0_LIBRARY) {
    const provenance = JSON.parse(await readFile(join(workspace, job.artifacts[0]!.provenancePath), "utf8"));
    assert.equal(provenance.tool.samples[0].license, "CC0-1.0");
  }
});

test("music: ACE-Step 1.5 on this Mac", { skip: want("music"), timeout: 1_200_000 }, async () => {
  await run("music", { routeId: "local:tool:music-mac", modality: "music", prompt: "calm lo-fi piano with soft brushed drums, warm and mellow", durationSeconds: 10, settings: { seed: 7 } }, 1_100_000, "audio/wav", "MIT");
});

test("image: FLUX.2 klein 4B on this Mac", { skip: want("image"), timeout: 1_200_000 }, async () => {
  await run("image", { routeId: "local:tool:image-mac", modality: "image", prompt: "a red lighthouse on a rocky coast at dusk, photograph", count: 1, settings: { size: "384x384", steps: 4, seed: 3 } }, 1_100_000, "image/png", "Apache-2.0");
});

test("video: CogVideoX-2b on this Mac", { skip: want("video"), timeout: 1_200_000 }, async () => {
  await run("video", { routeId: "local:tool:video-mac", modality: "video", prompt: "waves crash against a red lighthouse at dusk", durationSeconds: 1, settings: { seed: 5, width: 320, height: 192 } }, 1_100_000, "video/mp4", "Apache-2.0");
});
