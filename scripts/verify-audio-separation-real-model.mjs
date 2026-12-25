#!/usr/bin/env node
// Real-model acceptance for `orvlet audio` (specs/audio-editing-and-separation.md, row 1568).
// Builds a synthetic ground-truth mixture (macOS `say` voice + generated chords), drives the built
// CLI through import, separation with the real Mel-Band RoFormer weights, exact-residual check,
// reversible edits, export, clipping, unsupported requests, cancellation and DeepFilterNet
// restoration, and writes results.json. Needs the built CLI (scripts/build-desktop-agent-cli.mjs),
// ffmpeg, `say` and a Python with mlx-audio. Usage:
//   node scripts/verify-audio-separation-real-model.mjs --python <exe> --mel-dir <dir> --dfn-dir <dir> --out <dir>
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
for (const key of ["python", "mel-dir", "dfn-dir", "out"]) if (!args[key]) throw new Error(`--${key} is required`);
const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const cli = join(root, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
if (!existsSync(cli)) throw new Error(`Build the CLI first: ${cli}`);
const work = mkdtempSync(join(tmpdir(), "orvlet-audio-real-"));
const out = resolve(args.out);
mkdirSync(out, { recursive: true });
const home = join(work, "home");
mkdirSync(home);
const env = { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR, NO_COLOR: "1", ORVLET_AUDIO_PYTHON: args.python };
const RATE = 44100;
const results = { startedAt: new Date().toISOString(), checks: {}, notes: [] };

function runCli(a, extraEnv = {}) {
  const r = spawnSync(process.execPath, [cli, "audio", ...a], { env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 600_000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
function writeWavF32(path, channels, rate = RATE) {
  const frames = channels[0].length;
  const buf = Buffer.alloc(44 + frames * channels.length * 4);
  buf.write("RIFF", 0); buf.writeUInt32LE(buf.length - 8, 4); buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(3, 20); buf.writeUInt16LE(channels.length, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * channels.length * 4, 28);
  buf.writeUInt16LE(channels.length * 4, 32); buf.writeUInt16LE(32, 34); buf.write("data", 36);
  buf.writeUInt32LE(frames * channels.length * 4, 40);
  for (let i = 0; i < frames; i += 1) channels.forEach((c, k) => buf.writeFloatLE(c[i], 44 + (i * channels.length + k) * 4));
  writeFileSync(path, buf);
}
function readWavF32(path) {
  const b = readFileSync(path);
  const ch = b.readUInt16LE(22);
  let o = 12;
  while (b.toString("latin1", o, o + 4) !== "data") o += 8 + b.readUInt32LE(o + 4);
  const n = b.readUInt32LE(o + 4) / (4 * ch);
  const chans = Array.from({ length: ch }, () => new Float32Array(n));
  for (let i = 0; i < n; i += 1) for (let k = 0; k < ch; k += 1) chans[k][i] = b.readFloatLE(o + 8 + (i * ch + k) * 4);
  return { channels: chans, rate: b.readUInt32LE(24) };
}
const sdr = (ref, est) => {
  let s = 0, e = 0;
  for (let c = 0; c < ref.length; c += 1) for (let i = 0; i < ref[c].length; i += 1) { s += ref[c][i] ** 2; e += (ref[c][i] - est[c][i]) ** 2; }
  return 10 * Math.log10(s / (e + 1e-12));
};

// 1. Fixture: speech from the system voice + generated chord music, mixed with known truth.
const say = spawnSync("say", ["-v", "Samantha", "-o", join(work, "voice.aiff"), "The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. How vexingly quick daft zebras jump. Sphinx of black quartz, judge my vow."]);
if (say.status !== 0) throw new Error("say failed");
const ff = spawnSync("ffmpeg", ["-loglevel", "error", "-y", "-i", join(work, "voice.aiff"), "-ar", String(RATE), "-ac", "2", "-f", "f32le", join(work, "voice.f32")]);
if (ff.status !== 0) throw new Error(`ffmpeg failed: ${ff.stderr}`);
const raw = readFileSync(join(work, "voice.f32"));
const voiceFrames = raw.length / 8;
const REPEAT = 2;
const frames = voiceFrames * REPEAT;
const voice = [new Float32Array(frames), new Float32Array(frames)];
for (let r = 0; r < REPEAT; r += 1) for (let i = 0; i < voiceFrames; i += 1) for (let c = 0; c < 2; c += 1) voice[c][r * voiceFrames + i] = 0.7 * raw.readFloatLE((i * 2 + c) * 4);
const music = [new Float32Array(frames), new Float32Array(frames)];
const notes = [220, 277.18, 329.63, 293.66, 246.94, 311.13, 369.99, 261.63];
for (let n = 0; n * 0.75 * RATE < frames; n += 1) {
  const f = notes[n % notes.length];
  const s = Math.floor(n * 0.75 * RATE);
  const e = Math.min(frames, s + Math.floor(0.75 * RATE));
  for (let i = s; i < e; i += 1) {
    const t = (i - s) / RATE;
    const env = Math.min(1, t * 20) * Math.exp(-t * 2);
    const v = env * (Math.sin(2 * Math.PI * f * t) + 0.5 * Math.sin(4 * Math.PI * f * t) + 0.25 * Math.sign(Math.sin(Math.PI * f * t))) * 0.25;
    music[0][i] += v; music[1][i] += v * 0.9;
  }
}
const mix = voice.map((v, c) => v.map((x, i) => x + music[c][i]));
writeWavF32(join(work, "mixture.wav"), mix);
writeWavF32(join(work, "truth-voice.wav"), voice);
writeWavF32(join(work, "truth-music.wav"), music);
results.fixture = { seconds: frames / RATE, rate: RATE, channels: 2, licenseNote: "Generated locally: macOS Samantha voice speaking public-domain pangrams plus synthesized chords; test-only, not redistributed." };

// 2. Project, import, real separation.
const dir = join(work, "project");
const must = (r, label) => { if (r.code !== 0) throw new Error(`${label} failed (${r.code}): ${r.stderr}\n${r.stdout}`); return r; };
must(runCli(["init", dir, "--name", "row1568 real-model acceptance"]), "init");
must(runCli(["import", dir, join(work, "mixture.wav"), "--license-name", "Locally generated synthetic test material"]), "import");
const sepStart = Date.now();
const sep = must(runCli(["separate", dir, "--source", "s1", "--route", "mlx-mel-roformer", "--stem", "vocals", "--model-dir", args["mel-dir"], "--json"]), "separate");
const report = JSON.parse(sep.stdout.trim().split("\n").at(-1));
const target = readWavF32(join(dir, "sources/s2.wav"));
const residual = readWavF32(join(dir, "sources/s3.wav"));
results.separation = {
  wallMs: Date.now() - sepStart,
  jobId: report.jobId, route: report.route, model: report.model, weightsSha256: report.weightsSha256,
  helperSha256: report.helperSha256, chunkPlan: report.plan, chunks: report.chunks.length,
  frames: report.frames, lengthAdjustedFrames: report.lengthAdjustedFrames,
  reconstructionMaxAbsError: report.reconstruction.maxAbsError, seams: report.seams, levels: report.levels,
  vocalSdrDb: sdr(voice, target.channels), residualVsMusicSdrDb: sdr(music, residual.channels),
  baselineMixtureAsVocalSdrDb: sdr(voice, mix),
  limits: report.limits,
};
results.checks.verifySum = must(runCli(["verify-sum", dir, "--source", "s1", "--target", "s2", "--residual", "s3", "--json"]), "verify-sum").stdout.trim();
results.checks.compareSourceTarget = JSON.parse(must(runCli(["compare", dir, "--reference", "s1", "--candidate", "s2", "--json"]), "compare").stdout);

// 3. Reversible edits on the target, export, undo restores byte-identical render.
const baseline = must(runCli(["render", dir, "--source", "s2", "--out", "target-base.wav", "--bit-depth", "32f"]), "render");
must(runCli(["edit", dir, "cut", "--source", "s2", "--start", "2", "--end", "3.5"]), "cut");
must(runCli(["edit", dir, "fade-out", "--source", "s2", "--start", "6", "--duration", "1.5"]), "fade");
const edited = must(runCli(["render", dir, "--source", "s2", "--out", "target-edited.wav", "--bit-depth", "24"]), "render edited");
must(runCli(["undo", dir, "--source", "s2"]), "undo");
must(runCli(["undo", dir, "--source", "s2"]), "undo");
must(runCli(["render", dir, "--source", "s2", "--out", "target-undone.wav", "--bit-depth", "32f"]), "render undone");
const same = Buffer.compare(readFileSync(join(dir, "renders/target-base.wav")), readFileSync(join(dir, "renders/target-undone.wav"))) === 0;
const editedWav = readFileSync(join(dir, "renders/target-edited.wav"));
results.edits = {
  baselineLine: baseline.stdout.trim(), editedLine: edited.stdout.trim(), undoRestoresBaselineBytes: same,
  editedFrames: (editedWav.length - 44) / 6, expectedFrames: frames - 1.5 * RATE,
  sourceUnchanged: Buffer.compare(readFileSync(join(dir, "sources/s1.wav")), readFileSync(join(work, "mixture.wav"))) === 0,
};

// 4. Unsupported categories, text query, clipping.
const drums = runCli(["separate", dir, "--source", "s1", "--route", "mlx-mel-roformer", "--stem", "drums", "--model-dir", args["mel-dir"]]);
const query = runCli(["separate", dir, "--source", "s1", "--route", "mlx-mel-roformer", "--query", "a dog barking", "--model-dir", args["mel-dir"]]);
must(runCli(["edit", dir, "gain", "--source", "s1", "--start", "0", "--end", "2", "--db", "20"]), "gain");
const clip = runCli(["render", dir, "--source", "s1", "--out", "clip.wav"]);
const clipNorm = must(runCli(["render", dir, "--source", "s1", "--out", "clip-norm.wav", "--clip-policy", "normalize"]), "normalize");
results.refusals = {
  unsupportedStem: { code: drums.code, stderr: drums.stderr.split("\n")[0] },
  textQuery: { code: query.code, stderr: query.stderr.split("\n")[0] },
  clipping: { code: clip.code, stderr: clip.stderr.split("\n")[0], fileWritten: existsSync(join(dir, "renders/clip.wav")), normalizeLine: clipNorm.stdout.trim() },
};

// 5. Cancellation: SIGINT after the first chunk of a second job; nothing promoted.
const before = JSON.parse(readFileSync(join(dir, "project.json"), "utf8"));
const cancelled = await new Promise((resolveRun) => {
  const child = spawn(process.execPath, [cli, "audio", "separate", dir, "--source", "s1", "--route", "mlx-mel-roformer", "--stem", "vocals", "--model-dir", args["mel-dir"]], { env, stdio: ["ignore", "pipe", "pipe"] });
  let so = "", se = "", sent = false;
  child.stdout.on("data", (d) => { so += d; if (!sent && /chunk 1\//.test(so)) { sent = true; child.kill("SIGINT"); } });
  child.stderr.on("data", (d) => { se += d; });
  child.on("exit", (code) => resolveRun({ code, stdout: so, stderr: se, signalled: sent }));
});
const after = JSON.parse(readFileSync(join(dir, "project.json"), "utf8"));
results.cancellation = {
  exitCode: cancelled.code, signalled: cancelled.signalled, message: cancelled.stderr.trim(),
  sourcesBefore: before.sources.length, sourcesAfter: after.sources.length,
  lastJobState: after.jobs.at(-1).state,
  leftoverHelper: spawnSync("pgrep", ["-f", join(dir, "jobs")], { encoding: "utf8" }).stdout.trim() || null,
};

// 6. Restoration: speech plus white noise through DeepFilterNet.
let seed = 12345;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 - 0.5; };
const clean = voice.map((c) => c.slice(0, voiceFrames));
const noise = clean.map((c) => c.map(() => 0.06 * rnd()));
const noisy = clean.map((c, k) => c.map((v, i) => v + noise[k][i]));
writeWavF32(join(work, "noisy.wav"), noisy);
must(runCli(["import", dir, join(work, "noisy.wav"), "--license-name", "Locally generated synthetic test material", "--label", "noisy speech"]), "import noisy");
const list = JSON.parse(runCli(["list", dir, "--json"]).stdout);
const noisyId = list.sources.at(-1).id;
const dn = must(runCli(["denoise", dir, "--source", noisyId, "--route", "mlx-deepfilternet", "--stem", "speech", "--model-dir", args["dfn-dir"], "--json"]), "denoise");
const dnReport = JSON.parse(dn.stdout.trim().split("\n").at(-1));
const restored = readWavF32(join(dir, dnReport.outputs[0].file));
results.restoration = {
  route: dnReport.route, model: dnReport.model, weightsSha256: dnReport.weightsSha256, synthetic: dnReport.synthetic, limits: dnReport.limits,
  noisySdrDb: sdr(clean, noisy), restoredSdrDb: sdr(clean, restored.channels), reconstructionMaxAbsError: dnReport.reconstruction.maxAbsError,
  lengthAdjustedFrames: dnReport.lengthAdjustedFrames,
};
results.finishedAt = new Date().toISOString();
writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
writeFileSync(join(out, "history.jsonl"), readFileSync(join(dir, "history.jsonl")));
writeFileSync(join(out, "project.json"), readFileSync(join(dir, "project.json")));
rmSync(work, { recursive: true, force: true });
console.log(JSON.stringify(results, null, 2));
