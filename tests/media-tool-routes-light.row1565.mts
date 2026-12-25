// Row 1565 lightweight real-run proof (specs/media-tool-routes.md): a user-owned Linux runner in a
// container over SSH, declared through the real media tool routes, for image, music and a hybrid
// image->video job. The tool is tests/support/media-runner-light/orvlet_media_tool.py (procedural,
// no learned weights, Apache-2.0); the point of this run is the route machinery, not model quality.
//
// Build: docker build -t orvlet-media-runner-light:1 tests/support/media-runner-light
// Run:   DOCKER_HOST=unix://$HOME/.colima/default/docker.sock \
//        ORVLET_TEST_MEDIA_RUNNER_IMAGE=orvlet-media-runner-light:1 \
//        ORVLET_TEST_MEDIA_EVIDENCE=<dir> \
//        pnpm exec tsx --test tests/media-tool-routes-light.row1565.mts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { after, before } from "node:test";
import { parseRunnerJobRef } from "../packages/shared/src/node/media-tools/index.ts";
import { runnerIdentity } from "../packages/shared/src/node/runner-environments/index.ts";
import { createMediaCreationHost, type MediaCreationHost } from "../packages/services/src/media-creation/mediaCreationHost.ts";
import type { MediaJobRecord } from "../packages/services/src/media-creation/mediaCreationTypes.ts";
import { REPO_ROOT } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import { startContainerRunner, type ContainerRunner } from "./support/containerRunner.ts";

const exec = promisify(execFile);
const image = process.env.ORVLET_TEST_MEDIA_RUNNER_IMAGE?.trim();
const evidenceDir = process.env.ORVLET_TEST_MEDIA_EVIDENCE?.trim();
const enabled = image !== undefined;
const TOOL = join(REPO_ROOT, "tests", "support", "media-runner-light", "orvlet_media_tool.py");
const RUNNER_TOOL = ["/usr/bin/python3", "-I", "/opt/orvlet-media/light-tool.py"];

let runner: ContainerRunner;
let root: string;
let workspace: string;
let routesFile: string;
let identity: string;
let localEnv: NodeJS.ProcessEnv;
const evidence: Record<string, unknown> = { row: 1565, image, startedAt: new Date().toISOString() };

const routes = () => ({
  schema: 1,
  routes: [
    {
      id: "image-box", label: "Procedural poster on the runner", on: "runner", environment: "media-box",
      expectedIdentity: identity, command: [...RUNNER_TOOL, "image"], model: "orvlet lightweight procedural tool",
      license: "Apache-2.0", modalities: { image: { maxCount: 2, acceptsInputAssets: true } }, timeoutMinutes: 10,
    },
    {
      id: "music-box", label: "Procedural music on the runner", on: "runner", environment: "media-box",
      expectedIdentity: identity, command: [...RUNNER_TOOL, "music"], model: "orvlet lightweight procedural tool",
      license: "Apache-2.0", modalities: { music: { maxCount: 1, minDurationSeconds: 1, maxDurationSeconds: 30 } }, timeoutMinutes: 10,
    },
    {
      id: "video-box", label: "ffmpeg pan/zoom on the runner", on: "runner", environment: "media-box",
      expectedIdentity: identity, command: [...RUNNER_TOOL, "video"], model: "orvlet lightweight procedural tool",
      license: "Apache-2.0", modalities: { video: { maxCount: 1, maxDurationSeconds: 6, acceptsInputAssets: true } }, timeoutMinutes: 10,
    },
    {
      id: "image-mac", label: "Procedural poster on this Mac", on: "local", command: ["/usr/bin/python3", "-I", TOOL, "image"],
      model: "orvlet lightweight procedural tool", license: "Apache-2.0", modalities: { image: { maxCount: 1 } }, timeoutMinutes: 5,
    },
  ],
  hybrids: [
    {
      id: "still-then-motion", label: "Poster here, motion on the runner", first: "local:tool:image-mac",
      firstModality: "image", firstSettings: { size: "320x240", seed: 5 }, second: "runner:video-box", modality: "video",
    },
  ],
});

const host = (followIntervalMs = 500): MediaCreationHost =>
  createMediaCreationHost({ rootDir: () => join(root, "jobs"), toolRoutes: { path: () => routesFile, runnerHost: { env: localEnv } }, followIntervalMs });
const ws = () => ({ workspace: { workspacePath: workspace } });
const consent = (routeId: string, uploadScope: ("prompt" | "inputAssets" | "generatedAssets")[] = ["prompt"]) => ({ routeId, uploadScope, maxCost: 0 });

async function settle(media: MediaCreationHost, jobId: string, timeoutMs: number): Promise<MediaJobRecord> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await media.get({ ...ws(), jobId });
    if (job && ["succeeded", "failed", "canceled", "interrupted", "submission-unknown", "timed-out"].includes(job.state)) return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} did not settle: ${job?.state} ${job?.message}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function jobSummary(job: MediaJobRecord) {
  return {
    jobId: job.jobId, routeId: job.routeId, routeKind: job.routeKind, state: job.state, stage: job.stage,
    providerJobId: job.providerJobId, message: job.message,
    history: job.history.map((entry) => `${entry.state}${entry.message ? `: ${entry.message}` : ""}`),
    artifacts: job.artifacts.map((artifact) => ({ path: artifact.path, mime: artifact.mime, bytes: artifact.bytes, sha256: artifact.sha256, stage: artifact.stage })),
    seconds: (job.updatedAt - job.createdAt) / 1000,
  };
}

async function keep(name: string, value: unknown) {
  evidence[name] = value;
  if (evidenceDir) await writeFile(join(evidenceDir, "container-evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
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
  root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-media-light-")));
  workspace = join(root, "project");
  await mkdir(workspace, { recursive: true });
  if (evidenceDir) await mkdir(evidenceDir, { recursive: true });
  runner = await startContainerRunner({ image: image!, withCli: false });
  await exec("docker", ["cp", TOOL, `${runner.name}:/opt/orvlet-media/light-tool.py`]);
  await runner.shell("chmod 0755 /opt/orvlet-media/light-tool.py", "root");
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

const steps = new Set((process.env.ORVLET_TEST_MEDIA_RUNNER_STEPS ?? "image,music,hybrid").split(",").map((step) => step.trim()));
const want = (step: string) => !enabled || !steps.has(step) ? `step ${step} not selected` : false;

test("route status: local, runner and hybrid routes are listed as available with their capabilities", { skip: want("routes"), timeout: 120_000 }, async () => {
  const media = host();
  try {
    const views = await media.listRoutes(ws());
    await keep("routes", views.map((view) => ({ routeId: view.routeId, kind: view.kind, available: view.available, reason: view.reason, runnerIdentity: view.runnerIdentity, modalities: view.modalities, license: view.license })));
    for (const routeId of ["runner:image-box", "runner:music-box", "runner:video-box", "local:tool:image-mac", "hybrid:still-then-motion"]) {
      const view = views.find((candidate) => candidate.routeId === routeId);
      assert.ok(view, `${routeId} is listed`);
      assert.equal(view.available, true, `${routeId}: ${view.reason ?? ""}`);
    }
    assert.equal(views.find((view) => view.routeId === "hybrid:still-then-motion")?.kind, "hybrid");
  } finally {
    await media.disposeAllAndWait();
  }
});

test("image on the runner over SSH: submitted, followed and imported with its provenance", { skip: want("image"), timeout: 300_000 }, async () => {
  const media = host();
  try {
    const result = await media.submit({ ...ws(), routeId: "runner:image-box", modality: "image", prompt: "a red lighthouse on a rocky coast", count: 1, settings: { seed: 3 }, consent: consent("runner:image-box") });
    assert.ok(result.ok, result.ok ? "" : result.message);
    const job = await settle(media, result.ok ? result.job.jobId : "", 240_000);
    assert.equal(job.state, "succeeded", job.message);
    assert.equal(job.routeKind, "external");
    assert.equal(parseRunnerJobRef(job.providerJobId!).identity, identity);
    assert.equal(job.artifacts[0]?.mime, "image/png");
    const provenance = JSON.parse(await readFile(join(workspace, job.artifacts[0]!.provenancePath), "utf8"));
    assert.equal(provenance.tool.license, "Apache-2.0");
    await keep("image", { ...jobSummary(job), tool: provenance.tool });
    await copyEvidence(job, "image");
  } finally {
    await media.disposeAllAndWait();
  }
});

test("music on the runner over SSH: succeeded with a WAV", { skip: want("music"), timeout: 300_000 }, async () => {
  const media = host();
  try {
    const result = await media.submit({ ...ws(), routeId: "runner:music-box", modality: "music", prompt: "calm warm chords", durationSeconds: 2, settings: { seed: 7 }, consent: consent("runner:music-box") });
    assert.ok(result.ok, result.ok ? "" : result.message);
    const job = await settle(media, result.ok ? result.job.jobId : "", 240_000);
    assert.equal(job.state, "succeeded", job.message);
    assert.equal(job.artifacts[0]?.mime, "audio/wav");
    await keep("music", { ...jobSummary(job) });
    await copyEvidence(job, "music");
  } finally {
    await media.disposeAllAndWait();
  }
});

test("hybrid video: a still made here becomes motion on the runner", { skip: want("hybrid"), timeout: 600_000 }, async () => {
  const media = host();
  try {
    const result = await media.submit({
      ...ws(), routeId: "hybrid:still-then-motion", modality: "video", prompt: "the poster drifts",
      durationSeconds: 1, settings: { seed: 5 }, consent: consent("hybrid:still-then-motion", ["prompt", "generatedAssets"]),
    });
    assert.ok(result.ok, result.ok ? "" : result.message);
    const job = await settle(media, result.ok ? result.job.jobId : "", 540_000);
    assert.equal(job.state, "succeeded", job.message);
    assert.equal(job.routeKind, "hybrid");
    assert.equal(job.stage, 2);
    const stages = [];
    for (const artifact of job.artifacts) {
      const provenance = JSON.parse(await readFile(join(workspace, artifact.provenancePath), "utf8"));
      stages.push({ mime: artifact.mime, stage: provenance.stage, stageKind: provenance.stageKind, tool: provenance.tool });
    }
    assert.ok(stages.some((artifact) => artifact.stage === 1 && artifact.stageKind === "local" && artifact.mime === "image/png"), JSON.stringify(stages));
    assert.ok(stages.some((artifact) => artifact.stage === 2 && artifact.stageKind === "external" && artifact.mime === "video/mp4"), JSON.stringify(stages));
    const stageTwo = stages.find((artifact) => artifact.stage === 2)!;
    await keep("hybrid", { ...jobSummary(job), tool: stageTwo.tool, stages: stages.map(({ mime, stage, stageKind }) => ({ mime, stage, stageKind })) });
    await copyEvidence(job, "hybrid");
  } finally {
    await media.disposeAllAndWait();
  }
});
