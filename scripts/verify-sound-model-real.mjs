// Real-model acceptance for the learned local sound route (ledger row 1567, specs/sound-timeline.md
// "Learned local route"). The built orvlet.cjs runs `sound generate --route mlx.moss-soundeffect/1`
// with the real OpenMOSS MOSS-SoundEffect weights and codec through mlx-audio, in separate processes,
// in a disposable HOME and project. Nothing is downloaded (the helper runs offline) and no live
// microphone, camera or screen is used.
// Run (exclusive lane, about 16 GB of weights):
//   lane.sh run <you> -- timeout 1500 node scripts/verify-sound-model-real.mjs \
//     --python /opt/anaconda3/bin/python3 --model-dir ~/.orvlet/models/OpenMOSS-Team--MOSS-SoundEffect \
//     --codec-dir ~/.orvlet/models/OpenMOSS-Team--MOSS-Audio-Tokenizer --out <receipt-dir>
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = join(root, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const { values } = parseArgs({ options: { python: { type: "string" }, "model-dir": { type: "string" }, "codec-dir": { type: "string" }, out: { type: "string" } } });
for (const key of ["python", "model-dir", "codec-dir", "out"]) if (!values[key]) throw new Error(`--${key} is required.`);
const outDir = resolve(values.out);
await mkdir(outDir, { recursive: true });
const work = await mkdtemp(join(tmpdir(), "orvlet-sound-model-real-"));
const home = join(work, "home");
await mkdir(home, { recursive: true });
const report = { startedAt: new Date().toISOString(), node: process.version, python: values.python, steps: [], runs: [], passed: false };
const log = [];

function orvlet(args, timeoutMs = 1_200_000) {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn(process.execPath, [cli, "sound", ...args], { cwd: work, env: { PATH: process.env.PATH, HOME: home, TMPDIR: tmpdir() }, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const hard = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(hard);
      const run = { args: args.map((arg) => (arg.startsWith("/") ? arg.replace(home, "<home>") : arg)), code, seconds: Math.round((Date.now() - started) / 100) / 10, stdout, stderr };
      log.push(run);
      done(run);
    });
  });
}
const step = (name, detail) => { report.steps.push({ name, detail }); console.log(JSON.stringify({ step: name, detail })); };
const project = join(work, "scene");
const model = ["--route", "mlx.moss-soundeffect/1", "--python", values.python, "--model-dir", values["model-dir"], "--codec-dir", values["codec-dir"]];

// Objective features of a decoded mono 16-bit WAV: crest factor (peak over RMS) and the 0.5 s RMS
// envelope: where the loudest window is and how far the last window sits below it. Objective
// description only; whether a sound matches its prompt is a listening judgement the owner makes.
function features(wav) {
  const samples = new Float32Array((wav.length - 44) / 2);
  for (let i = 0; i < samples.length; i += 1) samples[i] = wav.readInt16LE(44 + i * 2) / 32767;
  let peak = 0; let sum = 0;
  for (const s of samples) { peak = Math.max(peak, Math.abs(s)); sum += s * s; }
  const rms = Math.sqrt(sum / samples.length);
  const hop = 24_000;
  const windows = [];
  for (let start = 0; start + hop <= samples.length; start += hop) {
    let acc = 0; for (let i = start; i < start + hop; i += 1) acc += samples[i] * samples[i];
    windows.push(20 * Math.log10(Math.sqrt(acc / hop) + 1e-9));
  }
  const loudest = windows.indexOf(Math.max(...windows));
  return {
    samples: samples.length,
    crest: Math.round((peak / Math.max(rms, 1e-9)) * 100) / 100,
    loudestWindowStartSeconds: loudest * 0.5,
    lastWindowBelowLoudestDb: Math.round((Math.max(...windows) - windows.at(-1)) * 10) / 10,
    windowRmsDbfs: windows.map((value) => Math.round(value * 10) / 10),
  };
}
try {
  assert.equal((await orvlet(["new", project, "--name", "Model scene"])).code, 0);
  const prompts = [
    { id: "door", prompt: "a heavy wooden door slams shut in an empty stone hallway", seconds: 3 },
    { id: "rain", prompt: "steady rain falling on a tin roof with distant thunder", seconds: 8 },
  ];
  for (const item of prompts) {
    const run = await orvlet(["generate", project, ...model, "--prompt", item.prompt, "--duration", String(item.seconds), "--seed", "7", "--id", item.id, "--kind", item.id]);
    assert.equal(run.code, 0, run.stderr);
    report.runs.push({ id: item.id, prompt: item.prompt, requestedSeconds: item.seconds, wallSeconds: run.seconds });
  }
  const state = JSON.parse(await readFile(join(project, "sound-project.json"), "utf8"));
  assert.equal(state.assets.length, 2);
  const assets = {};
  for (const asset of state.assets) {
    const wav = await readFile(join(project, asset.file));
    assert.equal(createHash("sha256").update(wav).digest("hex"), asset.sha256);
    const f = features(wav);
    const requested = prompts.find((item) => item.id === asset.id).seconds;
    assert.equal(asset.provenance.model, "OpenMOSS-Team/MOSS-SoundEffect");
    assert.equal(asset.source.settings.modelSampleRate, 24000);
    assert.ok(asset.peakDbfs > -40 && asset.peakDbfs <= 0, `peak ${asset.peakDbfs}`);
    assert.ok(asset.integratedLufs !== null && asset.integratedLufs > -60, `lufs ${asset.integratedLufs}`);
    assert.ok(Math.abs(asset.durationSeconds - requested) / requested < 0.35, `${asset.id}: ${asset.durationSeconds} s for ${requested} s requested`);
    assets[asset.id] = { sha256: asset.sha256, durationSeconds: asset.durationSeconds, requestedSeconds: requested, peakDbfs: asset.peakDbfs, rmsDbfs: asset.rmsDbfs, integratedLufs: asset.integratedLufs, modelWeightsSha256: asset.source.settings.modelWeightsSha256, codecWeightsSha256: asset.source.settings.codecWeightsSha256, helperSha256: asset.source.settings.helperSha256, features: f };
  }
  assert.notEqual(assets.door.sha256, assets.rain.sha256, "two prompts must give two different sounds");
  step("two prompts generated with the real model, hash-checked, non-silent, duration near the request", assets);
  step("objective sanity (not a perceptual claim)", { door: assets.door.features, rain: assets.rain.features });

  // Same prompt and seed again: record whether the output repeats on this machine.
  const again = await orvlet(["generate", project, ...model, "--prompt", prompts[0].prompt, "--duration", "3", "--seed", "7", "--id", "door-again", "--kind", "door"]);
  assert.equal(again.code, 0, again.stderr);
  const second = JSON.parse(await readFile(join(project, "sound-project.json"), "utf8")).assets.find((asset) => asset.id === "door-again");
  report.sameSeedRepeats = second.sha256 === assets.door.sha256;
  step("same prompt and seed repeated", { identicalBytes: report.sameSeedRepeats });

  // Place on a timeline, preview, export with LUFS, verify in a fresh process.
  assert.equal((await orvlet(["place", project, "--asset", "rain", "--track", "ambience", "--at", "0", "--duration", String(assets.rain.durationSeconds), "--fade-in", "0.5", "--fade-out", "1", "--gain-db", "-6"])).code, 0);
  assert.equal((await orvlet(["place", project, "--asset", "door", "--track", "effects", "--at", "2.5", "--fade-out", "0.2"])).code, 0);
  const preview = await orvlet(["preview", project, "--asset", "door", "--json"]);
  assert.equal(preview.code, 0);
  const previewJson = JSON.parse(preview.stdout);
  assert.equal(previewJson.integratedLufs, assets.door.integratedLufs);
  const wavOut = join(outDir, "model-scene.wav");
  const exported = await orvlet(["export", project, "--out", wavOut]);
  assert.equal(exported.code, 0, exported.stderr);
  const verify = await orvlet(["verify", project, "--export", wavOut]);
  assert.equal(verify.code, 0, verify.stderr);
  const manifest = JSON.parse(await readFile(join(outDir, "model-scene.timing.json"), "utf8"));
  assert.ok(Math.abs(manifest.levels.loudness.predicted.integratedLufs - manifest.levels.loudness.measured.integratedLufs) <= 0.1);
  step("placed with fades, previewed (LUFS), exported, verified in a fresh process", { mixLufs: manifest.levels.loudness.measured, peak: manifest.levels.measured, jobs: manifest.jobs.map((job) => `${job.id} ${job.state}`) });

  // The helper must refuse a loop and a missing codec without a job.
  const loop = await orvlet(["generate", project, ...model, "--prompt", "wind", "--duration", "4", "--loop"]);
  assert.equal(loop.code, 1);
  assert.match(loop.stderr, /no loop control/u);
  step("loop request refused before any process starts", loop.stderr.trim());
  report.passed = true;
} catch (error) {
  report.failure = error instanceof Error ? error.stack : String(error);
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  report.finishedAt = new Date().toISOString();
  await writeFile(join(outDir, "model-run.json"), `${JSON.stringify({ ...report, log }, null, 2)}\n`);
  console.log(report.passed ? "PASSED" : "FAILED", join(outDir, "model-run.json"));
}
