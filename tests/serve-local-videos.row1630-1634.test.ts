// Run with: pnpm exec tsx --test tests/serve-local-videos.row1630-1634.test.ts (needs the built CLI bundle).
// specs/local-video-endpoint.md (row 1630) and specs/video-long-windows.md (row 1634): a real
// `orvlet serve` from the built bundle in an isolated HOME, with a stub local video tool (a Node script
// that writes solid grey windows with FFmpeg, grey level = 30 + 70 x seed). The hermetic tests check the
// OpenAI-shaped routes, the window plan, the seam crossfade frame by frame, retry, cancel and restart.
// The real-model test runs only with ORVLET_LTX_PYTHON and ORVLET_LTX_MODEL (LTX-Video 0.9.1); it is in
// tests/serve-local-videos-ltx.row1630-1634.test.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { planVideoWindows, frameSource } from "../packages/shared/src/video-window-plan.ts";
import { api, cliBundleAvailable, createTestHome, ownerToken, runCli, startServe, waitFor, type RunningServe } from "./support/headlessServer.ts";

const FFMPEG = spawnSync("ffmpeg", ["-version"]).status === 0;
const skip = !cliBundleAvailable ? "build the CLI bundle first" : !FFMPEG ? "ffmpeg is not on PATH" : false;

// The stub tool: logs its arguments, prints progress and stats, optionally sleeps per step or fails
// once for one seed, then writes --frames frames (or ceil(duration*fps)) of grey 30+70*seed.
const STUB = `
const { spawnSync } = require("child_process");
const fs = require("fs");
const a = process.argv.slice(2);
const get = (k) => { const e = a.find((x) => x.startsWith(k + "=")); if (e) return e.slice(k.length + 1); const i = a.indexOf(k); return i < 0 ? undefined : a[i + 1]; };
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(a) + "\\n");
const seed = Number(get("--seed"));
const fps = Number(get("--fps"));
const frames = get("--frames") ? Number(get("--frames")) : Math.ceil(Number(get("--duration")) * fps);
const condition = get("--condition-video");
if (condition) {
  const probe = spawnSync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", condition], { encoding: "utf8" });
  if (Number(probe.stdout.trim()) < Number(get("--condition-frames"))) { console.error("condition video too short"); process.exit(4); }
}
const steps = 4;
const sleep = Number(process.env.STUB_SLEEP_MS || 0);
for (let s = 1; s <= steps; s++) {
  if (sleep) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleep);
  process.stderr.write("ORVLET_PROGRESS " + s + " " + steps + "\\n");
}
const mark = process.env.STUB_STATE + "/failed-" + seed;
if (String(seed) === process.env.STUB_FAIL_SEED && !fs.existsSync(mark)) { fs.writeFileSync(mark, "1"); console.error("stub failure for seed " + seed); process.exit(3); }
const level = Math.min(255, 30 + 70 * seed).toString(16).padStart(2, "0");
const out = get("--out");
const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x" + level + level + level + ":s=" + get("--width") + "x" + get("--height") + ":r=" + fps, "-frames:v", String(frames), "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv444p", out]);
if (made.status !== 0) { console.error(String(made.stderr)); process.exit(5); }
process.stderr.write("ORVLET_STATS " + JSON.stringify({ peakRssBytes: 1000000 + seed, peakMetalDriverBytes: 0 }) + "\\n");
`;

interface Fixture {
  home: Awaited<ReturnType<typeof createTestHome>>;
  stub: string;
  log: string;
  state: string;
  routesFile: string;
  writeRoutes(env?: Record<string, string>, extra?: object[]): Promise<void>;
  calls(): Promise<string[][]>;
}

async function fixture(): Promise<Fixture> {
  const home = await createTestHome(1, "orvlet-videos-");
  const stub = join(home.home, "stub-tool.cjs");
  const log = join(home.home, "tool-calls.jsonl");
  const state = join(home.home, "stub-state");
  await mkdir(state, { recursive: true });
  await writeFile(stub, STUB);
  const routesFile = join(home.home, ".orvlet", "movie-routes", "v1", "routes.json");
  await mkdir(join(routesFile, ".."), { recursive: true });
  const writeRoutes = async (env: Record<string, string> = {}, extra: object[] = []) => {
    const windowed = {
      id: "stub-video", label: "Stub video", kind: "local", executable: process.execPath,
      args: [stub, "--prompt={prompt}", "--seed={seed}", "--duration={duration}", "--width={width}", "--height={height}", "--fps={fps}", "--frames={frames}", "--out={out}",
        { when: "condition-video", args: ["--condition-video={condition}", "--condition-frames={condition_frames}"] }],
      maxClipSeconds: 1, model: "Stub/Video", traits: { videoModel: true, referenceImages: false, audio: false, frameConditioning: true },
      window: { frames: 25, step: 8, maxOverlapFrames: 9 },
      env: { STUB_LOG: log, STUB_STATE: state, ...env },
    };
    await writeFile(routesFile, JSON.stringify({ schema: 1, routes: [windowed, ...extra] }));
  };
  const calls = async () =>
    existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]) : [];
  return { home, stub, log, state, routesFile, writeRoutes, calls };
}

const arg = (args: string[], name: string) => args.find((item) => item.startsWith(`${name}=`))?.slice(name.length + 1);

async function finished(serve: RunningServe, token: string, id: string, timeoutMs = 120_000) {
  return waitFor(async () => {
    const response = await api(serve, token, "GET", `/v1/videos/${id}`);
    return response.body.status === "completed" || response.body.status === "failed" ? response.body : undefined;
  }, timeoutMs, `video ${id}`);
}

/** Downloads the content route as bytes. */
function download(serve: RunningServe, token: string, id: string): Promise<{ status: number; type: string | undefined; bytes: Buffer }> {
  return new Promise((resolve, reject) => {
    const target = new URL(`${serve.url}/v1/videos/${id}/content`);
    const req = httpRequest({ host: target.hostname, port: target.port, path: target.pathname, headers: { authorization: `Bearer ${token}` } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, type: response.headers["content-type"], bytes: Buffer.concat(chunks) }));
    });
    req.once("error", reject);
    req.end();
  });
}

/** Mean grey level of every frame of a video. */
function frameLevels(file: string): number[] {
  const decoded = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "gray", "-"], { maxBuffer: 1 << 28 });
  assert.equal(decoded.status, 0, String(decoded.stderr));
  const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file], { encoding: "utf8" });
  const [width, height] = probe.stdout.trim().split(",").map(Number) as [number, number];
  const size = width * height;
  const levels: number[] = [];
  for (let offset = 0; offset + size <= decoded.stdout.length; offset += size) {
    let sum = 0;
    for (let i = offset; i < offset + size; i += 1) sum += decoded.stdout[i]!;
    levels.push(sum / size);
  }
  return levels;
}

/** The grey level each output frame must have under the plan (window i is 30 + 70 x i). */
function expectedLevels(totalFrames: number, blendFrames: number): number[] {
  const plan = planVideoWindows({ totalFrames, windowFrames: 25, overlapFrames: 9, blendFrames, frameStep: 8 });
  const level = (window: number) => 30 + 70 * window;
  return Array.from({ length: totalFrames }, (_, frame) => {
    const source = frameSource(plan, frame);
    return source.kind === "window" ? level(source.window) : (1 - source.weight) * level(source.from.window) + source.weight * level(source.to.window);
  });
}

test("the window plan: counts, overlaps, crossfade weights and refusals", () => {
  const plan = planVideoWindows({ totalFrames: 57, windowFrames: 25, overlapFrames: 9, blendFrames: 9, frameStep: 8 });
  assert.deepEqual(plan.windows.map((w) => [w.startFrame, w.frames, w.conditionFrames, w.usedFrames]), [[0, 25, 0, 25], [16, 25, 9, 25], [32, 25, 9, 25]]);
  assert.deepEqual(plan.seams.map((s) => [s.overlapStart, s.blendStart, s.blendFrames]), [[16, 16, 9], [32, 32, 9]]);
  assert.deepEqual(frameSource(plan, 15), { kind: "window", window: 0, frame: 15 });
  assert.deepEqual(frameSource(plan, 16), { kind: "blend", from: { window: 0, frame: 16 }, to: { window: 1, frame: 0 }, weight: 0.1 });
  assert.deepEqual(frameSource(plan, 24), { kind: "blend", from: { window: 0, frame: 24 }, to: { window: 1, frame: 8 }, weight: 0.9 });
  assert.deepEqual(frameSource(plan, 25), { kind: "window", window: 1, frame: 9 });
  const cut = planVideoWindows({ totalFrames: 57, windowFrames: 25, overlapFrames: 9, blendFrames: 0, frameStep: 8 });
  assert.deepEqual(frameSource(cut, 24), { kind: "window", window: 0, frame: 24 });
  assert.deepEqual(frameSource(cut, 25), { kind: "window", window: 1, frame: 9 });
  // A longer clip cuts the last window; a short one is a single window at an allowed count.
  assert.equal(planVideoWindows({ totalFrames: 60, windowFrames: 25, overlapFrames: 9, blendFrames: 4, frameStep: 8 }).windows.length, 4);
  assert.deepEqual(planVideoWindows({ totalFrames: 12, windowFrames: 25, overlapFrames: 9, blendFrames: 4, frameStep: 8 }).windows.map((w) => w.frames), [17]);
  for (const bad of [
    { totalFrames: 57, windowFrames: 25, overlapFrames: 13, blendFrames: 4, frameStep: 8 },
    { totalFrames: 57, windowFrames: 25, overlapFrames: 9, blendFrames: 10, frameStep: 8 },
    { totalFrames: 57, windowFrames: 24, overlapFrames: 9, blendFrames: 4, frameStep: 8 },
    { totalFrames: 57, windowFrames: 17, overlapFrames: 9, blendFrames: 4, frameStep: 8 },
  ]) assert.throws(() => planVideoWindows(bad), /overlap|crossfade|8k\+1/);
  assert.throws(() => planVideoWindows({ totalFrames: 24 * 600, windowFrames: 25, overlapFrames: 9, blendFrames: 4, frameStep: 8 }), /windows/);
});

test("OpenAI-shaped /v1/videos: errors without a model, auth, a three-window clip with crossfaded and hard-cut seams", { skip, timeout: 300_000 }, async (t) => {
  const f = await fixture();
  t.after(() => f.home.cleanup());
  const serve = await startServe(["--workspace", f.home.workspace, "--no-socket"], f.home.env, f.home.workspace);
  t.after(() => serve.stop());
  const token = await ownerToken(f.home.home);

  // No local video model: a clear error and no tool run.
  const none = await api(serve, token, "POST", "/v1/videos", { prompt: "a lighthouse at dusk" });
  assert.equal(none.status, 400);
  assert.equal(none.body.error.code, "no_local_video_model");
  assert.match(none.body.error.message, /movie-routes\/v1\/routes\.json/);
  assert.equal((await api(serve, "not-a-token", "POST", "/v1/videos", { prompt: "x" })).status, 401);
  const viewer = await runCli(["serve", "devices", "add", "--name", "viewer", "--role", "view"], { env: f.home.env, cwd: f.home.workspace });
  const viewerToken = viewer.stdout.trim().split("\n").at(-1)!;
  await f.writeRoutes({}, [{ id: "short-clip", label: "Short clip", kind: "local", executable: process.execPath, args: [f.stub, "--seed={seed}", "--duration={duration}", "--width={width}", "--height={height}", "--fps={fps}", "--out={out}"], maxClipSeconds: 1, traits: { videoModel: true }, env: { STUB_LOG: f.log, STUB_STATE: f.state } }]);
  assert.equal((await api(serve, viewerToken, "POST", "/v1/videos", { prompt: "x", model: "stub-video" })).status, 403, "the view role cannot create");
  const several = await api(serve, token, "POST", "/v1/videos", { prompt: "x" });
  assert.equal(several.body.error.code, "model_not_found");
  assert.match(several.body.error.message, /stub-video, short-clip/);
  assert.equal((await api(serve, token, "POST", "/v1/videos", { prompt: "x", model: "nope" })).body.error.code, "model_not_found");
  const tooLong = await api(serve, token, "POST", "/v1/videos", { prompt: "x", model: "short-clip", seconds: 3 });
  assert.equal(tooLong.body.error.code, "too_long");
  assert.equal((await api(serve, token, "POST", "/v1/videos", { prompt: "x", model: "stub-video", overlap_frames: 13 })).body.error.code, "invalid_window");
  assert.equal((await api(serve, token, "POST", "/v1/videos", { prompt: "x", model: "stub-video", style: "noir" })).status, 400, "unknown fields are refused");
  assert.deepEqual(await f.calls(), [], "no refusal ran the tool");

  // 57 frames at 24 fps = three windows of 25 with 9-frame overlaps.
  const created = await api(serve, token, "POST", "/v1/videos", { prompt: "a lighthouse at dusk", model: "stub-video", seconds: 57 / 24, size: "64x64", seed: 0 });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.match(created.body.id, /^video_[0-9a-f]{32}$/);
  assert.equal(created.body.object, "video");
  assert.equal(created.body.status, "queued");
  assert.deepEqual(created.body.orvlet.plan, { windowFrames: 25, overlapFrames: 9, blendFrames: 9, windows: 3 });
  assert.equal(created.body.orvlet.owner, undefined, "the owner's device id is not exposed");
  const tooEarly = await download(serve, token, created.body.id);
  assert.ok(tooEarly.status === 409 || tooEarly.status === 200);
  const done = await finished(serve, token, created.body.id);
  assert.equal(done.status, "completed", JSON.stringify(done.error));
  assert.equal(done.progress, 100);
  assert.equal(done.seconds, String(Number((57 / 24).toFixed(3))));
  assert.deepEqual(done.orvlet.windows.map((w: { status: string; seed: number; attempts: number; peakRssBytes: number }) => [w.status, w.seed, w.attempts, w.peakRssBytes]), [["done", 0, 1, 1000000], ["done", 1, 1, 1000001], ["done", 2, 1, 1000002]]);
  assert.equal(done.orvlet.output.frames, 57);
  assert.equal(done.orvlet.output.blendedFrames, 18);
  // The condition argument names the previous window and is absent for the first.
  const calls = await f.calls();
  assert.equal(calls.length, 3);
  assert.equal(arg(calls[0]!, "--condition-video"), undefined);
  assert.match(arg(calls[1]!, "--condition-video") ?? "", /windows\/w0\.mp4$/);
  assert.match(arg(calls[2]!, "--condition-video") ?? "", /windows\/w1\.mp4$/);
  assert.equal(arg(calls[1]!, "--condition-frames"), "9");
  assert.deepEqual(calls.map((c) => arg(c, "--frames")), ["25", "25", "25"]);
  // Content: MP4 bytes matching the recorded SHA-256, every frame where the plan puts it.
  const content = await download(serve, token, created.body.id);
  assert.equal(content.status, 200);
  assert.equal(content.type, "video/mp4");
  assert.equal(createHash("sha256").update(content.bytes).digest("hex"), done.orvlet.output.sha256);
  const outFile = join(f.home.home, "crossfade.mp4");
  await writeFile(outFile, content.bytes);
  const levels = frameLevels(outFile);
  const expected = expectedLevels(57, 9);
  assert.equal(levels.length, 57);
  for (const [frame, level] of levels.entries()) assert.ok(Math.abs(level - expected[frame]!) <= 1.5, `frame ${frame}: ${level.toFixed(1)} vs ${expected[frame]!.toFixed(1)}`);
  t.diagnostic(`crossfade levels: ${levels.map((l) => l.toFixed(0)).join(" ")}`);

  // The same clip as a multipart form (what OpenAI SDKs send) with blend 0: hard cuts.
  const boundary = "----orvlet-test-boundary";
  const fields: Record<string, string> = { prompt: "a lighthouse at dusk", model: "stub-video", seconds: String(57 / 24), size: "64x64", seed: "0", blend_frames: "0" };
  const form = Object.entries(fields).map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join("") + `--${boundary}--\r\n`;
  const multipart = await new Promise<{ status: number; body: any }>((resolve, reject) => {
    const target = new URL(`${serve.url}/v1/videos`);
    const req = httpRequest({ host: target.hostname, port: target.port, path: target.pathname, method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": `multipart/form-data; boundary=${boundary}` } }, (response) => {
      let text = "";
      response.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) }));
    });
    req.once("error", reject);
    req.end(form);
  });
  assert.equal(multipart.status, 200, JSON.stringify(multipart.body));
  assert.equal(multipart.body.orvlet.plan.blendFrames, 0);
  const cut = await finished(serve, token, multipart.body.id);
  assert.equal(cut.status, "completed");
  assert.equal(cut.orvlet.output.blendedFrames, 0);
  const cutFile = join(f.home.home, "cut.mp4");
  await writeFile(cutFile, (await download(serve, token, multipart.body.id)).bytes);
  const cutLevels = frameLevels(cutFile);
  const cutExpected = expectedLevels(57, 0);
  for (const [frame, level] of cutLevels.entries()) assert.ok(Math.abs(level - cutExpected[frame]!) <= 1.5, `frame ${frame}: ${level.toFixed(1)} vs ${cutExpected[frame]}`);
  assert.ok(cutLevels[24]! < 40 && cutLevels[25]! > 90, "a hard cut at the end of the first overlap");

  const listed = await api(serve, token, "GET", "/v1/videos");
  assert.equal(listed.body.object, "list");
  assert.equal(listed.body.data.length, 2);
  assert.equal((await api(serve, viewerToken, "GET", `/v1/videos/${created.body.id}`)).status, 200, "the view role reads");
  const deleted = await api(serve, token, "DELETE", `/v1/videos/${created.body.id}`);
  assert.deepEqual(deleted.body, { id: created.body.id, object: "video.deleted", deleted: true });
  assert.equal(existsSync(join(f.home.home, ".orvlet", "cli", "serve", "videos", created.body.id)), false);
  assert.equal((await api(serve, token, "GET", `/v1/videos/${created.body.id}`)).status, 404);
});

test("a failed middle window fails the job; retry makes only the missing windows; cancel and restart", { skip, timeout: 300_000 }, async (t) => {
  const f = await fixture();
  t.after(() => f.home.cleanup());
  await f.writeRoutes({ STUB_FAIL_SEED: "1" });
  let serve = await startServe(["--workspace", f.home.workspace, "--no-socket"], f.home.env, f.home.workspace);
  t.after(() => serve.stop());
  const token = await ownerToken(f.home.home);
  const videos = join(f.home.home, ".orvlet", "cli", "serve", "videos");

  const created = await api(serve, token, "POST", "/v1/videos", { prompt: "rain on a window", seconds: 57 / 24, size: "64x64" });
  const failed = await finished(serve, token, created.body.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.code, "tool-failed");
  assert.match(failed.error.message, /stub failure for seed 1/);
  assert.deepEqual(failed.orvlet.windows.map((w: { status: string }) => w.status), ["done", "failed", "pending"]);
  const first = join(videos, created.body.id, "windows", "w0.mp4");
  const before = { sha: failed.orvlet.windows[0].sha256, mtime: (await stat(first)).mtimeMs };
  assert.equal((await api(serve, token, "POST", `/v1/videos/${created.body.id}/retry`)).body.status, "queued");
  const retried = await finished(serve, token, created.body.id);
  assert.equal(retried.status, "completed", JSON.stringify(retried.error));
  assert.equal(retried.orvlet.attempt, 2);
  assert.deepEqual(retried.orvlet.windows.map((w: { attempts: number }) => w.attempts), [1, 2, 1]);
  assert.equal(retried.orvlet.windows[0].sha256, before.sha);
  assert.equal((await stat(first)).mtimeMs, before.mtime, "the first window was kept, not made again");
  assert.deepEqual((await f.calls()).map((c) => arg(c, "--seed")), ["0", "1", "1", "2"]);
  assert.equal((await api(serve, token, "POST", `/v1/videos/${created.body.id}/retry`)).status, 409, "a completed video is not retried");

  // Cancel a running job: the queued second job then runs to completion. Cancel a queued job.
  await f.writeRoutes({ STUB_SLEEP_MS: "400" });
  const slow = await api(serve, token, "POST", "/v1/videos", { prompt: "slow", seconds: 57 / 24, size: "64x64" });
  const second = await api(serve, token, "POST", "/v1/videos", { prompt: "second", seconds: 0.5, size: "64x64" });
  const third = await api(serve, token, "POST", "/v1/videos", { prompt: "third", seconds: 0.5, size: "64x64" });
  const running = await waitFor(async () => {
    const body = (await api(serve, token, "GET", `/v1/videos/${slow.body.id}`)).body;
    return body.status === "in_progress" && body.progress > 0 ? body : undefined;
  });
  assert.ok(typeof running.orvlet.estimatedSecondsRemaining === "number", "a time estimate while running");
  const queuedCancel = await api(serve, token, "POST", `/v1/videos/${third.body.id}/cancel`);
  assert.equal(queuedCancel.body.status, "failed");
  assert.equal(queuedCancel.body.error.code, "cancelled");
  const cancelled = await api(serve, token, "POST", `/v1/videos/${slow.body.id}/cancel`);
  assert.equal(cancelled.body.status, "failed");
  assert.equal(cancelled.body.error.code, "cancelled");
  assert.equal(existsSync(join(videos, slow.body.id, "windows", "w0.partial.mp4")), false, "no partial window is kept");
  const secondDone = await finished(serve, token, second.body.id);
  assert.equal(secondDone.status, "completed");
  assert.equal((await download(serve, token, slow.body.id)).status, 409);

  // A server stop while a job runs: it is interrupted, its finished windows kept; retry finishes it.
  const long = await api(serve, token, "POST", "/v1/videos", { prompt: "long", seconds: 57 / 24, size: "64x64" });
  await waitFor(async () => {
    const body = (await api(serve, token, "GET", `/v1/videos/${long.body.id}`)).body;
    return body.orvlet.windows[0].status === "done" ? body : undefined;
  });
  await serve.stop();
  serve = await startServe(["--workspace", f.home.workspace, "--no-socket"], f.home.env, f.home.workspace);
  const interrupted = (await api(serve, token, "GET", `/v1/videos/${long.body.id}`)).body;
  assert.equal(interrupted.status, "failed");
  assert.equal(interrupted.error.code, "interrupted");
  assert.equal(interrupted.orvlet.windows[0].status, "done");
  await f.writeRoutes({});
  await api(serve, token, "POST", `/v1/videos/${long.body.id}/retry`);
  const resumed = await finished(serve, token, long.body.id);
  assert.equal(resumed.status, "completed");
  assert.equal(resumed.orvlet.windows[0].attempts, 1, "the window made before the stop was kept");
});
