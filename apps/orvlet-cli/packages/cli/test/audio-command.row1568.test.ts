// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/audio-command.row1568.test.ts
// `orvlet audio` (specs/audio-editing-and-separation.md): the built CLI over a real project
// directory. The model route is a stub executable that speaks the helper protocol (so no model is
// loaded); the real-model run is scripts/verify-audio-separation-real-model.mjs. Needs
// `node scripts/build-desktop-agent-cli.mjs` first.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { encodeWav, parseWav, type PcmAudio } from "@orvlet/shared/audio-edit";
import { CLI_BUNDLE, createIsolatedHome, runCli, type IsolatedHome } from "./headless-harness.ts";

const BUNDLE_NEEDED = `The CLI bundle is missing: run node scripts/build-desktop-agent-cli.mjs first (${CLI_BUNDLE}).`;

function mixture(seconds: number, rate = 8000): PcmAudio {
  const n = Math.round(seconds * rate);
  const l = new Float32Array(n);
  const r = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    l[i] = 0.4 * Math.sin((2 * Math.PI * 220 * i) / rate) + 0.2 * Math.sin((2 * Math.PI * 1330 * i) / rate);
    r[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / rate);
  }
  return { sampleRate: rate, channels: [l, r] };
}

// Stub helper: "python" is a shell script that ignores the helper path and runs this node program.
const STUB_NODE = `
const fs = require("fs");
const a = process.argv.slice(2);
const get = (k) => a[a.indexOf(k) + 1];
const channels = Number(get("--channels"));
const raw = fs.readFileSync(get("--input"));
const f = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
const frames = f.length / channels;
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
emit({ event: "start", weightsSha256: "0".repeat(64), samples: frames });
const chunk = Math.ceil(frames / 3);
const starts = [0, chunk, 2 * chunk];
emit({ event: "plan", chunkSamples: chunk, stepSamples: chunk, chunks: 3, samples: frames });
const delay = Number(process.env.STUB_DELAY_MS || 0);
const out = new Float32Array(f.length);
(async () => {
  for (let i = 0; i < 3; i += 1) {
    if (process.env.STUB_FAIL === "1" && i === 1) { process.stderr.write("stub failure\\n"); process.exit(3); }
    const s = starts[i], e = Math.min(frames, s + chunk);
    for (let k = s * channels; k < e * channels; k += 1) out[k] = f[k] * 0.5;
    emit({ event: "chunk", index: i, start: s, end: e });
    if (delay) await new Promise((r) => setTimeout(r, delay));
  }
  const bad = process.env.STUB_SHORT === "1" ? out.subarray(0, out.length - 8) : out;
  fs.writeFileSync(get("--output"), Buffer.from(bad.buffer, bad.byteOffset, bad.byteLength));
  emit({ event: "done", seconds: 0 });
})();
`;

async function makeStub(root: string): Promise<string> {
  const js = join(root, "stub-helper.cjs");
  const sh = join(root, "stub-python");
  await writeFile(js, STUB_NODE);
  await writeFile(sh, `#!/bin/sh\nshift\nexec "${process.execPath}" "${js}" "$@"\n`);
  await chmod(sh, 0o755);
  return sh;
}

async function setup(): Promise<{ home: IsolatedHome; dir: string; stub: string; model: string; wav: string; run: (...a: string[]) => ReturnType<typeof runCli> }> {
  const home = await createIsolatedHome();
  const dir = join(home.home, "proj");
  const stub = await makeStub(home.home);
  const model = join(home.home, "model");
  await mkdir(model, { recursive: true });
  await writeFile(join(model, "config.json"), "{}");
  await writeFile(join(model, "model.safetensors"), "stub weights");
  const wav = join(home.home, "mix.wav");
  await writeFile(wav, encodeWav(mixture(3), "32f"));
  const run = (...a: string[]) => runCli(["audio", ...a], { env: home.env, cwd: home.workspace, timeoutMs: 90_000 });
  return { home, dir, stub, model, wav, run };
}

test("project lifecycle: import, reversible edits, history, render, clipping policy", async (t) => {
  assert.ok(existsSync(CLI_BUNDLE), BUNDLE_NEEDED);
  const { home, dir, wav, run } = await setup();
  t.after(() => home.cleanup());

  assert.equal((await run("init", dir, "--name", "lifecycle")).code, 0);
  const noLicense = await run("import", dir, wav);
  assert.equal(noLicense.code, 2);
  assert.match(noLicense.stderr, /--license-name is required/);
  const imported = await run("import", dir, wav, "--license-name", "CC0 synthetic test tone");
  assert.equal(imported.code, 0, imported.stderr);
  const original = await readFile(wav);
  assert.deepEqual(await readFile(join(dir, "sources", "s1.wav")), original);

  assert.equal((await run("edit", dir, "cut", "--source", "s1", "--start", "1", "--end", "1.5")).code, 0);
  assert.equal((await run("edit", dir, "fade-out", "--source", "s1", "--start", "1.5", "--duration", "0.5")).code, 0);
  const bad = await run("edit", dir, "cut", "--source", "s1", "--start", "2", "--end", "9");
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /past the end/);
  assert.equal((await run("edit", dir, "gain", "--source", "s1", "--start", "0", "--end", "1", "--db=-6")).code, 0);

  const full = await run("render", dir, "--source", "s1", "--out", "edited.wav");
  assert.equal(full.code, 0, full.stderr);
  const edited = parseWav(new Uint8Array(await readFile(join(dir, "renders", "edited.wav"))));
  assert.equal(edited.channels[0]!.length, 2.5 * 8000);

  assert.equal((await run("undo", dir, "--source", "s1")).code, 0);
  assert.equal((await run("undo", dir, "--source", "s1")).code, 0);
  assert.equal((await run("undo", dir, "--source", "s1")).code, 0);
  assert.equal((await run("render", dir, "--source", "s1", "--out", "back.wav", "--bit-depth", "32f")).code, 0);
  assert.deepEqual(await readFile(join(dir, "renders", "back.wav")), original, "all edits undone renders the original");
  assert.equal((await run("redo", dir, "--source", "s1")).code, 0);
  assert.deepEqual(await readFile(join(dir, "sources", "s1.wav")), original, "source never changes");

  const history = (await run("history", dir, "--json")).stdout.trim().split("\n").map((l) => JSON.parse(l) as { seq: number; at: string; action: string });
  assert.deepEqual(history.map((h) => h.action), ["import", "edit-add", "edit-add", "edit-add", "render", "edit-undo", "edit-undo", "edit-undo", "render", "edit-redo"]);
  assert.ok(history.every((h, i) => h.seq === i + 1 && !Number.isNaN(Date.parse(h.at))));

  // Clipping: +12 dB over a loud range cannot go to 16-bit without a policy.
  await run("undo", dir, "--source", "s1");
  await run("edit", dir, "gain", "--source", "s1", "--start", "0", "--end", "1", "--db", "12");
  const clipped = await run("render", dir, "--source", "s1", "--out", "loud.wav");
  assert.equal(clipped.code, 1);
  assert.match(clipped.stderr, /would clip/);
  assert.equal(existsSync(join(dir, "renders", "loud.wav")), false);
  const clamped = await run("render", dir, "--source", "s1", "--out", "loud.wav", "--clip-policy", "clamp");
  assert.equal(clamped.code, 0);
  assert.match(clamped.stdout, /clamped \d+ samples/);
  const norm = await run("render", dir, "--source", "s1", "--out", "norm.wav", "--clip-policy", "normalize");
  assert.match(norm.stdout, /normalized by/);

  // A changed source is refused.
  await writeFile(join(dir, "sources", "s1.wav"), Buffer.concat([original, Buffer.from([0])]));
  const tampered = await run("render", dir, "--source", "s1", "--out", "x.wav");
  assert.equal(tampered.code, 1);
  assert.match(tampered.stderr, /no longer matches/);
});

test("separation retains target and exact residual; refusals touch nothing", async (t) => {
  assert.ok(existsSync(CLI_BUNDLE), BUNDLE_NEEDED);
  const { home, dir, stub, model, wav, run } = await setup();
  t.after(() => home.cleanup());
  await run("init", dir, "--name", "sep");
  await run("import", dir, wav, "--license-name", "CC0 synthetic test tone");
  const common = ["--source", "s1", "--route", "mlx-mel-roformer", "--model-dir", model, "--python", stub];

  const drums = await run("separate", dir, ...common, "--stem", "drums");
  assert.equal(drums.code, 2);
  assert.match(drums.stderr, /Unsupported stem "drums".*vocals/);
  const query = await run("separate", dir, ...common, "--query", "a dog barking");
  assert.equal(query.code, 2);
  assert.match(query.stderr, /unsupported-text-query/);
  const noModel = await run("separate", dir, "--source", "s1", "--route", "mlx-mel-roformer", "--stem", "vocals", "--python", stub);
  assert.equal(noModel.code, 2);
  assert.equal(existsSync(join(dir, "jobs", "j1")), false, "refusals create no job");

  const ok = await run("separate", dir, ...common, "--stem", "vocals", "--json");
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /plan: 3 chunk\(s\)/);
  const report = JSON.parse(ok.stdout.trim().split("\n").at(-1)!) as {
    chunks: unknown[];
    reconstruction: { maxAbsError: number };
    outputs: { id: string; kind: string }[];
    limits: string;
  };
  assert.equal(report.chunks.length, 3);
  assert.deepEqual(report.outputs.map((o) => o.kind), ["separation-target", "separation-residual"]);
  assert.ok(report.reconstruction.maxAbsError < 1e-6);
  assert.match(report.limits, /model estimate/i);

  const sum = await run("verify-sum", dir, "--source", "s1", "--target", "s2", "--residual", "s3");
  assert.equal(sum.code, 0, sum.stderr);
  const target = parseWav(new Uint8Array(await readFile(join(dir, "sources", "s2.wav"))));
  const source = parseWav(new Uint8Array(await readFile(join(dir, "sources", "s1.wav"))));
  assert.equal(target.channels[0]!.length, source.channels[0]!.length);
  assert.equal(target.sampleRate, source.sampleRate);
  // The stub halves the signal after the 8 kHz -> 44.1 kHz -> 8 kHz conversion, so allow resampler error.
  assert.ok(Math.abs(target.channels[0]![1000]! - source.channels[0]![1000]! * 0.5) < 0.02);
  const cmp = JSON.parse((await run("compare", dir, "--reference", "s1", "--candidate", "s2", "--json")).stdout) as { frameDelta: number; lagFrames: number };
  assert.equal(cmp.frameDelta, 0);
  assert.equal(cmp.lagFrames, 0);

  // Reversible edit on the target stem leaves the stem file and the source alone.
  await run("edit", dir, "silence", "--source", "s2", "--start", "0", "--end", "0.5");
  const before = await readFile(join(dir, "sources", "s2.wav"));
  assert.equal((await run("render", dir, "--source", "s2", "--out", "target-edit.wav", "--bit-depth", "24")).code, 0);
  assert.deepEqual(await readFile(join(dir, "sources", "s2.wav")), before);

  const list = JSON.parse((await run("list", dir, "--json")).stdout) as { sources: { id: string; origin: { kind: string; parent?: string; synthetic?: boolean } }[]; jobs: { state: string }[] };
  assert.equal(list.sources.length, 3);
  assert.equal(list.sources[1]!.origin.parent, "s1");
  assert.deepEqual(list.jobs.map((j) => j.state), ["completed"]);
});

test("a failed helper and a wrong-length result keep the project unchanged", async (t) => {
  assert.ok(existsSync(CLI_BUNDLE), BUNDLE_NEEDED);
  const { home, dir, stub, model, wav } = await setup();
  t.after(() => home.cleanup());
  const base = ["--source", "s1", "--route", "mlx-mel-roformer", "--model-dir", model, "--python", stub, "--stem", "vocals"];
  const runWith = (extra: NodeJS.ProcessEnv, ...a: string[]) => runCli(["audio", ...a], { env: { ...home.env, ...extra }, cwd: home.workspace, timeoutMs: 90_000 });
  await runWith({}, "init", dir, "--name", "fail");
  await runWith({}, "import", dir, wav, "--license-name", "CC0 synthetic test tone");
  const failed = await runWith({ STUB_FAIL: "1" }, "separate", dir, ...base);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /exited with code 3[\s\S]*stub failure/);
  const short = await runWith({ STUB_SHORT: "1" }, "separate", dir, ...base);
  assert.equal(short.code, 1);
  assert.match(short.stderr, /expected \d+/);
  const list = JSON.parse((await runWith({}, "list", dir, "--json")).stdout) as { sources: unknown[]; jobs: { state: string }[] };
  assert.equal(list.sources.length, 1);
  assert.deepEqual(list.jobs.map((j) => j.state), ["failed", "failed"]);
  const history = (await runWith({}, "history", dir)).stdout;
  assert.match(history, /job-failed/);
});

test("SIGINT cancels the job, stops the helper and promotes nothing", async (t) => {
  assert.ok(existsSync(CLI_BUNDLE), BUNDLE_NEEDED);
  const { home, dir, stub, model, wav } = await setup();
  t.after(() => home.cleanup());
  await runCli(["audio", "init", dir, "--name", "cancel"], { env: home.env, cwd: home.workspace });
  await runCli(["audio", "import", dir, wav, "--license-name", "CC0 synthetic test tone"], { env: home.env, cwd: home.workspace });
  const child = spawn(
    process.execPath,
    [CLI_BUNDLE, "audio", "separate", dir, "--source", "s1", "--route", "mlx-mel-roformer", "--stem", "vocals", "--model-dir", model, "--python", stub],
    { cwd: home.workspace, env: { ...home.env, STUB_DELAY_MS: "4000" }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let out = "";
  let err = "";
  child.stdout.on("data", (c: Buffer) => (out += c.toString()));
  child.stderr.on("data", (c: Buffer) => (err += c.toString()));
  const deadline = Date.now() + 40_000;
  while (!/chunk 1\/3/.test(out) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.match(out, /chunk 1\/3/, `no progress: ${err}`);
  child.kill("SIGINT");
  const [code] = (await once(child, "exit")) as [number | null];
  assert.equal(code, 1, err);
  assert.match(err, /Cancelled after 1 chunk/);
  const project = JSON.parse(await readFile(join(dir, "project.json"), "utf8")) as { sources: unknown[]; jobs: { state: string }[] };
  assert.equal(project.sources.length, 1);
  assert.deepEqual(project.jobs.map((j) => j.state), ["cancelled"]);
  assert.equal(existsSync(join(dir, "jobs", "j1", "output.f32")), false);
  assert.match(await readFile(join(dir, "history.jsonl"), "utf8"), /job-cancelled/);
});
