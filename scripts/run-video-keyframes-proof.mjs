// Row 2640 proof: a keyframe job through the real video-job API (multipart parse -> plan -> route -> LTX),
// then each pinned still is compared with the output frame, with a non-keyframe control frame.
// Usage: node --import tsx scripts/run-video-keyframes-proof.mjs <outDir> (needs ORVLET_LTX_PYTHON, ORVLET_LTX_MODEL_DIR)
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ServeVideoJobs } from "../apps/orvlet-cli/packages/cli/src/video-jobs/video-jobs.ts";
import { createInput } from "../apps/orvlet-cli/packages/cli/src/video-jobs/videos-http.ts";
import { judgeKeyframe, KEYFRAME_CONTROL_RATIO, keyframeWindow } from "../packages/shared/src/video-keyframes.ts";

const out = resolve(process.argv[2] ?? "keyframe-proof");
const python = process.env.ORVLET_LTX_PYTHON;
const model = process.env.ORVLET_LTX_MODEL_DIR;
if (!python || !model) throw new Error("Set ORVLET_LTX_PYTHON and ORVLET_LTX_MODEL_DIR.");
mkdirSync(out, { recursive: true });
const W = 512, H = 320;
const stills = [
  ["red-sunset", "color=c=0x331122:s=512x320,geq=r='255*X/W':g='80*(1-Y/H)':b='60'"],
  ["green-field", "color=c=0x000000:s=512x320,geq=r='40':g='120+100*Y/H':b='50'"],
  ["blue-sea", "color=c=0x000000:s=512x320,geq=r='20':g='80*X/W':b='140+110*Y/H'"],
];
const files = stills.map(([name, filter]) => {
  const path = join(out, `${name}.png`);
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", filter, "-frames:v", "1", path]);
  return path;
});
const keyframes = [
  { frameIndex: 0, strength: 1, mode: "replace" },
  { frameIndex: 8, strength: 0.8, mode: "guide" },
  { frameIndex: 16, strength: 1, mode: "replace" },
];
const routesFile = join(out, "routes.json");
writeFileSync(routesFile, JSON.stringify({ schema: 1, routes: [{
  id: "ltx-keyframes", label: "LTX-Video 0.9.1 (diffusers, MPS)", kind: "local", executable: python, maxClipSeconds: 8, timeoutSeconds: 3000,
  model, traits: { videoModel: true, referenceImages: false, keyframes: true },
  args: [resolve("scripts/movie-routes/ltx-video-diffusers.py"), "--model", model, "--prompt={prompt}", "--seed={seed}", "--duration={duration}", "--width={width}", "--height={height}", "--fps={fps}", "--out={out}", "--steps", process.env.ORVLET_LTX_STEPS ?? "20",
    { when: "keyframes", args: ["--frames={frames}", "--keyframe={keyframe}"] }],
}] }));
const boundary = "----n4proof";
const parts = [];
const field = (name, value) => parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
field("prompt", "a calm landscape that slowly changes from sunset to a green field to the sea");
field("model", "ltx-keyframes"); field("seconds", "1"); field("fps", "24"); field("size", "512x320"); field("seed", "7");
field("keyframes", JSON.stringify(keyframes));
for (const file of files) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="keyframe"; filename="${file.split("/").pop()}"\r\nContent-Type: image/png\r\n\r\n`), readFileSync(file), Buffer.from("\r\n"));
parts.push(Buffer.from(`--${boundary}--\r\n`));
const input = createInput(Buffer.concat(parts), `multipart/form-data; boundary=${boundary}`);
const jobs = new ServeVideoJobs({ root: join(out, "jobs"), routesFile, env: process.env });
const t0 = Date.now();
let job = await jobs.create(input, "proof");
console.log("created", job.id, "frames", job.orvlet.totalFrames, "keyframes", JSON.stringify(job.orvlet.keyframes?.map((k) => [k.frameIndex, k.mode, k.strength])));
while (job.status === "queued" || job.status === "in_progress") { await new Promise((r) => setTimeout(r, 5000)); job = await jobs.get(job.id); }
console.log("status", job.status, JSON.stringify(job.error), "seconds", ((Date.now() - t0) / 1000).toFixed(0));
if (job.status !== "completed") process.exit(1);
const video = join(out, "jobs", job.id, "video.mp4");
const rgb = (args) => execFileSync("ffmpeg", ["-v", "error", ...args, "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${W}x${H}`, "-"], { maxBuffer: 1 << 26 });
const diff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
const frameAt = (n) => rgb(["-i", video, "-vf", `select=eq(n\\,${n})`, "-frames:v", "1"]);
const still = (path) => rgb(["-i", path, "-frames:v", "1"]);
const report = keyframes.map((k, i) => {
  const window = keyframeWindow(k);
  const diffs = [];
  for (let n = window.first; n <= window.last; n++) diffs.push(diff(frameAt(n), still(files[i])));
  const best = Math.min(...diffs);
  const m = judgeKeyframe({ ...k, path: files[i] }, best);
  const controlFrame = k.frameIndex + 12 < job.orvlet.totalFrames ? k.frameIndex + 12 : Math.max(0, k.frameIndex - 12);
  return { frameIndex: k.frameIndex, mode: k.mode, strength: k.strength, windowFrames: [window.first, window.last], bestFrame: window.first + diffs.indexOf(best), meanAbsDiff: Number(m.meanAbsDiff.toFixed(2)), tolerance: m.tolerance, within: m.withinTolerance,
    controlFrame, controlMeanAbsDiff: Number(diff(frameAt(controlFrame), still(files[i])).toFixed(2)) };
});
report.forEach((entry) => {
  entry.controlRatio = Number((entry.controlMeanAbsDiff / entry.meanAbsDiff).toFixed(2));
  entry.passes = entry.within && entry.controlRatio >= KEYFRAME_CONTROL_RATIO;
});
console.log(JSON.stringify(report, null, 1));
const summary = { jobId: job.id, status: job.status, frames: job.orvlet.totalFrames, keyframes: job.orvlet.keyframes?.map((k) => ({ frameIndex: k.frameIndex, strength: k.strength, mode: k.mode, sha256: k.sha256 })), output: job.orvlet.output, windows: job.orvlet.windows.map(({ seconds, peakRssBytes, peakMetalDriverBytes }) => ({ seconds, peakRssBytes, peakMetalDriverBytes })), report };
writeFileSync(join(out, "receipt.json"), JSON.stringify(summary, null, 1));
execFileSync("ffmpeg", ["-y", "-v", "error", "-i", video, "-vf", "select=eq(n\\,0)+eq(n\\,8)+eq(n\\,12)+eq(n\\,16),tile=4x1", "-frames:v", "1", join(out, "contact-sheet.png")]);
