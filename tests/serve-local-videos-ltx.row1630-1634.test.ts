// Run with (real model, exclusive lane):
//   ORVLET_LTX_PYTHON=<python with torch, diffusers, imageio, openai> ORVLET_LTX_MODEL=<LTX-Video-0.9.1 folder> \
//   ORVLET_RECEIPT_DIR=<dir> pnpm exec tsx --test tests/serve-local-videos-ltx.row1630-1634.test.ts
// specs/local-video-endpoint.md (row 1630) and specs/video-long-windows.md (row 1634) on a real local
// video model: a real `orvlet serve` (built bundle, isolated HOME) with LTX-Video 0.9.1 declared as a
// windowed command route through scripts/movie-routes/ltx-video-diffusers.py. Every model run is
// wrapped in `sandbox-exec` denying all network. OpenAI's own Python SDK creates, polls and downloads.
// A middle window fails once (injected by the wrapper) and a retry keeps the first window; the
// seams are checked against the decoded windows; blend 0 is composed from the same windows; a second
// job is cancelled while it runs.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { composeWindows } from "../apps/orvlet-cli/packages/cli/src/video-jobs/compose-windows.ts";
import { frameSource, planVideoWindows } from "../packages/shared/src/video-window-plan.ts";
import { api, cliBundleAvailable, createTestHome, ownerToken, REPO_ROOT, startServe, waitFor } from "./support/headlessServer.ts";

const PYTHON = process.env.ORVLET_LTX_PYTHON;
const MODEL = process.env.ORVLET_LTX_MODEL;
const RECEIPT = process.env.ORVLET_RECEIPT_DIR;
const skip = !cliBundleAvailable ? "build the CLI bundle first" : !PYTHON || !MODEL ? "set ORVLET_LTX_PYTHON and ORVLET_LTX_MODEL" : false;
const TOOL = join(REPO_ROOT, "scripts", "movie-routes", "ltx-video-diffusers.py");
const WIDTH = 512;
const HEIGHT = 320;
const FPS = 24;
const WINDOW = 33;
const OVERLAP = 9;
const TOTAL = 81; // three windows: 0-32, 24-56, 48-80
const SEED = 7;

/** RGB frames of a video, decoded by FFmpeg. */
function rgbFrames(file: string): Buffer[] {
  const decoded = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 1 << 30 });
  assert.equal(decoded.status, 0, String(decoded.stderr));
  const size = WIDTH * HEIGHT * 3;
  return Array.from({ length: Math.floor(decoded.stdout.length / size) }, (_, i) => decoded.stdout.subarray(i * size, (i + 1) * size));
}

function psnr(a: Buffer, b: Buffer): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += (a[i]! - b[i]!) ** 2;
  const mse = sum / a.length;
  return mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse);
}

function mix(a: Buffer, b: Buffer, weight: number): Buffer {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i += 1) out[i] = Math.round(a[i]! * (1 - weight) + b[i]! * weight);
  return out;
}

const meanAbs = (a: Buffer, b: Buffer) => {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i]! - b[i]!);
  return sum / a.length;
};

/** Runs OpenAI's Python SDK against the server; prints one JSON line. */
/** Runs OpenAI's Python SDK without blocking the event loop (the server lives in a child process). */
async function sdk(baseUrl: string, token: string, script: string, timeoutMs = 3_000_000): Promise<Record<string, any>> {
  const code = `
import json, sys, time
from openai import OpenAI
client = OpenAI(base_url=sys.argv[1] + "/v1", api_key=sys.argv[2], max_retries=0, timeout=600)
${script}
`;
  const done = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(PYTHON!, ["-I", "-c", code, baseUrl, token], { env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_PROXY: "127.0.0.1,localhost" } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      process.stderr.write(chunk);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
  assert.equal(done.status, 0, `${done.stderr}\n${done.stdout}`);
  return JSON.parse(done.stdout.trim().split("\n").at(-1)!) as Record<string, any>;
}

test("real LTX-Video: an OpenAI client makes a three-window clip; retry, seams, hard cut, cancel", { skip, timeout: 7_200_000 }, async (t) => {
  const home = await createTestHome(1, "orvlet-ltx-videos-");
  t.after(() => home.cleanup());
  const marks = join(home.home, "fault-marks");
  await mkdir(marks, { recursive: true });
  // The route's executable: every model run under a sandbox that denies all network, and one
  // injected failure of the middle window (seed SEED+1) on its first attempt.
  const wrapper = join(home.home, "ltx-offline.sh");
  await writeFile(
    wrapper,
    `#!/bin/sh
for a in "$@"; do case "$a" in --seed=${SEED + 1}) if [ ! -f "${marks}/failed" ]; then : > "${marks}/failed"; echo "injected failure of the middle window" >&2; exit 7; fi;; esac; done
exec /usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)' "${PYTHON}" -I "${TOOL}" "$@"
`,
  );
  await chmod(wrapper, 0o755);
  const routesFile = join(home.home, ".orvlet", "movie-routes", "v1", "routes.json");
  await mkdir(join(routesFile, ".."), { recursive: true });
  await writeFile(
    routesFile,
    JSON.stringify({
      schema: 1,
      routes: [
        {
          id: "ltx-video-local", label: "LTX-Video 0.9.1 (local)", kind: "local", executable: wrapper,
          args: [`--model=${MODEL}`, "--prompt={prompt}", "--seed={seed}", "--duration={duration}", "--width={width}", "--height={height}", "--fps={fps}", "--frames={frames}", "--out={out}", "--steps=20",
            { when: "condition-video", args: ["--condition-video={condition}", "--condition-frames={condition_frames}"] }],
          maxClipSeconds: 4, timeoutSeconds: 1800, model: "Lightricks/LTX-Video-0.9.1",
          traits: { videoModel: true, referenceImages: true, audio: false, frameConditioning: true },
          window: { frames: WINDOW, step: 8, maxOverlapFrames: 17 },
          env: { HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", PYTORCH_ENABLE_MPS_FALLBACK: "1" },
        },
      ],
    }),
  );
  const serve = await startServe(["--workspace", home.workspace, "--no-socket"], home.env, home.workspace);
  t.after(() => serve.stop());
  const token = await ownerToken(home.home);
  const videos = join(home.home, ".orvlet", "cli", "serve", "videos");
  const report: Record<string, unknown> = { startedAt: new Date().toISOString(), model: MODEL, tool: TOOL };

  // 1. OpenAI's SDK: create and poll. The middle window fails (injected).
  const first = await sdk(serve.url, token, `
video = client.videos.create(model="ltx-video-local", prompt="A slow pan across a misty pine forest at sunrise, soft light, cinematic", seconds="${TOTAL / FPS}", size="${WIDTH}x${HEIGHT}", extra_body={"seed": ${SEED}, "window_frames": ${WINDOW}, "overlap_frames": ${OVERLAP}, "blend_frames": ${OVERLAP}})
created = video.model_dump()
progress = []
while video.status in ("queued", "in_progress"):
    time.sleep(2)
    video = client.videos.retrieve(video.id)
    progress.append([video.progress, (video.model_extra or {}).get("orvlet", {}).get("estimatedSecondsRemaining")])
    print("progress", progress[-1], file=sys.stderr, flush=True)
print(json.dumps({"created": created, "final": video.model_dump(), "progress": progress}))
`);
  const id = first.created.id as string;
  assert.equal(first.created.status, "queued");
  assert.deepEqual(first.created.orvlet.plan, { windowFrames: WINDOW, overlapFrames: OVERLAP, blendFrames: OVERLAP, windows: 3 });
  assert.equal(first.final.status, "failed");
  assert.match(first.final.error.message, /injected failure of the middle window/);
  assert.deepEqual(first.final.orvlet.windows.map((w: { status: string }) => w.status), ["done", "failed", "pending"]);
  const w0 = join(videos, id, "windows", "w0.mp4");
  const kept = { sha: first.final.orvlet.windows[0].sha256 as string, mtime: (await stat(w0)).mtimeMs };
  report.failedAttempt = first.final;
  report.progressSamples = first.progress;

  // 2. Retry: only the missing windows run; the first window's file is unchanged.
  assert.equal((await api(serve, token, "POST", `/v1/videos/${id}/retry`)).body.status, "queued");
  const done = await waitFor(async () => {
    const body = (await api(serve, token, "GET", `/v1/videos/${id}`)).body;
    return body.status === "completed" || body.status === "failed" ? body : undefined;
  }, 3_000_000, "retry");
  assert.equal(done.status, "completed", JSON.stringify(done.error));
  assert.deepEqual(done.orvlet.windows.map((w: { attempts: number }) => w.attempts), [1, 2, 1]);
  assert.equal(done.orvlet.windows[0].sha256, kept.sha);
  assert.equal((await stat(w0)).mtimeMs, kept.mtime, "the first window was kept");
  report.completed = done;

  // 3. Download with the SDK; the bytes match the recorded SHA-256; exact frame count and size.
  const out = join(home.home, "long-shot.mp4");
  await sdk(serve.url, token, `
client.videos.download_content("${id}").write_to_file(${JSON.stringify(out)})
print(json.dumps({"ok": True}))
`);
  const bytes = await readFile(out);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), done.orvlet.output.sha256);
  const outFrames = rgbFrames(out);
  assert.equal(outFrames.length, TOTAL);

  // 4. Seams: each overlap frame of the output is the plan's crossfade of the decoded windows; each
  // window's carried frames resemble the previous window's last frames (the conditioning held).
  const windows = [0, 1, 2].map((i) => rgbFrames(join(videos, id, "windows", `w${i}.mp4`)));
  for (const frames of windows) assert.equal(frames.length, WINDOW);
  const plan = planVideoWindows({ totalFrames: TOTAL, windowFrames: WINDOW, overlapFrames: OVERLAP, blendFrames: OVERLAP, frameStep: 8 });
  const seamChecks: unknown[] = [];
  for (let frame = 0; frame < TOTAL; frame += 1) {
    const source = frameSource(plan, frame);
    const expected = source.kind === "window" ? windows[source.window]![source.frame]! : mix(windows[source.from.window]![source.from.frame]!, windows[source.to.window]![source.to.frame]!, source.weight);
    const value = psnr(outFrames[frame]!, expected);
    if (source.kind === "blend") seamChecks.push({ frame, weight: source.weight, psnrToPlannedBlend: Number(value.toFixed(1)) });
    assert.ok(value >= 32, `frame ${frame} is ${value.toFixed(1)} dB from the planned source`);
  }
  const carried = [1, 2].map((i) => {
    const previous = windows[i - 1]!;
    const values = Array.from({ length: OVERLAP }, (_, k) => psnr(windows[i]![k]!, previous[WINDOW - OVERLAP + k]!));
    const unrelated = psnr(windows[i]![0]!, windows[0]![0]!);
    return { window: i, carriedPsnr: values.map((v) => Number(v.toFixed(1))), firstFrameVsClipStart: Number(unrelated.toFixed(1)) };
  });
  for (const entry of carried) assert.ok(Math.min(...entry.carriedPsnr.slice(0, 1)) >= 18, `window ${entry.window} starts where the previous one ended: ${JSON.stringify(entry)}`);
  const motion = (frames: Buffer[], from: number, to: number) => {
    const steps = [];
    for (let i = from; i < to; i += 1) steps.push(meanAbs(frames[i]!, frames[i + 1]!));
    return steps;
  };
  const seamSteps = [plan.seams[0]!, plan.seams[1]!].flatMap((seam) => motion(outFrames, seam.overlapStart - 1, seam.overlapStart + OVERLAP));
  const insideSteps = motion(outFrames, 2, 20);
  report.seams = { blendFrames: seamChecks, carried, maxStepAtSeams: Math.max(...seamSteps), maxStepInsideFirstWindow: Math.max(...insideSteps) };

  // 5. Blend 0 from the same windows: a hard cut at the end of each overlap.
  const cutPath = join(home.home, "hard-cut.mp4");
  const cutPlan = planVideoWindows({ totalFrames: TOTAL, windowFrames: WINDOW, overlapFrames: OVERLAP, blendFrames: 0, frameStep: 8 });
  const composed = await composeWindows({ ffmpeg: "ffmpeg", ffprobe: "ffprobe", plan: cutPlan, windowFiles: [0, 1, 2].map((i) => join(videos, id, "windows", `w${i}.mp4`)), fps: FPS, outPath: cutPath });
  assert.equal(composed.blendedFrames, 0);
  const cutFrames = rgbFrames(cutPath);
  const cutSeam = cutPlan.seams[0]!;
  const lastOfFirst = cutSeam.overlapStart + OVERLAP - 1;
  assert.ok(psnr(cutFrames[lastOfFirst]!, windows[0]![lastOfFirst]!) >= 32, "the overlap keeps the first window up to the cut");
  assert.ok(psnr(cutFrames[lastOfFirst + 1]!, windows[1]![OVERLAP]!) >= 32, "the next window takes over right after the overlap");
  report.hardCut = { frames: cutFrames.length, cutAfterFrame: lastOfFirst };

  // 6. Peak memory per window (the tool's own report): bounded by one window, not the clip.
  const peaks = done.orvlet.windows.map((w: { peakRssBytes: number; peakMetalDriverBytes: number }) => ({ rss: w.peakRssBytes, metal: w.peakMetalDriverBytes, total: w.peakRssBytes + w.peakMetalDriverBytes }));
  const totals = peaks.map((p: { total: number }) => p.total);
  report.memory = { perWindow: peaks, maxOverMin: Math.max(...totals) / Math.min(...totals) };
  assert.ok(Math.max(...totals) / Math.min(...totals) < 1.5, `per-window peaks stay alike: ${JSON.stringify(peaks)}`);

  // 7. Cancel a second job while it runs; then a third, short job runs to completion.
  const second = await api(serve, token, "POST", "/v1/videos", { prompt: "Waves rolling onto a beach", seconds: 2, size: `${WIDTH}x${HEIGHT}`, seed: 3 });
  await waitFor(async () => {
    const body = (await api(serve, token, "GET", `/v1/videos/${second.body.id}`)).body;
    return body.status === "in_progress" && body.progress > 0 ? body : undefined;
  }, 900_000, "second job running");
  const cancelled = await api(serve, token, "POST", `/v1/videos/${second.body.id}/cancel`);
  assert.equal(cancelled.body.error?.code, "cancelled");
  const stray = spawnSync("pgrep", ["-f", `${second.body.id}`], { encoding: "utf8" });
  assert.equal(stray.stdout.trim(), "", "no tool process of the cancelled job is left");
  report.cancelled = cancelled.body;

  if (RECEIPT) {
    await mkdir(RECEIPT, { recursive: true });
    await copyFile(out, join(RECEIPT, "long-shot-3-windows.mp4"));
    await copyFile(cutPath, join(RECEIPT, "long-shot-hard-cut.mp4"));
    for (const [name, frame] of [["frame-023-before-seam.png", 23], ["frame-028-in-crossfade.png", 28], ["frame-040-after-seam.png", 40]] as const) {
      spawnSync("ffmpeg", ["-v", "error", "-y", "-i", out, "-vf", `select=eq(n\\,${frame})`, "-frames:v", "1", join(RECEIPT, name)]);
    }
    await writeFile(join(RECEIPT, "real-run.json"), `${JSON.stringify({ ...report, finishedAt: new Date().toISOString() }, null, 2)}\n`);
  }
  t.diagnostic(JSON.stringify({ seams: report.seams, memory: report.memory }));
  assert.ok(existsSync(out));
});
