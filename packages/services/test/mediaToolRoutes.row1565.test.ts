// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/services/test/mediaToolRoutes.row1565.test.ts
// specs/media-tool-routes.md: the route file, local tool routes, runner tool routes (consent, upload,
// asynchronous follow, import with SHA-256 check, cancellation on the runner, failures, identity
// changes, restart recovery without a second start) and hybrid routes (stage 1 kept on this Mac,
// uploaded as stage 2's input). The runner is a stand-in whose `ssh` runs the remote command with
// this machine's sh; the real SSH path is the container test.
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { parseMediaToolRoutes } from "@orvlet/shared/media-tool-routes";
import { fetchRunnerMediaOutput, parseRunnerJobRef } from "@orvlet/shared/node/media-tools";
import { createMediaCreationHost, type MediaCreationHost } from "../src/media-creation/mediaCreationHost.js";
import type { MediaJobRecord } from "../src/media-creation/mediaCreationTypes.js";
import { createFakeRunner, type FakeRunner } from "./support/fakeRunner.js";

async function setup(options: { hybrid?: boolean } = {}) {
  const runner = await createFakeRunner();
  const workspace = join(runner.root, "project");
  await mkdir(workspace, { recursive: true });
  const routesFile = join(runner.root, "media-routes.json");
  const file = {
    schema: 1,
    routes: [
      {
        id: "music-mac", label: "Music tool", on: "local", command: runner.tool, model: "scripted/music", license: "MIT",
        modalities: { music: { maxCount: 1, minDurationSeconds: 10, maxDurationSeconds: 60 } },
      },
      {
        id: "stills-mac", label: "Stills tool", on: "local", command: runner.tool, model: "scripted/image", license: "Apache-2.0",
        modalities: { image: { maxCount: 1 } },
      },
      {
        id: "video-box", label: "Video tool", on: "runner", environment: "media-box", expectedIdentity: runner.identity,
        command: runner.tool, model: "scripted/video", revision: "abc123", license: "Apache-2.0", timeoutMinutes: 5,
        modalities: { video: { maxCount: 1, maxDurationSeconds: 6, acceptsInputAssets: true } },
      },
      {
        id: "sound-box", label: "Sound tool", on: "runner", environment: "media-box", expectedIdentity: runner.identity,
        command: runner.tool, model: "scripted/sound", license: "Apache-2.0",
        modalities: { audio: { maxCount: 1, maxDurationSeconds: 30 } },
      },
    ],
    hybrids: options.hybrid === false ? [] : [
      { id: "still-then-video", label: "Still here, motion on the runner", first: "local:tool:stills-mac", firstModality: "image", firstSettings: { size: "512x320" }, second: "runner:video-box", modality: "video" },
    ],
  };
  await writeFile(routesFile, JSON.stringify(file));
  const jobs = join(runner.root, "jobs");
  const make = () =>
    createMediaCreationHost({
      rootDir: () => jobs,
      toolRoutes: { path: () => routesFile, runnerHost: { env: runner.env, sshProgram: runner.sshProgram } },
      followIntervalMs: 50,
    });
  return { runner, workspace, routesFile, make, ws: { workspace: { workspacePath: workspace } } };
}

async function settled(host: MediaCreationHost, ws: { workspace: { workspacePath: string } }, jobId: string, timeoutMs = 20_000): Promise<MediaJobRecord> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await host.get({ ...ws, jobId });
    if (job && ["succeeded", "failed", "canceled", "interrupted", "submission-unknown", "timed-out"].includes(job.state)) return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} did not settle: ${job?.state} ${job?.message}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function runnerJobs(runner: FakeRunner): Promise<string[]> {
  return (await readdir(join(runner.runnerDir, ".orvlet", "media-jobs")).catch(() => [])).sort();
}

function consent(routeId: string, uploadScope: ("prompt" | "inputAssets" | "generatedAssets")[] = ["prompt"]) {
  return { routeId, uploadScope, maxCost: 0 };
}

test("the route file is validated: secrets, relative local programs and dangling hybrids are refused", () => {
  const ok = parseMediaToolRoutes(JSON.stringify({ schema: 1, routes: [] }));
  assert.equal(ok.problem, undefined);
  const secret = parseMediaToolRoutes(JSON.stringify({ schema: 1, routes: [{ id: "a", label: "A", on: "runner", environment: "box", expectedIdentity: "ssh://h/x", command: ["tool"], model: "m", license: "MIT", modalities: { image: {} }, env: { HF_TOKEN: "x" } }] }));
  assert.match(secret.problem ?? "", /secrets/);
  const relative = parseMediaToolRoutes(JSON.stringify({ schema: 1, routes: [{ id: "a", label: "A", on: "local", command: ["python3"], model: "m", license: "MIT", modalities: { image: {} } }] }));
  assert.match(relative.problem ?? "", /absolute path/);
  const dangling = parseMediaToolRoutes(JSON.stringify({ schema: 1, routes: [], hybrids: [{ id: "h", label: "H", first: "local:orvlet-engine-image", firstModality: "image", second: "runner:nope", modality: "video" }] }));
  assert.match(dangling.problem ?? "", /not a runner route/);
  const unknown = parseMediaToolRoutes(JSON.stringify({ schema: 1, routes: [], extra: true }));
  assert.ok(unknown.problem);
});

test("routes list per-model capabilities; a changed runner identity makes the route unavailable before anything connects", async () => {
  const { runner, make, ws } = await setup();
  const host = make();
  try {
    let routes = await host.listRoutes(ws);
    const video = routes.find((route) => route.routeId === "runner:video-box")!;
    assert.equal(video.available, true);
    assert.equal(video.kind, "external");
    assert.equal(video.runnerIdentity, runner.identity);
    assert.equal(video.license, "Apache-2.0");
    assert.deepEqual(video.modalities.video, { maxCount: 1, maxDurationSeconds: 6, acceptsInputAssets: true });
    const hybrid = routes.find((route) => route.routeId === "hybrid:still-then-video")!;
    assert.equal(hybrid.kind, "hybrid");
    assert.deepEqual(hybrid.stages?.map((stage) => [stage.kind, stage.routeId]), [["local", "local:tool:stills-mac"], ["external", "runner:video-box"]]);
    const music = routes.find((route) => route.routeId === "local:tool:music-mac")!;
    assert.equal(music.kind, "local");
    assert.equal(music.modalities.music?.minDurationSeconds, 10);
    await runner.setEnvironment("runner@other-machine");
    routes = await host.listRoutes(ws);
    assert.match(routes.find((route) => route.routeId === "runner:video-box")!.reason ?? "", /is now ssh:\/\/runner@other-machine/);
    assert.match(routes.find((route) => route.routeId === "hybrid:still-then-video")!.reason ?? "", /Stage 2/);
    assert.deepEqual(await runnerJobs(runner), [], "listing never contacts the runner");
  } finally {
    await host.disposeAllAndWait();
  }
});

test("a runner job needs consent, uploads only what it names, is followed asynchronously and imported with its SHA-256 checked", async () => {
  const { runner, workspace, make, ws } = await setup();
  await writeFile(join(workspace, "first.png"), Buffer.from("first-frame-bytes"));
  const host = make();
  try {
    const refused = await host.submit({ ...ws, routeId: "runner:video-box", modality: "video", prompt: "a lighthouse at dusk", durationSeconds: 4 });
    assert.equal(refused.ok, false);
    assert.equal(!refused.ok && refused.code, "consent-required");
    const scope = await host.submit({ ...ws, routeId: "runner:video-box", modality: "video", prompt: "a lighthouse at dusk", durationSeconds: 4, inputAssetPaths: ["first.png"], consent: consent("runner:video-box") });
    assert.equal(!scope.ok && scope.code, "upload-scope-mismatch");
    const tooLong = await host.submit({ ...ws, routeId: "runner:video-box", modality: "video", prompt: "x", durationSeconds: 9, consent: consent("runner:video-box") });
    assert.equal(!tooLong.ok && tooLong.code, "unsupported-duration");
    assert.deepEqual(await runnerJobs(runner), [], "refusals send nothing");
    const result = await host.submit({
      ...ws, routeId: "runner:video-box", modality: "video", prompt: "a lighthouse at dusk", durationSeconds: 4,
      settings: { seed: 11 }, inputAssetPaths: ["first.png"], consent: consent("runner:video-box", ["prompt", "inputAssets"]),
    });
    assert.ok(result.ok);
    const accepted = result.ok ? result.job : undefined;
    const job = await settled(host, ws, accepted!.jobId);
    assert.equal(job.state, "succeeded", job.message);
    assert.deepEqual(job.history.map((entry) => entry.state).filter((state, index, all) => all.indexOf(state) === index), ["submitting", "queued", "running", "succeeded"]);
    const ref = parseRunnerJobRef(job.providerJobId!);
    assert.equal(ref.identity, runner.identity);
    const remote = join(runner.runnerDir, ".orvlet", "media-jobs", ref.id);
    const request = JSON.parse(await readFile(join(remote, "request.json"), "utf8"));
    assert.equal(request.contract, "orvlet.media-tool/1");
    assert.equal(request.prompt, "a lighthouse at dusk");
    assert.deepEqual(request.inputs, ["inputs/01-first.png"]);
    assert.equal(await readFile(join(remote, "received-0"), "utf8"), "first-frame-bytes", "the upload arrived intact");
    assert.equal(job.artifacts.length, 1);
    const artifact = job.artifacts[0]!;
    assert.equal(artifact.mime, "video/mp4");
    assert.equal(await readFile(join(workspace, artifact.path), "utf8"), "made:video:a lighthouse at dusk:0");
    const provenance = JSON.parse(await readFile(join(workspace, artifact.provenancePath), "utf8"));
    assert.equal(provenance.providerJobId, job.providerJobId);
    assert.equal(provenance.revision, "abc123");
    assert.equal(provenance.tool.generator, "scripted tool");
    assert.deepEqual(provenance.consent.uploadScope, ["prompt", "inputAssets"]);
    // A listed SHA-256 that the bytes do not match is never imported.
    const route = JSON.parse(await readFile(join(runner.root, "media-routes.json"), "utf8")).routes[2];
    await assert.rejects(
      fetchRunnerMediaOutput({ env: runner.env, sshProgram: runner.sshProgram }, route, ref, { name: "result-1.mp4", bytes: artifact.bytes, sha256: "0".repeat(64) }),
      /was not imported/,
    );
  } finally {
    await host.disposeAllAndWait();
  }
});

test("a failing tool, a wrong output type and a removed job folder are failures with the runner's reason", async () => {
  const { runner, make, ws } = await setup();
  const host = make();
  try {
    const failing = await host.submit({ ...ws, routeId: "runner:sound-box", modality: "audio", prompt: "FAIL rain", durationSeconds: 2, consent: consent("runner:sound-box") });
    const failed = await settled(host, ws, failing.ok ? failing.job.jobId : "");
    assert.equal(failed.state, "failed");
    assert.match(failed.message ?? "", /exit 3.*ran out of memory/);
    assert.equal(failed.artifacts.length, 0);
    const bad = await host.submit({ ...ws, routeId: "runner:sound-box", modality: "audio", prompt: "BADNAME rain", durationSeconds: 2, consent: consent("runner:sound-box") });
    const badJob = await settled(host, ws, bad.ok ? bad.job.jobId : "");
    assert.equal(badJob.state, "failed");
    assert.match(badJob.message ?? "", /not a known image, audio, video, Markdown or PLY file/);
    assert.equal((await runnerJobs(runner)).length, 2);
    const removed = await host.submit({ ...ws, routeId: "runner:sound-box", modality: "audio", prompt: "SLOW wind", durationSeconds: 2, settings: { sleepMs: 2_000 }, consent: consent("runner:sound-box") });
    const removedId = removed.ok ? removed.job.jobId : "";
    let pending = (await host.get({ ...ws, jobId: removedId }))!;
    for (let i = 0; i < 100 && !pending.providerJobId; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      pending = (await host.get({ ...ws, jobId: removedId }))!;
    }
    const folder = join(runner.runnerDir, ".orvlet", "media-jobs", parseRunnerJobRef(pending.providerJobId!).id);
    const pid = Number(await readFile(join(folder, "pid"), "utf8"));
    await rm(folder, { recursive: true, force: true });
    const gone = await settled(host, ws, removedId);
    assert.equal(gone.state, "failed");
    assert.match(gone.message ?? "", /no folder for job/);
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already ended
    }
  } finally {
    await host.disposeAllAndWait();
  }
});

test("cancel stops the tool on the runner and is confirmed only when it is gone", async () => {
  const { runner, make, ws } = await setup();
  const host = make();
  try {
    const result = await host.submit({ ...ws, routeId: "runner:sound-box", modality: "audio", prompt: "SLOW wind", durationSeconds: 2, settings: { sleepMs: 60_000 }, consent: consent("runner:sound-box") });
    assert.ok(result.ok);
    const jobId = result.ok ? result.job.jobId : "";
    let job = (await host.get({ ...ws, jobId }))!;
    for (let i = 0; i < 100 && job.state !== "queued" && job.state !== "running"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      job = (await host.get({ ...ws, jobId }))!;
    }
    const remote = join(runner.runnerDir, ".orvlet", "media-jobs", parseRunnerJobRef(job.providerJobId!).id);
    const pid = Number(await readFile(join(remote, "pid"), "utf8"));
    assert.doesNotThrow(() => process.kill(pid, 0), "the tool runs on the runner");
    const canceled = await host.cancel({ ...ws, jobId });
    assert.equal(canceled?.state, "canceled", canceled?.message);
    assert.throws(() => process.kill(pid, 0), "the tool's process is gone");
    assert.ok((await readdir(remote)).includes("cancelled"));
    assert.equal((await settled(host, ws, jobId)).state, "canceled");
  } finally {
    await host.disposeAllAndWait();
  }
});

test("after a Host restart a runner job is followed to its real outcome and never started again; a changed runner is not followed", async () => {
  const { runner, make, ws } = await setup();
  const first = make();
  const result = await first.submit({ ...ws, routeId: "runner:sound-box", modality: "audio", prompt: "SLOW rain", durationSeconds: 2, settings: { sleepMs: 1_500 }, consent: consent("runner:sound-box") });
  assert.ok(result.ok);
  const jobId = result.ok ? result.job.jobId : "";
  for (let i = 0; i < 100 && !(await first.get({ ...ws, jobId }))?.providerJobId; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  await first.disposeAllAndWait();
  assert.equal((await runnerJobs(runner)).length, 1);
  const second = make();
  try {
    const job = await settled(second, ws, jobId);
    assert.equal(job.state, "succeeded", job.message);
    assert.equal((await runnerJobs(runner)).length, 1, "no second start");
  } finally {
    await second.disposeAllAndWait();
  }
  // A job whose runner identity changed is not read from the other machine.
  const third = make();
  const another = await third.submit({ ...ws, routeId: "runner:sound-box", modality: "audio", prompt: "SLOW hum", durationSeconds: 2, settings: { sleepMs: 2_000 }, consent: consent("runner:sound-box") });
  const anotherId = another.ok ? another.job.jobId : "";
  for (let i = 0; i < 100 && !(await third.get({ ...ws, jobId: anotherId }))?.providerJobId; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  await third.disposeAllAndWait();
  await runner.setEnvironment("runner@other-machine");
  const fourth = make();
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const refreshed = await fourth.refresh({ ...ws, jobId: anotherId });
    assert.notEqual(refreshed?.state, "succeeded");
    assert.equal(refreshed?.routeId, "runner:sound-box");
  } finally {
    await fourth.disposeAllAndWait();
  }
});

test("a hybrid job keeps stage 1 from this Mac, uploads it as stage 2's input and keeps the runner's result", async () => {
  const { runner, workspace, make, ws } = await setup();
  const host = make();
  try {
    const wrongScope = await host.submit({ ...ws, routeId: "hybrid:still-then-video", modality: "video", prompt: "a fox runs", durationSeconds: 4, consent: consent("hybrid:still-then-video") });
    assert.equal(!wrongScope.ok && wrongScope.code, "upload-scope-mismatch");
    const result = await host.submit({ ...ws, routeId: "hybrid:still-then-video", modality: "video", prompt: "a fox runs", durationSeconds: 4, consent: consent("hybrid:still-then-video", ["prompt", "generatedAssets"]) });
    assert.ok(result.ok);
    const job = await settled(host, ws, result.ok ? result.job.jobId : "");
    assert.equal(job.state, "succeeded", job.message);
    assert.equal(job.routeKind, "hybrid");
    assert.equal(job.stage, 2);
    assert.deepEqual(job.artifacts.map((artifact) => artifact.mime), ["image/png", "video/mp4"]);
    const still = await readFile(join(workspace, job.artifacts[0]!.path), "utf8");
    assert.equal(still, "made:image:a fox runs:0");
    const remote = join(runner.runnerDir, ".orvlet", "media-jobs", parseRunnerJobRef(job.providerJobId!).id);
    assert.equal(await readFile(join(remote, "received-0"), "utf8"), still, "stage 2 received stage 1's output");
    const stageOne = JSON.parse(await readFile(join(workspace, job.artifacts[0]!.provenancePath), "utf8"));
    assert.equal(stageOne.stage, 1);
    assert.equal(stageOne.stageKind, "local");
    const stageTwo = JSON.parse(await readFile(join(workspace, job.artifacts[1]!.provenancePath), "utf8"));
    assert.equal(stageTwo.stage, 2);
    assert.equal(stageTwo.stageRouteId, "runner:video-box");
    assert.ok(job.history.some((entry) => /Stage 1 of 2 on this Mac/u.test(entry.message ?? "")));
  } finally {
    await host.disposeAllAndWait();
  }
});

test("a local tool route runs on this Mac with its declared limits", async () => {
  const { runner, workspace, make, ws } = await setup({ hybrid: false });
  const host = make();
  try {
    const short = await host.submit({ ...ws, routeId: "local:tool:music-mac", modality: "music", prompt: "calm piano", durationSeconds: 5 });
    assert.equal(!short.ok && short.code, "unsupported-duration");
    const result = await host.submit({ ...ws, routeId: "local:tool:music-mac", modality: "music", prompt: "calm piano", durationSeconds: 12 });
    assert.ok(result.ok);
    const job = await settled(host, ws, result.ok ? result.job.jobId : "");
    assert.equal(job.state, "succeeded", job.message);
    assert.equal(job.routeKind, "local");
    assert.equal(await readFile(join(workspace, job.artifacts[0]!.path), "utf8"), "made:music:calm piano:0");
    assert.deepEqual(await runnerJobs(runner), []);
    const agent = await host.generateForAgent({ requestId: "r1", workspace: { workspacePath: workspace }, prompt: "slow strings", modality: "music", durationSeconds: 15 } as never, new AbortController().signal);
    assert.equal(agent.ok, true, agent.ok ? "" : agent.errorMessage);
  } finally {
    await host.disposeAllAndWait();
  }
});
