// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 1634 (specs/video-long-windows.md, "Desktop"): the desktop Local Host's media-creation job makes
// a clip longer than a windowed command route's window as overlapping windows, records the plan,
// every window and the progress on the job, composes the seams, keeps finished windows when a window
// fails, and Retry makes only the missing windows. The tool is a stub (a Node script that writes
// solid grey windows with FFmpeg, grey 30 + 70 x seed), so the output can be checked frame by frame.
//   pnpm exec tsx --test tests/media-video-windows-host.row1634.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { frameSource, planVideoWindows } from "../packages/shared/src/video-window-plan.ts";
import { createMediaCreationHost } from "../packages/services/src/media-creation/mediaCreationHost.ts";
import { loadCommandRoutes } from "../packages/services/src/movie-projects/movieCommandRoutes.ts";

const FFMPEG = spawnSync("ffmpeg", ["-version"]).status === 0;
const skip = FFMPEG ? false : "ffmpeg is not on PATH";

const STUB = `
const { spawnSync } = require("child_process");
const fs = require("fs");
const a = process.argv.slice(2);
const get = (k) => { const e = a.find((x) => x.startsWith(k + "=")); return e ? e.slice(k.length + 1) : undefined; };
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(a) + "\\n");
const seed = Number(get("--seed"));
const fps = Number(get("--fps"));
const frames = Number(get("--frames"));
if (!Number.isInteger(frames) || frames < 2) { console.error("no --frames"); process.exit(6); }
const condition = get("--condition-video");
if (condition) {
  const probe = spawnSync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", condition], { encoding: "utf8" });
  if (Number(probe.stdout.trim()) < Number(get("--condition-frames"))) { console.error("condition video too short"); process.exit(4); }
}
for (let s = 1; s <= 4; s++) process.stderr.write("ORVLET_PROGRESS " + s + " 4\\n");
const mark = process.env.STUB_STATE + "/failed-" + seed;
if (String(seed) === process.env.STUB_FAIL_SEED && !fs.existsSync(mark)) { fs.writeFileSync(mark, "1"); console.error("stub failure for seed " + seed); process.exit(3); }
const level = Math.min(255, 30 + 70 * seed).toString(16).padStart(2, "0");
const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x" + level + level + level + ":s=" + get("--width") + "x" + get("--height") + ":r=" + fps, "-frames:v", String(frames), "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv444p", get("--out")]);
if (made.status !== 0) { console.error(String(made.stderr)); process.exit(5); }
`;

async function fixture(env: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-media-windows-"));
  const workspace = join(root, "project");
  await mkdir(workspace, { recursive: true });
  const stub = join(root, "stub-tool.cjs");
  const log = join(root, "tool-calls.jsonl");
  const state = join(root, "stub-state");
  await mkdir(state, { recursive: true });
  await writeFile(stub, STUB);
  await writeFile(log, "");
  const routesFile = join(root, "routes.json");
  await writeFile(routesFile, JSON.stringify({
    schema: 1,
    routes: [{
      id: "stub-video", label: "Stub video", kind: "local", executable: process.execPath,
      args: [stub, "--prompt={prompt}", "--seed={seed}", "--duration={duration}", "--width={width}", "--height={height}", "--fps={fps}", "--frames={frames}", "--out={out}",
        { when: "condition-video", args: ["--condition-video={condition}", "--condition-frames={condition_frames}"] }],
      maxClipSeconds: 1, model: "Stub/Video", traits: { videoModel: true, referenceImages: false, audio: false, frameConditioning: true },
      window: { frames: 25, step: 8, maxOverlapFrames: 9 },
      env: { STUB_LOG: log, STUB_STATE: state, ...env },
    }],
  }));
  const jobsRoot = join(root, "media-jobs", "v1");
  const host = createMediaCreationHost({ rootDir: () => jobsRoot, commandRoutes: () => loadCommandRoutes(routesFile) });
  const calls = async () => (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
  return { root, workspace: { workspacePath: workspace }, host, calls, jobsRoot };
}

async function settled(host: ReturnType<typeof createMediaCreationHost>, workspace: { workspacePath: string }, jobId: string) {
  for (let i = 0; i < 600; i += 1) {
    const job = await host.get({ workspace, jobId });
    if (job && ["succeeded", "failed", "canceled", "interrupted"].includes(job.state)) return job;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error("the job did not settle");
}

function frameLevels(file: string): number[] {
  const decoded = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "gray", "-"], { maxBuffer: 1 << 28 });
  assert.equal(decoded.status, 0, String(decoded.stderr));
  const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file], { encoding: "utf8" });
  const [width, height] = probe.stdout.trim().split(",").map(Number) as [number, number];
  const levels: number[] = [];
  for (let offset = 0; offset + width * height <= decoded.stdout.length; offset += width * height) {
    let sum = 0;
    for (let i = offset; i < offset + width * height; i += 1) sum += decoded.stdout[i]!;
    levels.push(sum / (width * height));
  }
  return levels;
}

const arg = (args: string[], name: string) => args.find((item) => item.startsWith(`${name}=`))?.slice(name.length + 1);
const sha = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");

test("a long clip runs as windows in the desktop media job: plan, progress, seams, retry of only the missing windows", { skip, timeout: 240_000 }, async () => {
  const f = await fixture({ STUB_FAIL_SEED: "1" });
  try {
    const routes = await f.host.listRoutes({ workspace: f.workspace });
    const route = routes.find((entry) => entry.routeId === "local:command:stub-video")!;
    assert.ok(route.available, route.reason);
    assert.ok((route.modalities.video?.maxDurationSeconds ?? 0) > 1, "a windowed route is offered for clips longer than one window");
    // 57 frames at 24 fps: 3 windows of 25 with overlap 9; crossfade 9 (the default is the overlap).
    const submitted = await f.host.submit({ workspace: f.workspace, routeId: route.routeId, modality: "video", prompt: "a slow pan", durationSeconds: 57 / 24, settings: { width: 64, height: 64, fps: 24, seed: 0 } });
    assert.equal(submitted.ok, true, submitted.ok ? "" : submitted.message);
    const jobId = submitted.ok ? submitted.job.jobId : "";
    const failed = await settled(f.host, f.workspace, jobId);
    assert.equal(failed.state, "failed", failed.message);
    assert.match(failed.message ?? "", /stub failure for seed 1/u);
    const plan = failed.progress?.windows;
    assert.ok(plan, "the job records its window plan");
    assert.deepEqual({ totalFrames: plan.totalFrames, windowFrames: plan.windowFrames, overlapFrames: plan.overlapFrames, blendFrames: plan.blendFrames, count: plan.items.length },
      { totalFrames: 57, windowFrames: 25, overlapFrames: 9, blendFrames: 9, count: 3 });
    assert.deepEqual(plan.items.map((item) => item.status), ["done", "failed", "pending"]);
    assert.deepEqual(plan.items.map((item) => [item.startFrame, item.conditionFrames, item.seed]), [[0, 0, 0], [16, 9, 1], [32, 9, 2]]);
    const windowDir = join(f.jobsRoot, "windows", jobId);
    const firstWindow = join(windowDir, "w0.mp4");
    const firstSha = await sha(firstWindow);
    const firstMtime = (await stat(firstWindow)).mtimeMs;
    assert.equal(plan.items[0]!.sha256, firstSha);

    const callsBefore = (await f.calls()).length;
    assert.equal(callsBefore, 2, "window 1 was made, window 2 failed, window 3 never started");
    const retried = await f.host.retry({ workspace: f.workspace, jobId });
    assert.equal(retried.ok, true, retried.ok ? "" : retried.message);
    const done = await settled(f.host, f.workspace, jobId);
    assert.equal(done.state, "succeeded", done.message);
    const after = (await f.calls()).slice(callsBefore);
    assert.deepEqual(after.map((args) => arg(args, "--seed")), ["1", "2"], "only the missing windows were made again");
    assert.equal(arg(after[0]!, "--condition-video"), firstWindow, "the retried window continues from the kept first window");
    assert.equal(arg(after[0]!, "--condition-frames"), "9");
    assert.ok(!after.some((args) => arg(args, "--seed") === "0"));
    const items = done.progress!.windows!.items;
    assert.deepEqual(items.map((item) => [item.status, item.kept === true, item.attempts]), [["done", true, 1], ["done", false, 2], ["done", false, 1]]);
    assert.equal(done.progress!.percent, 100);
    assert.equal(done.retries, 1);
    assert.deepEqual(done.history.map((entry) => entry.state), ["queued", "running", "failed", "queued", "running", "succeeded"]);
    assert.equal(existsSync(windowDir), false, "the kept windows are removed once the clip is in the project");

    // The composed clip, frame by frame against the plan (own window, kept previous window, crossfade).
    const artifact = done.artifacts[0]!;
    const levels = frameLevels(join(f.workspace.workspacePath, artifact.path));
    const expectedPlan = planVideoWindows({ totalFrames: 57, windowFrames: 25, overlapFrames: 9, blendFrames: 9, frameStep: 8 });
    const expected = Array.from({ length: 57 }, (_, frame) => {
      const source = frameSource(expectedPlan, frame);
      const level = (window: number) => 30 + 70 * window;
      return source.kind === "window" ? level(source.window) : (1 - source.weight) * level(source.from.window) + source.weight * level(source.to.window);
    });
    assert.equal(levels.length, 57);
    for (const [frame, level] of levels.entries()) assert.ok(Math.abs(level - expected[frame]!) <= 2, `frame ${frame}: ${level} vs ${expected[frame]}`);
    const provenance = JSON.parse(await readFile(join(f.workspace.workspacePath, artifact.provenancePath), "utf8"));
    assert.deepEqual(provenance.tool.windowPlan, { totalFrames: 57, fps: 24, windowFrames: 25, overlapFrames: 9, blendFrames: 9, windows: 3 });
    assert.equal(provenance.tool.windows[0].sha256, firstSha);
    assert.equal(provenance.tool.blendedFrames, 18);
    assert.ok(firstMtime > 0);
  } finally {
    await f.host.disposeAllAndWait();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a hard cut, a one-window clip, a refused plan and a non-retryable job", { skip, timeout: 240_000 }, async () => {
  const f = await fixture();
  try {
    const routeId = "local:command:stub-video";
    const cut = await f.host.submit({ workspace: f.workspace, routeId, modality: "video", prompt: "cut", durationSeconds: 41 / 24, settings: { width: 64, height: 64, fps: 24, seed: 0, blendFrames: 0 } });
    assert.equal(cut.ok, true);
    const cutJob = await settled(f.host, f.workspace, cut.ok ? cut.job.jobId : "");
    assert.equal(cutJob.state, "succeeded", cutJob.message);
    assert.equal(cutJob.progress!.windows!.blendFrames, 0);
    const levels = frameLevels(join(f.workspace.workspacePath, cutJob.artifacts[0]!.path));
    assert.equal(levels.length, 41);
    assert.ok(Math.abs(levels[24]! - 30) <= 2 && Math.abs(levels[25]! - 100) <= 2, "a hard cut at the end of the overlap");

    const one = await f.host.submit({ workspace: f.workspace, routeId, modality: "video", prompt: "short", durationSeconds: 0.5, settings: { width: 64, height: 64, fps: 24, seed: 3 } });
    const oneJob = await settled(f.host, f.workspace, one.ok ? one.job.jobId : "");
    assert.equal(oneJob.state, "succeeded", oneJob.message);
    assert.equal(oneJob.progress!.windows!.items.length, 1);
    assert.equal(frameLevels(join(f.workspace.workspacePath, oneJob.artifacts[0]!.path)).length, 12, "cut to exactly the requested frames");
    const oneCall = (await f.calls()).at(-1)!;
    assert.equal(arg(oneCall, "--frames"), "17", "one window still runs at a frame count the model takes (8k+1)");

    const tooLong = await f.host.submit({ workspace: f.workspace, routeId, modality: "video", prompt: "too long", durationSeconds: 2, settings: { width: 64, height: 64, fps: 24, overlapFrames: 7 } });
    const tooLongJob = await settled(f.host, f.workspace, tooLong.ok ? tooLong.job.jobId : "");
    assert.equal(tooLongJob.state, "failed");
    assert.match(tooLongJob.message ?? "", /cannot be planned as windows/u);
    // GenerateMedia (the agent tool) gets the same windowed job and says how it was made.
    const agent = await f.host.generateForAgent(
      { requestId: "agent-1", sessionId: "s", workspace: f.workspace, prompt: "a long pan", modality: "video", durationSeconds: 57 / 24, settings: { width: 64, height: 64, fps: 24, seed: 0 } },
      new AbortController().signal,
    );
    assert.equal(agent.ok, true, agent.ok ? "" : agent.errorMessage);
    assert.match(agent.ok ? agent.message ?? "" : "", /Made as 3 overlapping windows of 25 frames \(overlap 9, crossfade 9\), 57 frames at 24 fps\./u);
    const notRetryable = await f.host.retry({ workspace: f.workspace, jobId: cutJob.jobId });
    assert.equal(notRetryable.ok, false, "a succeeded job is not retried");
    const elsewhere = await f.host.retry({ workspace: { workspacePath: join(f.root, "other") }, jobId: tooLongJob.jobId });
    assert.equal(elsewhere.ok, false, "another project's job is refused");
    assert.deepEqual((await readdir(join(f.jobsRoot, "windows")).catch(() => [])).filter((name) => name === cutJob.jobId), []);
  } finally {
    await f.host.disposeAllAndWait();
    await rm(f.root, { recursive: true, force: true });
  }
});
