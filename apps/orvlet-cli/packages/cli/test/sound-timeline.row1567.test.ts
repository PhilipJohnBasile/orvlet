// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/sound-timeline.row1567.test.ts
// Timed sound effects and ambience (specs/sound-timeline.md, ledger row 1567): the deterministic
// local route, loop seams, timeline rules, export timing/levels, reopen/verify, and the external
// contract against a loopback endpoint (success, refusals, failure, cancel).
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { SOUND_AMBIENCE_KINDS, SOUND_EFFECT_KINDS, SOUND_LOOP_SEAM_LIMIT, loopSeamDeltaRatio, synthesize } from "@orvlet/shared/sound-synth";
import { SoundWavError, decodeWavMono16, encodeWavMono16, measureLevels, quantize16 } from "@orvlet/shared/sound-wav";
import { runSoundCommand } from "../src/sound-command.ts";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";

function capture() {
  let value = "";
  const stream = new Writable({ write(chunk, _e, callback) { value += chunk.toString(); callback(); } });
  return { stream, text: () => value };
}

async function sound(cwd: string, argv: string[], extra: { env?: Record<string, string>; fetchImpl?: typeof fetch; signal?: AbortSignal } = {}) {
  const out = capture();
  const err = capture();
  const code = await runSoundCommand({ argv, stdout: out.stream, stderr: err.stream, cwd, now: () => new Date("2026-10-13T12:00:00.000Z"), ...extra });
  return { code, out: out.text(), err: err.text() };
}

async function withDir<T>(body: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-sound-1567-"));
  try {
    return await body(dir);
  } finally {
    // Assets are read-only; the directory itself stays writable.
    await rm(dir, { recursive: true, force: true });
  }
}

const project = async (dir: string) => JSON.parse(await readFile(join(dir, "p", "sound-project.json"), "utf8"));

test("WAV codec round-trips and refuses stereo, 8-bit and truncated data", () => {
  const samples = Float32Array.from({ length: 480 }, (_v, index) => Math.sin(index / 7) * 0.5);
  const { pcm } = quantize16(samples);
  const wav = encodeWavMono16(pcm, 48_000);
  const decoded = decodeWavMono16(wav);
  assert.equal(decoded.sampleRate, 48_000);
  assert.equal(decoded.samples.length, 480);
  const stereo = Uint8Array.from(wav);
  new DataView(stereo.buffer).setUint16(22, 2, true);
  assert.throws(() => decodeWavMono16(stereo), (error) => error instanceof SoundWavError && /mono/u.test(error.message));
  const eight = Uint8Array.from(wav);
  new DataView(eight.buffer).setUint16(34, 8, true);
  assert.throws(() => decodeWavMono16(eight), /16-bit/u);
  assert.throws(() => decodeWavMono16(wav.subarray(0, 60)), /truncated/u);
  assert.throws(() => decodeWavMono16(new Uint8Array(10)), /too short/u);
});

test("generator is deterministic, audible and ambience seams are continuous", () => {
  for (const kind of [...SOUND_EFFECT_KINDS, ...SOUND_AMBIENCE_KINDS]) {
    const a = synthesize({ kind, durationSeconds: 1.5, seed: 7, sampleRate: 48_000 });
    const b = synthesize({ kind, durationSeconds: 1.5, seed: 7, sampleRate: 48_000 });
    const c = synthesize({ kind, durationSeconds: 1.5, seed: 8, sampleRate: 48_000 });
    assert.deepEqual(a.samples, b.samples, `${kind} repeats`);
    if (kind !== "hum") assert.notDeepEqual(a.samples, c.samples, `${kind} depends on seed`);
    const levels = measureLevels(a.samples);
    assert.ok(levels.peakDbfs > -30 && levels.peakDbfs <= 0, `${kind} peak ${levels.peakDbfs}`);
    assert.ok(levels.rmsDbfs > -60, `${kind} is not silent`);
    if (a.loopable) {
      assert.ok(loopSeamDeltaRatio(a.samples) <= SOUND_LOOP_SEAM_LIMIT, `${kind} seam ${loopSeamDeltaRatio(a.samples)}`);
      assert.ok(a.loop && a.loop.seamDeltaRatio <= SOUND_LOOP_SEAM_LIMIT);
    }
  }
  // A naive cut of unfiltered noise is a bad loop; the ratio detects it (control).
  const naive = Float32Array.from({ length: 4800 }, (_v, index) => (index === 0 ? 0.9 : Math.sin(index / 50) * 0.1));
  assert.ok(loopSeamDeltaRatio(naive) > SOUND_LOOP_SEAM_LIMIT);
});

test("local route: project, generate, preview, place with fades and loop, timeline, export, reopen and verify", async () => {
  await withDir(async (dir) => {
    assert.equal((await sound(dir, ["new", "p", "--name", "Short scene"])).code, 0);
    const hit = await sound(dir, ["generate", "p", "--kind", "impact", "--duration", "1.2", "--seed", "3", "--id", "hit"]);
    assert.equal(hit.code, 0, hit.err);
    assert.match(hit.out, /deterministic DSP, not a learned model/u);
    const wind = await sound(dir, ["generate", "p", "--kind", "wind", "--duration", "2", "--loop", "--id", "wind", "--prompt", "steady wind"]);
    assert.equal(wind.code, 0, wind.err);
    const preview = await sound(dir, ["preview", "p", "--asset", "wind"]);
    assert.match(preview.out, /loop: seamless, seam ratio/u);
    assert.match(preview.out, /\|[ .:\-=+*#%@]{48}\|/u);
    await sound(dir, ["track", "p", "--id", "ambience", "--gain-db", "-6"]);
    const bed = await sound(dir, ["place", "p", "--asset", "wind", "--track", "ambience", "--at", "0", "--duration", "5", "--loop", "--fade-in", "0.5", "--fade-out", "1", "--id", "bed"]);
    assert.equal(bed.code, 0, bed.err);
    const impact = await sound(dir, ["place", "p", "--asset", "hit", "--track", "fx", "--at", "2.25", "--fade-out", "0.2", "--gain-db", "-3", "--id", "boom"]);
    assert.equal(impact.code, 0, impact.err);
    const timeline = await sound(dir, ["timeline", "p"]);
    assert.match(timeline.out, /ambience\s+\|\[/u);
    assert.match(timeline.out, /bed\s+ambience\s+0\.000\s+5\.000\s+5\.000/u);
    assert.match(timeline.out, /boom\s+fx\s+2\.250\s+3\.450\s+1\.200/u);

    const exported = await sound(dir, ["export", "p", "--out", "out/scene.wav"]);
    assert.equal(exported.code, 0, exported.err);
    const manifest = JSON.parse(await readFile(join(dir, "out/scene.timing.json"), "utf8"));
    const wav = decodeWavMono16(await readFile(join(dir, "out/scene.wav")));
    assert.equal(wav.samples.length, Math.ceil(5 * 48_000));
    assert.equal(manifest.wav.samples, wav.samples.length);
    const measured = measureLevels(wav.samples);
    assert.deepEqual(manifest.levels.measured, measured);
    assert.ok(Math.abs(manifest.levels.predicted.peakDbfs - measured.peakDbfs) <= 0.05);
    assert.ok(Math.abs(manifest.levels.predicted.rmsDbfs - measured.rmsDbfs) <= 0.05);
    const boom = manifest.clips.find((clip: { id: string }) => clip.id === "boom");
    assert.equal(boom.startSample, 2.25 * 48_000);
    assert.equal(boom.sampleCount, 1.2 * 48_000);
    assert.equal(boom.fadeOutSeconds, 0.2);
    // Silence before the boom's start only contains the bed; the fade-in starts from zero.
    assert.equal(wav.samples[0], 0);
    const bedClip = manifest.clips.find((clip: { id: string }) => clip.id === "bed");
    assert.equal(bedClip.loopRepeats, 2.5);
    assert.ok(boom.levels.measuredInMix.peakDbfs > bedClip.levels.measuredInMix.rmsDbfs - 40);
    assert.match(await readFile(join(dir, "out/scene.timeline.svg"), "utf8"), /<svg[\s\S]*bed[\s\S]*boom/u);
    assert.deepEqual(
      manifest.assets.map((asset: { id: string; provenance: { routeId: string; model: unknown } }) => [asset.id, asset.provenance.routeId, asset.provenance.model]),
      [["hit", "orvlet.procedural-dsp/1", null], ["wind", "orvlet.procedural-dsp/1", null]],
    );

    // Same bytes on a second export; reopen in a fresh call and verify against the manifest.
    const again = await sound(dir, ["export", "p", "--out", "out/second.wav"]);
    assert.equal(again.code, 0);
    assert.equal(manifest.wav.sha256, JSON.parse(await readFile(join(dir, "out/second.timing.json"), "utf8")).wav.sha256);
    const verified = await sound(dir, ["verify", "p", "--export", "out/scene.wav"]);
    assert.equal(verified.code, 0, verified.err + verified.out);
    assert.match(verified.out, /reproduces/u);

    // Altered asset bytes are caught on reopen and never mixed.
    const assetPath = join(dir, "p", "assets", "hit.wav");
    await chmod(assetPath, 0o644);
    const bytes = await readFile(assetPath);
    bytes[200] = (bytes[200] ?? 0) ^ 0x55;
    await writeFile(assetPath, bytes);
    const tampered = await sound(dir, ["verify", "p"]);
    assert.equal(tampered.code, 1);
    assert.match(tampered.err, /does not match its recorded SHA-256/u);
    assert.equal((await sound(dir, ["export", "p", "--out", "out/third.wav"])).code, 1);
  });
});

test("unsupported routes, kinds, controls and timeline overruns are refused without files or jobs", async () => {
  await withDir(async (dir) => {
    await sound(dir, ["new", "p", "--name", "Refusals"]);
    const cases: Array<[string[], RegExp]> = [
      [["generate", "p", "--route", "local-model:stable-audio-open", "--kind", "impact", "--duration", "1"], /Unsupported local effect model "stable-audio-open".*Nothing was generated or substituted/u],
      [["generate", "p", "--kind", "laser", "--duration", "1"], /Unknown sound kind "laser"/u],
      [["generate", "p", "--kind", "impact", "--duration", "1", "--loop"], /effect and has no seamless loop/u],
      [["generate", "p", "--kind", "rain", "--duration", "1"], /pass --loop/u],
      [["generate", "p", "--kind", "click", "--duration", "99"], /Duration must be/u],
    ];
    for (const [argv, pattern] of cases) {
      const result = await sound(dir, argv);
      assert.equal(result.code, 1, argv.join(" "));
      assert.match(result.err, pattern);
    }
    const state = await project(dir);
    assert.deepEqual([state.assets, state.jobs], [[], []]);
    await sound(dir, ["generate", "p", "--kind", "click", "--duration", "0.5", "--id", "tick"]);
    const rules: Array<[string[], RegExp]> = [
      [["place", "p", "--asset", "tick", "--track", "t", "--at", "0", "--duration", "2"], /No stretching or padding/u],
      [["place", "p", "--asset", "tick", "--track", "t", "--at", "0", "--loop", "--duration", "2"], /not loopable/u],
      [["place", "p", "--asset", "tick", "--track", "t", "--at", "0", "--fade-in", "0.4", "--fade-out", "0.4"], /exceeds its duration/u],
      [["place", "p", "--asset", "missing", "--track", "t", "--at", "0"], /No asset "missing"/u],
    ];
    for (const [argv, pattern] of rules) {
      const result = await sound(dir, argv);
      assert.equal(result.code, 1, argv.join(" "));
      assert.match(result.err, pattern);
    }
    assert.deepEqual((await project(dir)).clips, []);
    const routes = await sound(dir, ["routes", "--json"]);
    // procedural, learned local model, external endpoint, media tool routes (row 1565, specs/media-tool-routes.md), other local models.
    assert.deepEqual(JSON.parse(routes.out).map((route: { status: string }) => route.status), ["supported", "requires-selection", "requires-selection", "requires-selection", "rejected"]);
    // Clipping is refused by default and counted when allowed.
    await sound(dir, ["place", "p", "--asset", "tick", "--track", "a", "--at", "0", "--gain-db", "24", "--id", "c1"]);
    const clipped = await sound(dir, ["export", "p", "--out", "loud.wav"]);
    assert.equal(clipped.code, 1);
    assert.match(clipped.err, /exceeds full scale/u);
    const allowed = await sound(dir, ["export", "p", "--out", "loud.wav", "--allow-clip"]);
    assert.equal(allowed.code, 0);
    assert.ok(JSON.parse(await readFile(join(dir, "loud.timing.json"), "utf8")).levels.clippedSamples > 0);
  });
});

test("place --target-lufs matches a quiet asset to a loudness, and refuses unsafe or ambiguous requests", async () => {
  await withDir(async (dir) => {
    await sound(dir, ["new", "p", "--name", "Level"]);
    await sound(dir, ["generate", "p", "--kind", "impact", "--duration", "1", "--seed", "3", "--id", "hit"]);
    const asset = (await project(dir)).assets.find((a: { id: string }) => a.id === "hit");
    const lufs = asset.integratedLufs as number;
    const ok = await sound(dir, ["place", "p", "--asset", "hit", "--track", "fx", "--at", "0", "--target-lufs", String(lufs - 6), "--id", "c1"]);
    assert.equal(ok.code, 0, ok.err);
    assert.equal((await project(dir)).clips[0].gainDb, -6);
    const both = await sound(dir, ["place", "p", "--asset", "hit", "--track", "fx", "--at", "2", "--target-lufs", "-30", "--gain-db", "1", "--id", "c2"]);
    assert.equal(both.code, 1);
    assert.match(both.err, /cannot be combined/u);
    const hot = await sound(dir, ["place", "p", "--asset", "hit", "--track", "fx", "--at", "2", "--target-lufs", "-0.5", "--id", "c3"]);
    assert.equal(hot.code, 1);
    assert.match(hot.err, /limit -1 dBFS|outside -60/u);
    const range = await sound(dir, ["place", "p", "--asset", "hit", "--track", "fx", "--at", "2", "--target-lufs", "5", "--id", "c4"]);
    assert.equal(range.code, 1);
    assert.match(range.err, /between -70 and 0/u);
    assert.deepEqual((await project(dir)).clips.map((c: { id: string }) => c.id), ["c1"]);
  });
});

interface Seen { capabilities: number; generates: Array<{ body: unknown; auth: string | undefined }> }

async function endpoint(handler: (request: IncomingMessage, response: ServerResponse, seen: Seen) => void, capabilities: Record<string, unknown> = {}): Promise<{ url: string; seen: Seen; close: () => Promise<void> }> {
  const seen: Seen = { capabilities: 0, generates: [] };
  const server: Server = createServer((request, response) => {
    if (request.url === "/v1/capabilities") {
      seen.capabilities += 1;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ contract: "orvlet.sound-effects/1", maxDurationSeconds: 10, loop: false, sampleRate: 48_000, costPerSecondUsd: 0.01, billingScope: "per generated second, test endpoint", ...capabilities }));
      return;
    }
    handler(request, response, seen);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => { let text = ""; request.on("data", (chunk) => { text += chunk; }); request.on("end", () => resolve(text)); });
}

function wavOf(seconds: number, options: { channels?: number } = {}): Buffer {
  const samples = Float32Array.from({ length: Math.round(seconds * 48_000) }, (_v, index) => Math.sin(index / 20) * 0.4);
  const wav = Buffer.from(encodeWavMono16(quantize16(samples).pcm, 48_000));
  if (options.channels) wav.writeUInt16LE(options.channels, 22);
  return wav;
}

const external = ["generate", "p", "--prompt", "door slam in a hallway", "--duration", "1", "--accept-upload", "--max-cost-usd", "0.05"];

test("external contract: success keeps provenance, billing scope and the exact file", async () => {
  await withDir(async (dir) => {
    await sound(dir, ["new", "p", "--name", "External"]);
    const wav = wavOf(1);
    const server = await endpoint(async (request, response, seen) => {
      seen.generates.push({ body: JSON.parse(await readBody(request)), auth: request.headers.authorization });
      response.setHeader("content-type", "audio/wav");
      response.setHeader("x-cost-usd", "0.01");
      response.setHeader("x-request-id", "req-1");
      response.end(wav);
    });
    try {
      const result = await sound(dir, [...external, "--endpoint", server.url, "--kind", "slam", "--id", "slam", "--api-key-env", "TEST_SOUND_KEY"], { env: { TEST_SOUND_KEY: "test-token-value" } });
      assert.equal(result.code, 0, result.err);
      assert.deepEqual(server.seen.generates, [{ body: { prompt: "door slam in a hallway", durationSeconds: 1, loop: false }, auth: "Bearer test-token-value" }]);
      const state = await project(dir);
      assert.equal(state.assets[0].sha256, (await import("node:crypto")).createHash("sha256").update(wav).digest("hex"));
      assert.deepEqual(state.jobs[0].billing, { scope: "per generated second, test endpoint", estimatedCostUsd: 0.01, chargedCostUsd: 0.01, uploadedBytes: state.jobs[0].billing.uploadedBytes });
      assert.equal(state.assets[0].provenance.providerHost, new URL(server.url).host);
      assert.doesNotMatch(JSON.stringify(state), /test-token-value/u);
      assert.equal(state.assets[0].loopable, false);
    } finally {
      await server.close();
    }
  });
});

test("external contract: capability and budget refusals upload nothing; failures and cancel leave no clip", async () => {
  await withDir(async (dir) => {
    await sound(dir, ["new", "p", "--name", "External refusals"]);
    const wav = wavOf(1);
    let mode: "ok" | "500" | "html" | "stereo" | "slow" = "500";
    const server = await endpoint(async (request, response, seen) => {
      seen.generates.push({ body: JSON.parse(await readBody(request)), auth: undefined });
      if (mode === "500") { response.statusCode = 500; response.end("boom"); return; }
      if (mode === "html") { response.setHeader("content-type", "text/html"); response.end("<p>no</p>"); return; }
      if (mode === "stereo") { response.setHeader("content-type", "audio/wav"); response.end(wavOf(1, { channels: 2 })); return; }
      if (mode === "slow") { setTimeout(() => { response.setHeader("content-type", "audio/wav"); response.end(wav); }, 3000).unref(); return; }
      response.setHeader("content-type", "audio/wav");
      response.end(wav);
    });
    try {
      const base = [...external, "--endpoint", server.url];
      const loop = await sound(dir, [...base, "--loop"]);
      assert.equal(loop.code, 1);
      assert.match(loop.err, /declares no loop control/u);
      const long = await sound(dir, ["generate", "p", "--endpoint", server.url, "--prompt", "x", "--duration", "11", "--accept-upload", "--max-cost-usd", "5"]);
      assert.match(long.err, /declared maximum is 10 s/u);
      const poor = await sound(dir, ["generate", "p", "--endpoint", server.url, "--prompt", "x", "--duration", "5", "--accept-upload", "--max-cost-usd", "0.01"]);
      assert.match(poor.err, /exceeds --max-cost-usd/u);
      const noConsent = await sound(dir, ["generate", "p", "--endpoint", server.url, "--prompt", "x", "--duration", "1", "--max-cost-usd", "1"]);
      assert.match(noConsent.err, /--accept-upload/u);
      const plain = await sound(dir, [...external, "--endpoint", "http://example.com"]);
      assert.match(plain.err, /https:/u);
      assert.equal(server.seen.generates.length, 0, "no refused request reached the provider");
      assert.deepEqual((await project(dir)).jobs, []);

      for (const [name, pattern] of [["500", /HTTP 500/u], ["html", /not audio\/wav/u], ["stereo", /mono/u]] as const) {
        mode = name;
        const result = await sound(dir, [...base, "--id", `try-${name}`]);
        assert.equal(result.code, 1, name);
        assert.match(result.err, pattern);
      }
      const failed = await project(dir);
      assert.deepEqual(failed.jobs.map((job: { state: string }) => job.state), ["failed", "failed", "failed"]);
      assert.deepEqual(failed.assets, []);
      assert.deepEqual(failed.clips, []);

      mode = "slow";
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("cancel")), 250).unref();
      const canceled = await sound(dir, [...base, "--id", "late"], { signal: controller.signal });
      assert.equal(canceled.code, 130);
      const after = await project(dir);
      assert.equal(after.jobs.at(-1).state, "canceled");
      assert.equal(after.jobs.at(-1).billing.chargedCostUsd, null);
      assert.match(after.jobs.at(-1).billing.note, /may already have started billing/u);
      assert.deepEqual(after.assets, []);
      assert.equal((await sound(dir, ["place", "p", "--asset", "late", "--track", "t", "--at", "0"])).code, 1);
    } finally {
      await server.close();
    }
  });
});

test("sound is a light command", () => {
  assert.equal(isLightCommandInvocation(["sound", "routes"]), true);
});

test("unsafe ids and negative starts are refused before anything is written", async () => {
  await withDir(async (dir) => {
    assert.equal((await sound(dir, ["new", "p", "--name", "Unsafe"])).code, 0);
    const before = await readFile(join(dir, "p", "sound-project.json"), "utf8");
    const traversal = await sound(dir, ["generate", "p", "--kind", "impact", "--duration", "1", "--id", "../../evil"]);
    assert.notEqual(traversal.code, 0);
    assert.match(traversal.err, /--id must match/u);
    await assert.rejects(readFile(join(dir, "..", "evil.wav")));
    assert.equal(await readFile(join(dir, "p", "sound-project.json"), "utf8"), before);
    assert.equal((await sound(dir, ["generate", "p", "--kind", "impact", "--duration", "1", "--id", "a"])).code, 0);
    const afterGenerate = await readFile(join(dir, "p", "sound-project.json"), "utf8");
    const negative = await sound(dir, ["place", "p", "--asset", "a", "--track", "t", "--at", "-1"]);
    assert.equal(negative.code, 1);
    assert.match(negative.err, /--at must be 0 or later/u);
    const badClip = await sound(dir, ["place", "p", "--asset", "a", "--track", "t", "--at", "0", "--id", "../x"]);
    assert.notEqual(badClip.code, 0);
    assert.equal(await readFile(join(dir, "p", "sound-project.json"), "utf8"), afterGenerate);
    assert.equal((await sound(dir, ["place", "p", "--asset", "a", "--track", "t", "--at", "0"])).code, 0, "project still loads");
  });
});
