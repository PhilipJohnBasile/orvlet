// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with (Colima VM with the model folders mounted read-only, see the row 1565 receipt):
//   DOCKER_HOST=unix://$HOME/.colima/rescope-media/docker.sock ORVLET_TEST_MEDIA_RUNNER_IMAGE=orvlet-media-runner:1 \
//   ORVLET_TEST_MEDIA_RUNNER_STEPS=sound,music,image,hybrid,cancel,restart,hostkey,movie,soundcli \
//   ORVLET_TEST_MEDIA_EVIDENCE=<dir> pnpm exec tsx --test tests/media-tool-routes-container.row1565.test.ts
// Rows 1565, 1567 and 1570 (specs/media-tool-routes.md) against a genuinely separate runner: a Linux
// container with its own sshd and `runner` user, reached from this Mac only over SSH on 127.0.0.1 with
// a pinned host key (tests/support/containerRunner.ts). It runs the example media tool
// (scripts/media-tools/orvlet_media_tool.py) with real licence-clean models on the container's CPU:
// ACE-Step 1.5 (MIT) music, FLUX.2 [klein] 4B (Apache-2.0) images, CogVideoX-2b (Apache-2.0) video,
// procedural sound with the Kenney CC0 impact library. The model folders are mounted read-only into
// the container (the runner's own model install); prompts, inputs and outputs travel only over SSH.
// Everything goes through the real Local Host media service, the movie service and `orvlet sound`.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import { parseRunnerJobRef } from "../packages/shared/src/node/media-tools/index.ts";
import { runnerIdentity } from "../packages/shared/src/node/runner-environments/index.ts";
import { createMediaCreationHost, type MediaCreationHost } from "../packages/services/src/media-creation/mediaCreationHost.ts";
import type { MediaJobRecord } from "../packages/services/src/media-creation/mediaCreationTypes.ts";
import type { IArtifactService } from "../packages/services/src/artifacts/artifact.ts";
import { locateMovieTools, probeMedia } from "../packages/services/src/movie-projects/movieMedia.ts";
import { withMovieProjects } from "../packages/services/src/movie-projects/movieProjects.ts";
import { loadMovieToolRoutes, mergeLoadedRoutes } from "../packages/services/src/movie-projects/movieToolRoutes.ts";
import { runSoundCommand } from "../apps/orvlet-cli/packages/cli/src/sound-command.ts";
import { REPO_ROOT } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import { RUNNER_HOME, startContainerRunner, type ContainerRunner } from "./support/containerRunner.ts";

const exec = promisify(execFile);
const image = process.env.ORVLET_TEST_MEDIA_RUNNER_IMAGE?.trim() || undefined;
const steps = new Set((process.env.ORVLET_TEST_MEDIA_RUNNER_STEPS ?? "sound").split(",").map((step) => step.trim()));
const evidenceDir = process.env.ORVLET_TEST_MEDIA_EVIDENCE?.trim() || undefined;
const MODELS = process.env.ORVLET_TEST_MEDIA_MODELS_DIR?.trim() || `${process.env.HOME}/.orvlet/models`;
const HF_HUB = process.env.ORVLET_TEST_MEDIA_HF_HUB?.trim() || `${process.env.HOME}/.cache/huggingface/hub`;
const T5 = "models--black-forest-labs--FLUX.1-schnell/snapshots/741f7c3ce8b383c54771c7003378a50191e9efe9/text_encoder_2";
/** The runner-side T5 v1.1 XXL encoder folder (default: FLUX.1-schnell's text_encoder_2 under the HF mount). */
const T5_DIR = process.env.ORVLET_TEST_MEDIA_T5_DIR?.trim() || `/hf/${T5}`;
const LOCAL_PYTHON = process.env.ORVLET_TEST_MEDIA_LOCAL_PYTHON?.trim();
const CC0_LIBRARY = process.env.ORVLET_TEST_MEDIA_CC0_LIBRARY?.trim();
const TOOL = join(REPO_ROOT, "scripts", "media-tools", "orvlet_media_tool.py");
const RUNNER_TOOL = ["/opt/orvlet-media/venv/bin/python", "-I", "/opt/orvlet-media/orvlet_media_tool.py"];
const enabled = image !== undefined;
const want = (step: string) => !enabled || !steps.has(step) ? `step ${step} not selected` : false;

let runner: ContainerRunner;
let root: string;
let workspace: string;
let routesFile: string;
let identity: string;
let localEnv: NodeJS.ProcessEnv;
const evidence: Record<string, unknown> = { row: 1565, image, startedAt: new Date().toISOString() };

function routes() {
  const runnerRoute = (id: string, label: string, args: string[], model: string, license: string, modalities: Record<string, unknown>, timeoutMinutes = 60) => ({
    id, label, on: "runner", environment: "media-box", expectedIdentity: identity, command: [...RUNNER_TOOL, ...args], model, license, modalities, timeoutMinutes,
  });
  return {
    schema: 1,
    routes: [
      runnerRoute("sound-box", "Procedural sound + Kenney CC0", ["sound", "--library", "/opt/orvlet-media/cc0"], "orvlet procedural sound", "Apache-2.0", { audio: { maxCount: 1, maxDurationSeconds: 30 } }),
      runnerRoute("music-box", "ACE-Step 1.5", ["music", "--model-dir", "/models/ACE-Step--Ace-Step1.5", "--device", "cpu"], "ACE-Step/Ace-Step1.5 acestep-v15-turbo", "MIT", { music: { maxCount: 1, minDurationSeconds: 10, maxDurationSeconds: 60 } }),
      runnerRoute("image-box", "FLUX.2 klein 4B", ["image", "--model-dir", "/models/black-forest-labs--FLUX.2-klein-4B", "--device", "cpu"], "black-forest-labs/FLUX.2-klein-4B", "Apache-2.0", { image: { maxCount: 2, acceptsInputAssets: true } }),
      runnerRoute("video-box", "CogVideoX-2b", ["video", "--model-dir", "/models/zai-org--CogVideoX-2b", "--text-encoder-dir", T5_DIR, "--device", "cpu", "--steps", "4"], "zai-org/CogVideoX-2b", "Apache-2.0", { video: { maxCount: 1, maxDurationSeconds: 6, acceptsInputAssets: true } }),
      ...(LOCAL_PYTHON
        ? [{ id: "image-mac", label: "FLUX.2 klein 4B", on: "local", command: [LOCAL_PYTHON, "-I", TOOL, "image", "--model-dir", `${MODELS}/black-forest-labs--FLUX.2-klein-4B`], model: "black-forest-labs/FLUX.2-klein-4B", license: "Apache-2.0", modalities: { image: { maxCount: 1 } }, timeoutMinutes: 20 }]
        : []),
    ],
    hybrids: LOCAL_PYTHON
      ? [
          { id: "still-then-motion", label: "FLUX still on this Mac, CogVideoX motion on the runner", first: "local:tool:image-mac", firstModality: "image", firstSettings: { size: "320x256", steps: 4, seed: 21 }, second: "runner:video-box", modality: "video" },
          { id: "still-then-edit", label: "FLUX still on this Mac, FLUX edit on the runner", first: "local:tool:image-mac", firstModality: "image", firstSettings: { size: "256x256", steps: 4, seed: 9 }, second: "runner:image-box", modality: "image" },
        ]
      : [],
  };
}

const host = (followIntervalMs = 2_000): MediaCreationHost =>
  createMediaCreationHost({ rootDir: () => join(root, "jobs"), toolRoutes: { path: () => routesFile, runnerHost: { env: localEnv } }, followIntervalMs });
const ws = () => ({ workspace: { workspacePath: workspace } });
const consent = (routeId: string, uploadScope: ("prompt" | "inputAssets" | "generatedAssets")[] = ["prompt"]) => ({ routeId, uploadScope, maxCost: 0 });

async function settle(media: MediaCreationHost, jobId: string, timeoutMs: number): Promise<MediaJobRecord> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await media.get({ ...ws(), jobId });
    if (job && ["succeeded", "failed", "canceled", "interrupted", "submission-unknown", "timed-out"].includes(job.state)) return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} did not settle: ${job?.state} ${job?.message}`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

async function runnerFolders(): Promise<string[]> {
  const listed = await runner.shell(`ls ${RUNNER_HOME}/media/.orvlet/media-jobs 2>/dev/null || true`);
  return listed.stdout.split(/\s+/u).filter((entry) => /^m-[0-9a-f]{12}$/u.test(entry)).sort();
}

async function keep(name: string, value: unknown) {
  evidence[name] = value;
  if (evidenceDir) await writeFile(join(evidenceDir, "container-evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
}

function jobSummary(job: MediaJobRecord) {
  return {
    jobId: job.jobId, routeId: job.routeId, routeKind: job.routeKind, state: job.state, providerJobId: job.providerJobId, stage: job.stage,
    history: job.history.map((entry) => `${entry.state}${entry.message ? `: ${entry.message}` : ""}`),
    artifacts: job.artifacts.map((artifact) => ({ path: artifact.path, mime: artifact.mime, bytes: artifact.bytes, sha256: artifact.sha256 })),
    seconds: (job.updatedAt - job.createdAt) / 1_000,
  };
}

async function copyEvidence(job: MediaJobRecord, label: string) {
  if (!evidenceDir) return;
  for (const artifact of job.artifacts) {
    const bytes = await readFile(join(workspace, artifact.path));
    if (bytes.byteLength < 2 * 1024 * 1024) await writeFile(join(evidenceDir, `${label}-${artifact.path.split("/").pop()}`), bytes);
    await writeFile(join(evidenceDir, `${label}-${artifact.provenancePath.split("/").pop()}`), await readFile(join(workspace, artifact.provenancePath)));
  }
}

before(async () => {
  if (!enabled) return;
  root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-media-runner-")));
  workspace = join(root, "project");
  await mkdir(workspace, { recursive: true });
  if (evidenceDir) await mkdir(evidenceDir, { recursive: true });
  runner = await startContainerRunner({
    image: image!,
    withCli: false,
    extraCreateArgs: ["-v", `${MODELS}:/models:ro`, "-v", `${HF_HUB}:/hf:ro`],
  });
  await exec("docker", ["cp", TOOL, `${runner.name}:/opt/orvlet-media/orvlet_media_tool.py`]);
  if (CC0_LIBRARY) await exec("docker", ["cp", CC0_LIBRARY, `${runner.name}:/opt/orvlet-media/cc0`]);
  await runner.shell("chmod -R a+rX /opt/orvlet-media", "root");
  localEnv = { ...runner.local.env };
  delete localEnv.SSH_AUTH_SOCK;
  const environments = { version: 1, environments: [{ name: "media-box", host: "runner", sshConfigFile: runner.sshConfig, directory: "~/media" }] };
  await mkdir(join(runner.local.home, ".orvlet", "cli"), { recursive: true });
  await writeFile(join(runner.local.home, ".orvlet", "cli", "runner-environments.json"), JSON.stringify(environments));
  identity = runnerIdentity(environments.environments[0]!);
  routesFile = join(root, "media-routes.json");
  await writeFile(routesFile, JSON.stringify(routes()));
  await keep("runner", { container: runner.name, identity, hostname: await runner.hostname(), sshPort: runner.port });
});

after(async () => {
  if (!enabled) return;
  await keep("finishedAt", new Date().toISOString());
  await runner.stop();
  await rm(root, { recursive: true, force: true });
});

test("sound: procedural ambience and a CC0 effect made on the runner, imported with provenance", { skip: want("sound"), timeout: 300_000 }, async () => {
  const media = host(500);
  try {
    const views = await media.listRoutes(ws());
    await keep("routes", views.map((view) => ({ routeId: view.routeId, kind: view.kind, available: view.available, reason: view.reason, runnerIdentity: view.runnerIdentity, modalities: view.modalities, license: view.license })));
    const rain = await media.submit({ ...ws(), routeId: "runner:sound-box", modality: "audio", prompt: "steady rain on a tin roof", durationSeconds: 6, settings: { loop: true, seed: 4 }, consent: consent("runner:sound-box") });
    assert.ok(rain.ok, rain.ok ? "" : rain.message);
    const slam = await media.submit({ ...ws(), routeId: "runner:sound-box", modality: "audio", prompt: "a heavy wooden door slam", durationSeconds: 1.5, settings: { seed: 2 }, consent: consent("runner:sound-box") });
    assert.ok(slam.ok);
    for (const [label, submitted] of [["rain", rain], ["slam", slam]] as const) {
      const job = await settle(media, submitted.ok ? submitted.job.jobId : "", 120_000);
      assert.equal(job.state, "succeeded", job.message);
      assert.equal(parseRunnerJobRef(job.providerJobId!).identity, identity);
      const provenance = JSON.parse(await readFile(join(workspace, job.artifacts[0]!.provenancePath), "utf8"));
      if (label === "slam") assert.equal(provenance.tool.samples[0].license, "CC0-1.0");
      await keep(`sound-${label}`, { ...jobSummary(job), tool: provenance.tool });
      await copyEvidence(job, `sound-${label}`);
    }
  } finally {
    await media.disposeAllAndWait();
  }
});

test("music: ACE-Step 1.5 on the runner's CPU", { skip: want("music"), timeout: 1_200_000 }, async () => {
  const media = host();
  try {
    const result = await media.submit({ ...ws(), routeId: "runner:music-box", modality: "music", prompt: "calm lo-fi piano with soft brushed drums, warm and mellow", durationSeconds: 10, settings: { seed: 7 }, consent: consent("runner:music-box") });
    assert.ok(result.ok, result.ok ? "" : result.message);
    const job = await settle(media, result.ok ? result.job.jobId : "", 1_100_000);
    assert.equal(job.state, "succeeded", job.message);
    assert.equal(job.artifacts[0]!.mime, "audio/wav");
    const provenance = JSON.parse(await readFile(join(workspace, job.artifacts[0]!.provenancePath), "utf8"));
    assert.equal(provenance.tool.license, "MIT");
    assert.equal(provenance.tool.device, "cpu");
    await keep("music", { ...jobSummary(job), tool: provenance.tool });
    await copyEvidence(job, "music");
  } finally {
    await media.disposeAllAndWait();
  }
});

test("image: FLUX.2 klein 4B on the runner's CPU", { skip: want("image"), timeout: 1_200_000 }, async () => {
  const media = host();
  try {
    const result = await media.submit({ ...ws(), routeId: "runner:image-box", modality: "image", prompt: "a red lighthouse on a rocky coast at dusk, photograph", count: 1, settings: { size: "384x384", steps: 4, seed: 3 }, consent: consent("runner:image-box") });
    assert.ok(result.ok, result.ok ? "" : result.message);
    const job = await settle(media, result.ok ? result.job.jobId : "", 1_100_000);
    assert.equal(job.state, "succeeded", job.message);
    assert.equal(job.artifacts[0]!.mime, "image/png");
    const provenance = JSON.parse(await readFile(join(workspace, job.artifacts[0]!.provenancePath), "utf8"));
    await keep("image", { ...jobSummary(job), tool: provenance.tool });
    await copyEvidence(job, "image");
  } finally {
    await media.disposeAllAndWait();
  }
});

test("hybrid: a FLUX still on this Mac becomes CogVideoX motion on the runner", { skip: want("hybrid") || (LOCAL_PYTHON ? false : "ORVLET_TEST_MEDIA_LOCAL_PYTHON is not set"), timeout: 3_600_000 }, async () => {
  const media = host();
  try {
    // The runner's CPU VAE decode dominates; ORVLET_TEST_MEDIA_HYBRID_VIDEO_SIZE (e.g. 208x128; the tool takes 128-768 pixels high) keeps
    // the step inside one lane window.
    const [width, height] = (process.env.ORVLET_TEST_MEDIA_HYBRID_VIDEO_SIZE ?? "320x192").split("x").map(Number);
    const result = await media.submit({ ...ws(), routeId: "hybrid:still-then-motion", modality: "video", prompt: "waves crash against a red lighthouse at dusk", durationSeconds: 1, settings: { seed: 5, steps: 6, width, height, strength: 0.7 }, consent: consent("hybrid:still-then-motion", ["prompt", "generatedAssets"]) });
    assert.ok(result.ok, result.ok ? "" : result.message);
    const job = await settle(media, result.ok ? result.job.jobId : "", 3_300_000);
    assert.equal(job.state, "succeeded", job.message);
    assert.deepEqual(job.artifacts.map((artifact) => artifact.mime), ["image/png", "video/mp4"]);
    const ref = parseRunnerJobRef(job.providerJobId!);
    const uploaded = await runner.shell(`sha256sum ${RUNNER_HOME}/media/.orvlet/media-jobs/${ref.id}/inputs/* | cut -d' ' -f1`);
    assert.equal(uploaded.stdout.trim(), job.artifacts[0]!.sha256, "stage 2 received exactly stage 1's still");
    const tools = await locateMovieTools();
    const clip = await probeMedia(tools, join(workspace, job.artifacts[1]!.path));
    const provenance = JSON.parse(await readFile(join(workspace, job.artifacts[1]!.provenancePath), "utf8"));
    await keep("hybrid", { ...jobSummary(job), clip, tool: provenance.tool, stageOneTool: JSON.parse(await readFile(join(workspace, job.artifacts[0]!.provenancePath), "utf8")).tool });
    await copyEvidence(job, "hybrid");
  } finally {
    await media.disposeAllAndWait();
  }
});

test("hybrid image: a FLUX still on this Mac is edited by FLUX on the runner", { skip: want("hybridimage") || (LOCAL_PYTHON ? false : "ORVLET_TEST_MEDIA_LOCAL_PYTHON is not set"), timeout: 1_200_000 }, async () => {
  const media = host();
  try {
    const result = await media.submit({ ...ws(), routeId: "hybrid:still-then-edit", modality: "image", prompt: "the same lighthouse at night under a starry sky", count: 1, settings: { seed: 4, steps: 4, size: "256x256" }, consent: consent("hybrid:still-then-edit", ["prompt", "generatedAssets"]) });
    assert.ok(result.ok, result.ok ? "" : result.message);
    const job = await settle(media, result.ok ? result.job.jobId : "", 1_100_000);
    assert.equal(job.state, "succeeded", job.message);
    assert.equal(job.routeKind, "hybrid");
    assert.deepEqual(job.artifacts.map((artifact) => artifact.mime), ["image/png", "image/png"]);
    const ref = parseRunnerJobRef(job.providerJobId!);
    const uploaded = await runner.shell(`sha256sum ${RUNNER_HOME}/media/.orvlet/media-jobs/${ref.id}/inputs/* | cut -d' ' -f1`);
    assert.equal(uploaded.stdout.trim(), job.artifacts[0]!.sha256, "stage 2 received exactly stage 1's still");
    const provenance = (index: number) => readFile(join(workspace, job.artifacts[index]!.provenancePath), "utf8").then((text) => JSON.parse(text));
    const [stageOne, stageTwo] = [await provenance(0), await provenance(1)];
    await keep("hybridimage", { ...jobSummary(job), stageOne: { stage: stageOne.stage, stageKind: stageOne.stageKind, tool: stageOne.tool }, stageTwo: { stage: stageTwo.stage, stageKind: stageTwo.stageKind, tool: stageTwo.tool } });
    await copyEvidence(job, "hybridimage");
  } finally {
    await media.disposeAllAndWait();
  }
});

test("cancel: a running CogVideoX job stops on the runner", { skip: want("cancel"), timeout: 600_000 }, async () => {
  const media = host(1_000);
  try {
    const result = await media.submit({ ...ws(), routeId: "runner:video-box", modality: "video", prompt: "a slow pan across a misty forest", durationSeconds: 6, settings: { steps: 50 }, consent: consent("runner:video-box") });
    assert.ok(result.ok);
    const jobId = result.ok ? result.job.jobId : "";
    let job = (await media.get({ ...ws(), jobId }))!;
    for (let i = 0; i < 120 && job.state !== "running"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      job = (await media.get({ ...ws(), jobId }))!;
    }
    assert.equal(job.state, "running", job.message);
    // [o] keeps pgrep from matching the checking shell's own command line.
    const before = await runner.shell("pgrep -f '[o]rvlet_media_tool.py' | wc -l");
    assert.ok(Number(before.stdout.trim()) > 0, "the tool runs on the runner");
    const canceled = await media.cancel({ ...ws(), jobId });
    assert.equal(canceled?.state, "canceled", canceled?.message);
    const afterCancel = await runner.shell("pgrep -f '[o]rvlet_media_tool.py' | wc -l");
    assert.equal(afterCancel.stdout.trim(), "0", "no tool process is left on the runner");
    await keep("cancel", { ...jobSummary(canceled!), toolProcessesBefore: Number(before.stdout.trim()), toolProcessesAfter: Number(afterCancel.stdout.trim()) });
  } finally {
    await media.disposeAllAndWait();
  }
});

test("restart: a Host that stops while ACE-Step runs follows the same runner job to its result", { skip: want("restart"), timeout: 1_200_000 }, async () => {
  const first = host();
  const result = await first.submit({ ...ws(), routeId: "runner:music-box", modality: "music", prompt: "gentle acoustic guitar ballad", durationSeconds: 10, settings: { seed: 3 }, consent: consent("runner:music-box") });
  assert.ok(result.ok);
  const jobId = result.ok ? result.job.jobId : "";
  for (let i = 0; i < 60 && (await first.get({ ...ws(), jobId }))?.state !== "running"; i += 1) await new Promise((resolve) => setTimeout(resolve, 1_000));
  const foldersBefore = await runnerFolders();
  await first.disposeAllAndWait();
  const stopped = (await first.get({ ...ws(), jobId }))!;
  const second = host();
  try {
    const job = await settle(second, jobId, 1_100_000);
    assert.equal(job.state, "succeeded", job.message);
    assert.deepEqual(await runnerFolders(), foldersBefore, "the runner job was not started again");
    await keep("restart", { stateWhenHostStopped: stopped.state, ...jobSummary(job), runnerFolders: foldersBefore.length });
    await copyEvidence(job, "restart");
  } finally {
    await second.disposeAllAndWait();
  }
});

test("host key: a changed runner host key refuses before anything reaches the runner", { skip: want("hostkey"), timeout: 120_000 }, async () => {
  const knownHosts = (await readFile(runner.sshConfig, "utf8")).match(/UserKnownHostsFile (\S+)/u)![1]!;
  const original = await readFile(knownHosts, "utf8");
  const { stdout } = await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(root, "impostor"), "-C", "impostor"]).then(() => readFile(join(root, "impostor.pub"), "utf8").then((text) => ({ stdout: text })));
  await writeFile(knownHosts, `[127.0.0.1]:${runner.port} ${stdout.trim().split(/\s+/u).slice(0, 2).join(" ")}\n`);
  const media = host(500);
  try {
    const foldersBefore = await runnerFolders();
    const result = await media.submit({ ...ws(), routeId: "runner:sound-box", modality: "audio", prompt: "a short click", durationSeconds: 0.5, consent: consent("runner:sound-box") });
    assert.ok(result.ok);
    const job = result.ok ? result.job : undefined;
    assert.equal(job?.state, "failed", job?.message);
    assert.match(job?.message ?? "", /host key|Host key/u);
    assert.deepEqual(await runnerFolders(), foldersBefore);
    await keep("hostkey", jobSummary(job!));
  } finally {
    await media.disposeAllAndWait();
    await writeFile(knownHosts, original);
  }
});

test("movie: CogVideoX shots generated on the runner beside a procedural shot, regenerated alone, exported with captions", { skip: want("movie"), timeout: 7_200_000 }, async () => {
  const tools = await locateMovieTools();
  const stub = { listArtifacts: async () => [] } as unknown as IArtifactService;
  const { createProceduralSlateRoute } = await import("../packages/services/src/movie-projects/movieRoutes.ts");
  const service = withMovieProjects(stub, async () => true, {
    routes: [createProceduralSlateRoute()],
    commandRoutes: async () => mergeLoadedRoutes(await loadMovieToolRoutes(routesFile, { env: localEnv })),
  });
  const scope = { taskId: "task-1", workspacePath: workspace };
  const created = await service.createMovieProject!({ ...scope, title: "Runner coast", output: { width: 320, height: 192, fps: 8 } });
  const movieId = created.movie.id;
  const edit = async (change: Parameters<NonNullable<typeof service.editMovieProject>>[0]["edit"]) =>
    service.editMovieProject!({ ...scope, movieId, expectedRev: (await service.readMovieProject!({ ...scope, movieId })).movie.rev, edit: change });
  await edit({ type: "addScene", id: "scene-1", title: "Coast" });
  await edit({ type: "addScene", id: "scene-2", title: "Night" });
  await edit({ type: "addShot", id: "shot-1", sceneId: "scene-1", title: "Waves", prompt: "waves crash against a red lighthouse at dusk", durationSeconds: 1, caption: "The coast at dusk." });
  await edit({ type: "addShot", id: "shot-2", sceneId: "scene-1", title: "Slate", prompt: "title slate", durationSeconds: 1 });
  await edit({ type: "addShot", id: "shot-3", sceneId: "scene-2", title: "Beam", prompt: "a lighthouse beam sweeps over a dark sea", durationSeconds: 1, caption: "Night falls." });
  const info = (await service.readMovieProject!({ ...scope, movieId })).routes.find((route) => route.id === "runner-video-box")!;
  assert.equal(info.available, true, info.reason);
  assert.equal(info.kind, "external");
  const shots: Record<string, unknown> = {};
  for (const [shotId, routeId, seed] of [["shot-1", "runner-video-box", 1], ["shot-2", "procedural-slate", 2], ["shot-3", "runner-video-box", 3]] as const) {
    const result = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId, routeId, seed } });
    assert.equal(result.outcome?.ok, true, result.outcome?.reason);
    shots[shotId] = { routeId, seed };
  }
  const read = async () => (await service.readMovieProject!({ ...scope, movieId })).movie;
  const shotFile = (movie: Awaited<ReturnType<typeof read>>, sceneIndex: number, shotIndex: number) => {
    const shot = movie.scenes[sceneIndex]!.shots[shotIndex]!;
    return join(workspace, "movies", movieId, shot.revisions.find((revision) => revision.id === shot.activeRevisionId)!.path);
  };
  let movie = await read();
  const before = { s2: await readFile(shotFile(movie, 0, 1)), s3: await readFile(shotFile(movie, 1, 0)) };
  const regenerated = await service.runMovieOperation!({ ...scope, movieId, operation: { type: "generate", shotId: "shot-1", routeId: "runner-video-box", seed: 11 } });
  assert.equal(regenerated.outcome?.ok, true, regenerated.outcome?.reason);
  movie = await read();
  assert.equal(movie.scenes[0]!.shots[0]!.revisions.length, 2);
  assert.deepEqual(await readFile(shotFile(movie, 0, 1)), before.s2, "the procedural shot is byte-identical");
  assert.deepEqual(await readFile(shotFile(movie, 1, 0)), before.s3, "the other runner shot is byte-identical");
  const exported = await service.exportMovieProject!({ ...scope, movieId });
  assert.equal(exported.verification.ok, true);
  const folder = join(workspace, "movies", movieId);
  const probe = await probeMedia(tools, join(folder, exported.outputPath));
  const srt = await readFile(join(folder, exported.srtPath), "utf8");
  assert.match(srt, /The coast at dusk\./u);
  assert.match(srt, /Night falls\./u);
  if (evidenceDir) {
    await writeFile(join(evidenceDir, "movie.mp4"), await readFile(join(folder, exported.outputPath)));
    await writeFile(join(evidenceDir, "movie.srt"), srt);
  }
  await keep("movie", {
    movieId, shots, export: { outputPath: exported.outputPath, verification: exported.verification, probe, sha256: exported.sha256 },
    revisions: movie.scenes.flatMap((scene) => scene.shots.map((shot) => ({ shot: shot.id, revisions: shot.revisions.map((revision) => ({ route: revision.route?.id, seed: revision.seed })) }))),
  });
});

test("orvlet sound: a runner ambience and a CC0 effect placed with loop and fades, exported and verified", { skip: want("soundcli"), timeout: 300_000 }, async () => {
  const media = join(localEnv.HOME!, ".orvlet", "media-routes", "v1");
  await mkdir(media, { recursive: true });
  await writeFile(join(media, "routes.json"), JSON.stringify(routes()));
  const capture = () => {
    let value = "";
    return { stream: new Writable({ write(chunk, _e, callback) { value += chunk.toString(); callback(); } }), text: () => value };
  };
  const sound = async (argv: string[]) => {
    const out = capture();
    const err = capture();
    const code = await runSoundCommand({ argv, stdout: out.stream, stderr: err.stream, cwd: root, env: localEnv as Record<string, string> });
    return { code, out: out.text(), err: err.text() };
  };
  const log: unknown[] = [];
  const step = async (argv: string[]) => {
    const result = await sound(argv);
    log.push({ argv, ...result });
    assert.equal(result.code, 0, `${argv.join(" ")}: ${result.err}`);
    return result;
  };
  await step(["new", "scene", "--name", "Runner scene"]);
  await step(["generate", "scene", "--route", "runner:sound-box", "--prompt", "steady rain on a tin roof", "--duration", "4", "--loop", "--seed", "4", "--id", "rain", "--accept-upload"]);
  await step(["generate", "scene", "--route", "runner:sound-box", "--prompt", "a heavy wooden door slam", "--duration", "1.5", "--seed", "2", "--id", "slam", "--accept-upload"]);
  await step(["track", "scene", "--id", "ambience", "--gain-db", "-6"]);
  await step(["place", "scene", "--asset", "rain", "--track", "ambience", "--at", "0", "--duration", "10", "--loop", "--fade-in", "1", "--fade-out", "2", "--id", "bed"]);
  // The matched CC0 sample decides which targets are reachable: level matching is refused when
  // the needed gain would push the peak past -1 dBFS (specs/sound-timeline.md), so aim at the
  // loudest feasible target for the sample this library actually picked.
  const slamLevels = JSON.parse(await readFile(join(root, "scene", "sound-project.json"), "utf8")).assets.find((asset: { id: string }) => asset.id === "slam");
  const maxGainDb = -1 - slamLevels.peakDbfs - 0.1;
  const slamTarget = Math.min(-20, Math.floor((slamLevels.integratedLufs + maxGainDb) * 10) / 10);
  await step(["place", "scene", "--asset", "slam", "--track", "fx", "--at", "4.5", "--fade-out", "0.2", "--target-lufs", String(slamTarget), "--id", "hit"]);
  await step(["timeline", "scene"]);
  await step(["export", "scene", "--out", "out/scene.wav"]);
  await step(["verify", "scene", "--export", "out/scene.wav"]);
  const project = JSON.parse(await readFile(join(root, "scene", "sound-project.json"), "utf8"));
  const rain = project.assets.find((asset: { id: string }) => asset.id === "rain");
  const slam = project.assets.find((asset: { id: string }) => asset.id === "slam");
  assert.equal(rain.loopable, true);
  assert.equal(rain.provenance.runnerIdentity, identity);
  assert.equal(slam.provenance.samples[0].license, "CC0-1.0");
  const timing = JSON.parse(await readFile(join(root, "out", "scene.timing.json"), "utf8"));
  if (evidenceDir) {
    await writeFile(join(evidenceDir, "sound-scene.wav"), await readFile(join(root, "out", "scene.wav")));
    await writeFile(join(evidenceDir, "sound-scene.timing.json"), JSON.stringify(timing, null, 2));
    await writeFile(join(evidenceDir, "sound-scene.timeline.svg"), await readFile(join(root, "out", "scene.timeline.svg")));
    await writeFile(join(evidenceDir, "sound-project.json"), JSON.stringify(project, null, 2));
  }
  await keep("soundcli", { log: log.map((entry) => ({ ...(entry as object), out: String((entry as { out: string }).out).slice(0, 2000) })), assets: project.assets.map((asset: Record<string, unknown>) => ({ id: asset.id, loopable: asset.loopable, loop: asset.loop, integratedLufs: asset.integratedLufs, provenance: asset.provenance })) });
});
