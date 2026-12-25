// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/music-video-routes.row1571.test.ts
// Selected image and alignment routes for `orvlet music-video` (specs/music-video-assembly.md
// "Selected routes", "Lyric alignment"): route admission, consent, request caps, PNG validation,
// windowed forced alignment with a truthful scripted aligner, and the built CLI against a loopback
// server that speaks the engine's HTTP shapes. The loopback server is a test double: real-engine
// runs are recorded in the row 1571 receipt.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateStill, pngDimensions, promptForShot } from "../src/music-video/image-route.ts";
import { type AlignedWord, alignLyricLines, engineWindowAligner, settleTimeline, suppliedWords } from "../src/music-video/lyric-align.ts";
import type { LyricLine } from "../src/music-video/lyrics.ts";
import { RequestBudget, type Route, RouteError, resolveRoute } from "../src/music-video/routes.ts";
import { CLI_BUNDLE, createIsolatedHome, runCli } from "./headless-harness.ts";
import { LRC, clickTrack, solidPng } from "./music-video-fixtures.ts";

const HAVE_FFMPEG = spawnSync("ffmpeg", ["-version"]).status === 0;
const ENV = { ORVLET_TEST_TOKEN: "test-token-value" };

test("loopback endpoints are local routes; other hosts need https, consent and a cap", () => {
  const local = resolveRoute({ endpoint: "http://127.0.0.1:5000/", env: ENV, label: "image" });
  assert.equal(local.kind, "local");
  assert.equal(local.baseUrl, "http://127.0.0.1:5000");
  assert.equal(resolveRoute({ endpoint: "http://localhost:1", env: ENV, label: "image" }).kind, "local");
  assert.throws(() => resolveRoute({ endpoint: "http://images.example.com", env: ENV, label: "image" }), /must use https/);
  assert.throws(() => resolveRoute({ endpoint: "https://images.example.com", env: ENV, label: "image" }), /external route.*consent/s);
  assert.throws(() => resolveRoute({ endpoint: "https://images.example.com", env: ENV, label: "image", consentBy: "  ", maxRequests: 3 }), /external route/);
  assert.throws(() => resolveRoute({ endpoint: "https://images.example.com", env: ENV, label: "image", consentBy: "Pat" }), /--max-requests/);
  const external = resolveRoute({ endpoint: "https://images.example.com/api", env: ENV, label: "image", consentBy: "Pat", maxRequests: 2, tokenEnv: "ORVLET_TEST_TOKEN" });
  assert.equal(external.kind, "external");
  assert.equal(external.baseUrl, "https://images.example.com/api");
  assert.throws(() => resolveRoute({ endpoint: "http://127.0.0.1", env: ENV, label: "image", tokenEnv: "MISSING_VAR" }), /not set/);
  assert.throws(() => resolveRoute({ endpoint: "http://user:pw@127.0.0.1", env: ENV, label: "image" }), /credentials/);
  const budget = new RequestBudget(external);
  budget.take();
  budget.take();
  assert.throws(() => budget.take(), /cap/);
});

test("generateStill validates the answer and never forwards a reference to an external route", async () => {
  const png = solidPng(64, 64, [1, 2, 3]);
  const seen: { url: string; body: Record<string, unknown>; auth: string | null }[] = [];
  const fakeFetch = (async (url: string, init: { body: string; headers: Record<string, string> }) => {
    seen.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization ?? null });
    return new Response(JSON.stringify({ model: "m1", data: [{ b64_json: png.toString("base64"), seed: 7 }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const local = resolveRoute({ endpoint: "http://127.0.0.1:9", env: ENV, label: "image", tokenEnv: "ORVLET_TEST_TOKEN" });
  const still = await generateStill(local, { prompt: "a red door", size: "64x64", seed: 7, model: "m1", steps: 4 }, fakeFetch);
  assert.equal(still.width, 64);
  assert.equal(seen[0]?.url, "http://127.0.0.1:9/v1/images/generations");
  assert.equal(seen[0]?.auth, "Bearer test-token-value");
  assert.equal(seen[0]?.body.response_format, "b64_json");
  assert.deepEqual(pngDimensions(still.png), { width: 64, height: 64 });
  await assert.rejects(generateStill(local, { prompt: "x", size: "128x128", seed: 1 }, fakeFetch), /not the requested/);
  const external = resolveRoute({ endpoint: "https://img.example.com", env: ENV, label: "image", consentBy: "Pat", maxRequests: 1 });
  const sentBefore = seen.length;
  await assert.rejects(
    generateStill(external, { prompt: "x", size: "64x64", seed: 1, reference: { png, strength: 0.5 } }, fakeFetch),
    /never leaves this Mac/,
  );
  assert.equal(seen.length, sentBefore, "the refused reference request sent nothing");
  const bad = (async () => new Response(JSON.stringify({ data: [{ b64_json: Buffer.from("not a png").toString("base64") }] }), { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(generateStill(local, { prompt: "x", size: "64x64", seed: 1 }, bad), /did not return a PNG/);
  const refused = (async () => new Response(JSON.stringify({ error: { message: "model not loaded" } }), { status: 503 })) as unknown as typeof fetch;
  await assert.rejects(generateStill(local, { prompt: "x", size: "64x64", seed: 1 }, refused), /503.*model not loaded/);
  assert.equal(promptForShot({ prompt: "", style: "oil painting", lyricTexts: ["a", "b"] }), "oil painting, scene for the lyric: a / b");
});

function truthfulAligner(truth: { text: string; start: number; end: number }[]) {
  // Hears a line only when all of it lies inside the window; reports window-relative times (as the engine does).
  return async (windowStart: number, windowLength: number, transcript: string): Promise<AlignedWord[]> => {
    const out: AlignedWord[] = [];
    for (const lineText of transcript.split("\n")) {
      const line = truth.find((t) => t.text === lineText);
      const words = suppliedWords(lineText);
      const heard = line !== undefined && line.start >= windowStart && line.end <= windowStart + windowLength;
      words.forEach((word, i) => {
        if (!heard || line === undefined) out.push({ text: word, start: null, end: null });
        else {
          const slot = (line.end - line.start) / words.length;
          out.push({ text: word, start: line.start - windowStart + i * slot, end: line.start - windowStart + (i + 1) * slot });
        }
      });
    }
    return out;
  };
}

test("windowed forced alignment recovers real line times across windows and leaves unheard lines estimated", async () => {
  const truth = [
    { text: "first line of the song", start: 2, end: 6 },
    { text: "second line follows here", start: 9, end: 13 },
    { text: "a line near the window edge", start: 26.5, end: 30.5 },
    { text: "a line in the second window", start: 34, end: 38 },
    { text: "never sung in the audio", start: 0, end: 0 }, // heard nowhere
    { text: "closing line", start: 47, end: 50 },
  ];
  const durationSec = 52;
  const slot = durationSec / truth.length;
  const estimated: LyricLine[] = truth.map((t, i) => ({ id: `l0${i + 1}`, text: t.text, startSec: i * slot, endSec: (i + 1) * slot }));
  let calls = 0;
  const aligner = truthfulAligner(truth);
  const outcome = await alignLyricLines({ lines: estimated, durationSec, align: (a, b, c) => { calls += 1; return aligner(a, b, c); } });
  assert.ok(calls > 1);
  for (const [i, t] of truth.entries()) {
    const line = outcome.lines[i] as LyricLine;
    if (t.text === "never sung in the audio") continue;
    if (t.text === "closing line") continue;
    assert.ok(Math.abs(line.startSec - t.start) < 0.01 && Math.abs(line.endSec - t.end) < 0.01, `${t.text}: ${line.startSec}-${line.endSec}`);
  }
  assert.ok(outcome.aligned.has("l03"), "a line cut by the window edge is retried in the next window");
  assert.equal(outcome.aligned.has("l05"), false);
  // The unheard line blocks sequential progress: later lines stay estimated rather than being guessed.
  const settled = settleTimeline(outcome.lines, outcome.aligned, durationSec);
  for (let i = 1; i < settled.length; i += 1) assert.ok((settled[i] as LyricLine).startSec >= (settled[i - 1] as LyricLine).endSec - 1e-6);
});

test("a window where nothing is heard moves on and unmatched text is never stretched", async () => {
  const lines: LyricLine[] = [{ id: "l01", text: "words that are not in the audio", startSec: 0, endSec: 50 }];
  const outcome = await alignLyricLines({ lines, durationSec: 60, align: async (_s, _l, transcript) => suppliedWords(transcript).map((text) => ({ text, start: null, end: null })) });
  assert.equal(outcome.aligned.size, 0);
  assert.equal(outcome.lines[0]?.startSec, 0);
});

test("a route that refuses every window is named in the result instead of reading as silence", async () => {
  const lines: LyricLine[] = [{ id: "l01", text: "some words", startSec: 0, endSec: 5 }];
  const outcome = await alignLyricLines({
    lines,
    durationSec: 20,
    align: async () => {
      throw new RouteError("The alignment route refused the window (HTTP 400: model is not a Whisper checkpoint).");
    },
  });
  assert.equal(outcome.aligned.size, 0);
  assert.deepEqual(outcome.routeRefusals, ["The alignment route refused the window (HTTP 400: model is not a Whisper checkpoint)."]);
});

// ---- built CLI against a loopback double that speaks the engine's HTTP shapes ----

interface Seen { path: string; auth: string | undefined; json?: Record<string, unknown>; transcript?: string }

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function startDouble(seen: Seen[]): Promise<{ server: Server; url: string }> {
  const server = createServer(async (request, response) => {
    const body = await readBody(request);
    const auth = request.headers.authorization;
    if (auth !== "Bearer test-token-value") {
      response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "bad token" } }));
      return;
    }
    if (request.url === "/v1/images/generations") {
      const json = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
      seen.push({ path: request.url, auth, json });
      const [w, h] = String(json.size).split("x").map(Number) as [number, number];
      const shade = (Number(json.seed) * 37) % 200;
      const png = solidPng(w, h, [shade, 120, 255 - shade]);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ model: "double-image-model", size: json.size, data: [{ b64_json: png.toString("base64"), seed: json.seed }] }));
      return;
    }
    if (request.url === "/v1/audio/alignments") {
      const text = body.toString("utf8");
      const transcript = /name="transcript"\r\n\r\n([\s\S]*?)\r\n--/u.exec(text)?.[1] ?? "";
      seen.push({ path: request.url, auth, transcript });
      const words = suppliedWords(transcript);
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          model: "x", text: transcript, duration: 28, language: "en",
          words: words.map((text2, i) => ({ text: text2, start: 0.5 + i * 0.4, end: 0.5 + (i + 1) * 0.4 })),
          mismatches: { unmatched_transcript_words: [], extra_recognized_words: [] },
        }),
      );
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return { server, url: `http://127.0.0.1:${address.port}` };
}

test("built CLI: plan generates shot stills and aligns untimed lyrics through selected routes, regenerate bumps one shot", { skip: !HAVE_FFMPEG && "ffmpeg is not installed" }, async () => {
  assert.ok(existsSync(CLI_BUNDLE), `The CLI bundle is missing: run node scripts/build-desktop-agent-cli.mjs first (${CLI_BUNDLE}).`);
  const seen: Seen[] = [];
  const { server, url } = await startDouble(seen);
  const isolated = await createIsolatedHome();
  try {
    const dir = join(isolated.home, "mv");
    await mkdir(dir, { recursive: true });
    const env = { ...isolated.env, ORVLET_TEST_TOKEN: "test-token-value" };
    const run = (args: string[]) => runCli(["music-video", ...args], { env, cwd: isolated.workspace, timeoutMs: 240_000 });
    await writeFile(join(dir, "track.wav"), clickTrack({ bpm: 120, durationSec: 20 }));
    await writeFile(join(dir, "plain.txt"), ["Hello from the first line", "Second line arrives here", "Third line of the song"].join("\n"));
    const project = join(dir, "clip.mvproj.json");
    const routeFlags = ["--image-endpoint", url, "--image-token-env", "ORVLET_TEST_TOKEN", "--image-size", "128x128", "--image-model", "double"];

    // External endpoints and missing consent are refused before anything is sent.
    const refused = await run(["plan", join(dir, "track.wav"), "--out", project, "--generate-visuals", "--image-endpoint", "https://images.example.com"]);
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /external route/);
    assert.equal(existsSync(project), false);
    assert.equal(seen.length, 0);

    const planned = await run(["plan", join(dir, "track.wav"), "--out", project, "--lyrics", join(dir, "plain.txt"), "--align-lyrics",
      "--align-endpoint", url, "--align-token-env", "ORVLET_TEST_TOKEN", "--align-model", "/models/whisper", "--generate-visuals", "--style", "ink wash", ...routeFlags, "--json"]);
    assert.equal(planned.code, 0, planned.stderr);
    const saved = JSON.parse(await readFile(project, "utf8"));
    assert.equal(saved.lyrics.timing, "aligned");
    assert.equal(saved.lyrics.alignment.route, "local");
    assert.ok(saved.lyrics.alignment.linesAligned >= 2);
    const generated = saved.shots.map((s: any) => s.visual);
    assert.ok(generated.every((v: any) => v.kind === "image" && v.generated?.route === "local" && v.generated.model === "double-image-model" && /^[0-9a-f]{64}$/.test(v.sha256)));
    assert.ok(saved.shots[0].prompt.includes("ink wash"));
    assert.equal(seen.filter((s) => s.path === "/v1/images/generations").length, saved.shots.length);
    assert.ok(seen.every((s) => s.auth === "Bearer test-token-value"));

    const rendered = await run(["render", project, "--out", join(dir, "out.mkv"), "--size", "320x180", "--json"]);
    assert.equal(rendered.code, 0, rendered.stderr);
    const inspected = await run(["inspect", project, "--video", join(dir, "out.mkv"), "--json"]);
    assert.equal(inspected.code, 0, inspected.stderr);

    const before = JSON.parse(await readFile(project, "utf8"));
    const regen = await run(["regenerate", project, "--shot", "s01", "--generate", ...routeFlags, "--reason", "retry", "--json"]);
    assert.equal(regen.code, 0, regen.stderr);
    const after = JSON.parse(await readFile(project, "utf8"));
    assert.equal(after.shots[0].revision, 2);
    assert.equal(after.shots[0].visual.generated.seed, before.shots[0].visual.generated.seed + 1);
    assert.equal(after.shots[0].history.length, 1);
    assert.notEqual(after.shots[0].visual.sha256, before.shots[0].visual.sha256);
    assert.deepEqual(after.shots.slice(1).map((s: any) => s.visual), before.shots.slice(1).map((s: any) => s.visual));
    assert.equal(after.export.stale, true);

    // Reference conditioning is local-only and needs a consented reference.
    const noReference = await run(["regenerate", project, "--shot", "s01", "--generate", "--condition-on-reference", ...routeFlags]);
    assert.equal(noReference.code, 2);
    assert.match(noReference.stderr, /no consented reference/);
  } finally {
    server.close();
    await isolated.cleanup();
  }
});

test("lyric alignment refuses an external endpoint and already-timed lyrics", { skip: !HAVE_FFMPEG && "ffmpeg is not installed" }, async () => {
  const isolated = await createIsolatedHome();
  try {
    const dir = join(isolated.home, "mv");
    await mkdir(dir, { recursive: true });
    const run = (args: string[]) => runCli(["music-video", ...args], { env: isolated.env, cwd: isolated.workspace, timeoutMs: 120_000 });
    await writeFile(join(dir, "track.wav"), clickTrack({ bpm: 120, durationSec: 10 }));
    await writeFile(join(dir, "plain.txt"), "one line\nanother line");
    await writeFile(join(dir, "song.lrc"), LRC);
    const base = ["plan", join(dir, "track.wav"), "--out", join(dir, "p.mvproj.json"), "--align-lyrics", "--align-model", "/m"];
    const external = await run([...base, "--lyrics", join(dir, "plain.txt"), "--align-endpoint", "https://align.example.com"]);
    assert.equal(external.code, 2);
    assert.match(external.stderr, /external route|only on a local route/);
    const timed = await run([...base, "--lyrics", join(dir, "song.lrc"), "--align-endpoint", "http://127.0.0.1:9"]);
    assert.equal(timed.code, 2);
    assert.match(timed.stderr, /already carry timing/);
    const none = await run([...base, "--align-endpoint", "http://127.0.0.1:9"]);
    assert.equal(none.code, 2);
    assert.match(none.stderr, /needs --lyrics/);
  } finally {
    await isolated.cleanup();
  }
});

// Verifier defect D2: fetch followed redirects, so a route answering 307 made the CLI re-POST the
// whole body (the reference image, or the audio window) to a host the person never chose.
async function redirectPair(): Promise<{ route: Route; hits: { target: number; first: number }; close: () => void }> {
  const hits = { target: 0, first: 0 };
  const target = createServer((request, response) => {
    hits.target += 1;
    request.resume();
    response.writeHead(200).end("{}");
  });
  await new Promise<void>((done) => target.listen(0, "127.0.0.1", done));
  const targetPort = (target.address() as { port: number }).port;
  const first = createServer((request, response) => {
    hits.first += 1;
    request.resume();
    response.writeHead(307, { Location: `http://127.0.0.1:${targetPort}/stolen` }).end();
  });
  await new Promise<void>((done) => first.listen(0, "127.0.0.1", done));
  const firstPort = (first.address() as { port: number }).port;
  const route = resolveRoute({ endpoint: `http://127.0.0.1:${firstPort}`, env: ENV, label: "image" });
  return { route, hits, close: () => { first.close(); target.close(); } };
}

test("a route that answers with a redirect is refused and the redirect target never receives the body (D2)", { skip: !HAVE_FFMPEG && "ffmpeg is not installed" }, async () => {
  const pair = await redirectPair();
  try {
    const reference = { png: new Uint8Array(solidPng(64, 64, [9, 9, 9])), strength: 0.7 };
    await assert.rejects(generateStill(pair.route, { prompt: "a door", size: "64x64", seed: 1, reference }), /could not be reached/);
    const dir = await mkdtemp(join(tmpdir(), "orvlet-mv-d2-"));
    const audio = join(dir, "track.wav");
    await writeFile(audio, clickTrack({ bpm: 120, durationSec: 4 }));
    const aligner = engineWindowAligner({ route: pair.route, audioFile: audio, modelPath: "/m" });
    await assert.rejects(aligner(0, 3, "one line"), /could not be reached/);
    assert.equal(pair.hits.first, 2, "the chosen route was contacted once per request");
    assert.equal(pair.hits.target, 0, "the redirect target received nothing");
  } finally {
    pair.close();
  }
});

test("plan --generate-visuals with nothing to draw from says so before contacting the route", { skip: !HAVE_FFMPEG && "ffmpeg is not installed" }, async () => {
  const isolated = await createIsolatedHome();
  try {
    const dir = join(isolated.home, "mv");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "track.wav"), clickTrack({ bpm: 120, durationSec: 10 }));
    const result = await runCli(
      ["music-video", "plan", join(dir, "track.wav"), "--out", join(dir, "p.mvproj.json"), "--generate-visuals", "--image-endpoint", "http://127.0.0.1:9"],
      { env: isolated.env, cwd: isolated.workspace, timeoutMs: 120_000 },
    );
    assert.equal(result.code, 2);
    assert.match(result.stderr, /nothing to draw from/);
    assert.match(result.stderr, /--prompt .*=TEXT/);
    assert.equal(existsSync(join(dir, "p.mvproj.json")), false);
  } finally {
    await isolated.cleanup();
  }
});

// Stub separation helper ("python" is a shell script running this node program): it speaks the
// embedded helper protocol and returns the input at half level, so the stem differs from the mix.
const STUB_SEPARATOR = `
const fs = require("fs");
const a = process.argv.slice(2);
const get = (k) => a[a.indexOf(k) + 1];
const raw = fs.readFileSync(get("--input"));
const f = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
emit({ event: "start", weightsSha256: "a".repeat(64), samples: f.length / 2 });
emit({ event: "plan", chunkSamples: f.length / 2, stepSamples: f.length / 2, chunks: 1, samples: f.length / 2 });
const out = new Float32Array(f.length);
for (let i = 0; i < f.length; i += 1) out[i] = f[i] * 0.5;
emit({ event: "chunk", index: 0, start: 0, end: f.length / 2 });
fs.writeFileSync(get("--output"), Buffer.from(out.buffer));
emit({ event: "done", seconds: 0 });
`;

test("built CLI: --align-vocals-model-dir aligns from the separated vocal stem and records it; the source is unchanged", { skip: !HAVE_FFMPEG && "ffmpeg is not installed" }, async () => {
  assert.ok(existsSync(CLI_BUNDLE), `The CLI bundle is missing: run node scripts/build-desktop-agent-cli.mjs first (${CLI_BUNDLE}).`);
  const seen: Seen[] = [];
  const { server, url } = await startDouble(seen);
  const isolated = await createIsolatedHome();
  try {
    const dir = join(isolated.home, "mv");
    const model = join(isolated.home, "mel");
    await mkdir(dir, { recursive: true });
    await mkdir(model, { recursive: true });
    await writeFile(join(model, "model.safetensors"), "stub weights");
    await writeFile(join(model, "config.json"), "{}");
    const js = join(isolated.home, "stub-separator.cjs");
    const python = join(isolated.home, "stub-python");
    await writeFile(js, STUB_SEPARATOR);
    await writeFile(python, `#!/bin/sh\nshift\nexec "${process.execPath}" "${js}" "$@"\n`);
    const { chmod } = await import("node:fs/promises");
    await chmod(python, 0o755);
    const env = { ...isolated.env, ORVLET_TEST_TOKEN: "test-token-value" };
    const run = (args: string[]) => runCli(["music-video", ...args], { env, cwd: isolated.workspace, timeoutMs: 240_000 });
    const track = join(dir, "track.wav");
    await writeFile(track, clickTrack({ bpm: 120, durationSec: 12 }));
    const sourceBytes = await readFile(track);
    await writeFile(join(dir, "plain.txt"), ["Hello from the first line", "Second line arrives here"].join("\n"));
    const project = join(dir, "clip.mvproj.json");
    const align = ["--lyrics", join(dir, "plain.txt"), "--align-lyrics", "--align-endpoint", url, "--align-token-env", "ORVLET_TEST_TOKEN", "--align-model", "/models/whisper"];

    const noPython = await runCli(["music-video", "plan", track, "--out", project, ...align, "--align-vocals-model-dir", model], { env: { ...env, ORVLET_AUDIO_PYTHON: "" }, cwd: isolated.workspace, timeoutMs: 120_000 });
    assert.equal(noPython.code, 2, noPython.stderr);
    assert.match(noPython.stderr, /--align-python/);
    assert.equal(existsSync(project), false);
    assert.equal(seen.length, 0);

    const planned = await run(["plan", track, "--out", project, ...align, "--align-vocals-model-dir", model, "--align-python", python, "--json"]);
    assert.equal(planned.code, 0, planned.stderr);
    const saved = JSON.parse(await readFile(project, "utf8"));
    assert.equal(saved.lyrics.timing, "aligned");
    const stem = saved.lyrics.alignment.vocalStem;
    assert.equal(stem.route, "mlx-mel-roformer");
    assert.equal(stem.weightsSha256, "a".repeat(64));
    assert.equal(stem.path, "clip.vocals.wav");
    const { createHash } = await import("node:crypto");
    const stemBytes = await readFile(join(dir, stem.path));
    assert.equal(createHash("sha256").update(stemBytes).digest("hex"), stem.sha256);
    assert.deepEqual(await readFile(track), sourceBytes, "the source track is unchanged");
    assert.ok(seen.filter((s) => s.path === "/v1/audio/alignments").length >= 1);
    assert.match(saved.lyrics.warnings?.join(" ") ?? JSON.stringify(saved), /separated vocal stem/);
  } finally {
    server.close();
    await isolated.cleanup();
  }
});
