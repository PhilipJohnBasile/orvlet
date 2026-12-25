// Local speech output guards (specs/local-speech-output-guards-row-2024.md): the pure decision
// table, delivery-control allowlist, and the service loop against a stub `orvlet speech` that copies
// the real ffmpeg fixtures as its render. Proves redraw reasons, stop, report fields, and both hard
// bounds without a model.
// Run with: pnpm exec tsx --test packages/services/test/speechOutputGuard.row2024.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyDeliveryControls,
  evaluateSpeechTake,
  expectedSpeechSeconds,
  resolveSpeechOutputGuardSettings,
  type SpeechAudioAnalysis,
} from "../src/local-speech/speechOutputGuard.js";
import { createLocalSpeechService } from "../src/local-speech/localSpeechService.js";

const FIXTURES = join(import.meta.dirname, "fixtures", "speech-guard-row2024");
const fixture = (name: string) => join(FIXTURES, name);

const STUB = `
const fs = require("fs");
const a = process.argv.slice(2);
const get = (k) => a[a.indexOf(k) + 1];
const counter = process.env.STUB_COUNTER;
const index = Number(fs.existsSync(counter) ? fs.readFileSync(counter, "utf8") : "0");
fs.writeFileSync(counter, String(index + 1));
const files = JSON.parse(process.env.STUB_FILES);
const source = files[Math.min(index, files.length - 1)];
fs.copyFileSync(source, get("--out"));
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ args: a }) + "\\n");
const seconds = (fs.statSync(source).size - 44) / 2 / 24000;
process.stdout.write(JSON.stringify({ event: "done", route: "kokoro", sampleRate: 24000, seconds }) + "\\n");
`;

function analysisOf(overrides: Partial<SpeechAudioAnalysis> = {}): SpeechAudioAnalysis {
  return {
    durationSeconds: 2,
    voicedSeconds: 2,
    rmsDbfs: -31,
    trailingSilenceSeconds: 0,
    longestSilenceSeconds: 0,
    medianPitchHz: 220,
    startPitchHz: 220,
    endPitchHz: 220,
    pitchJumpSemitones: 0,
    ...overrides,
  };
}

test("row 2024: delivery controls keep only the allowlist and report the rest", () => {
  const result = applyDeliveryControls("Welcome [whispers] to the guard [laughs] test, [1] and code [Loud Voice] .", ["whispers", "loud voice"]);
  assert.equal(result.spokenText, "Welcome [whispers] to the guard test, [1] and code [loud voice].");
  assert.deepEqual(result.droppedControls, ["laughs"]);
  assert.deepEqual(result.allowedControls, ["whispers", "loud voice"]);
  assert.equal(applyDeliveryControls("[laughs] [sighs]", []).spokenText, "");
  assert.equal(applyDeliveryControls("Use [1] literally.", []).spokenText, "Use [1] literally.");
});

test("row 2024: expected duration follows words and punctuation", () => {
  const short = expectedSpeechSeconds("One two.");
  const long = expectedSpeechSeconds("One two three four five six seven eight.");
  assert.ok(long > short);
  assert.equal(expectedSpeechSeconds(""), 0.4);
  assert.ok(expectedSpeechSeconds("Wait, stop. Now!") > expectedSpeechSeconds("Wait stop now"));
  assert.equal(expectedSpeechSeconds("Hello [whispers] world."), expectedSpeechSeconds("Hello world."));
});

test("row 2024: decision precedence is stop, ended-in-silence, short, pitch, accept", () => {
  const settings = resolveSpeechOutputGuardSettings({ silenceMs: 300, shortReplyRatio: 0.5, pitchJumpSemitones: 6 });
  const decide = (analysis: SpeechAudioAnalysis) => evaluateSpeechTake({ analysis, expectedSeconds: 2, settings });
  assert.deepEqual(decide(analysisOf({ voicedSeconds: 0, rmsDbfs: -120, trailingSilenceSeconds: 2 })), { decision: "stop", reason: "silent-take" });
  assert.deepEqual(decide(analysisOf({ voicedSeconds: 0.5, trailingSilenceSeconds: 0.8 })), { decision: "redraw", reason: "ended-in-silence" });
  assert.deepEqual(decide(analysisOf({ voicedSeconds: 0.5, pitchJumpSemitones: 12 })), { decision: "redraw", reason: "short-reply" });
  assert.deepEqual(decide(analysisOf({ pitchJumpSemitones: 12 })), { decision: "redraw", reason: "pitch-register-jump" });
  assert.deepEqual(decide(analysisOf({ pitchJumpSemitones: 5.9 })), { decision: "accept", reason: "clear" });
});

async function setup(files: string[]) {
  const root = await mkdtemp(join(tmpdir(), "speech-guard-"));
  const stub = join(root, "stub.cjs");
  await writeFile(stub, STUB);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    STUB_LOG: join(root, "stub.log"),
    STUB_COUNTER: join(root, "counter"),
    STUB_FILES: JSON.stringify(files),
  };
  await writeFile(env.STUB_LOG!, "");
  const service = createLocalSpeechService({
    program: () => ({ file: process.execPath, args: [stub], env: {} }),
    dataRoot: () => root,
    baseEnv: () => env,
  });
  const config = {
    python: "/stub/python",
    kokoroModelPath: join(root, "kokoro"),
    outputGuards: { allowedControls: [] as string[] },
  };
  const calls = async () => (await readFile(env.STUB_LOG!, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { args: string[] });
  const textSent = (call: { args: string[] }) => call.args[call.args.indexOf("--text") + 1];
  return { root, service, config, env, calls, textSent };
}

test("row 2024: a short take is redrawn; only allowlisted controls reach the model", async () => {
  const { root, service, config, calls, textSent } = await setup([fixture("short-220hz-0.4s.wav"), fixture("clear-tone-220hz-2s.wav")]);
  try {
    const result = await service.synthesize(
      { ...config, outputGuards: { ...config.outputGuards, allowedControls: ["whispers"] } },
      { route: "kokoro", text: "Welcome [whispers] to the guard [laughs] test, everyone.", voice: "af_heart" },
      new AbortController().signal,
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.guard?.redraws, 1);
    assert.deepEqual(result.guard?.attempts.map((attempt) => attempt.reason), ["short-reply", "clear"]);
    assert.deepEqual(result.guard?.droppedControls, ["laughs"]);
    assert.deepEqual(result.guard?.allowedControls, ["whispers"]);
    const rendered = await calls();
    assert.equal(rendered.length, 2);
    assert.equal(textSent(rendered[0]!), "Welcome [whispers] to the guard test, everyone.");
    assert.equal(textSent(rendered[1]!), "Welcome [whispers] to the guard test, everyone.");
    assert.equal(Buffer.from(result.audio).equals(await readFile(fixture("clear-tone-220hz-2s.wav"))), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("row 2024: a silent take is stopped with no audio and a reported reason", async () => {
  const { root, service, config, calls } = await setup([fixture("silent-1.5s.wav")]);
  try {
    const result = await service.synthesize(config, { route: "kokoro", text: "This is a reply that should have been spoken.", voice: "af_heart" }, new AbortController().signal);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "speech-guard-stopped");
    assert.match(result.message, /silent/);
    assert.equal(result.guard?.stopped, true);
    assert.deepEqual(result.guard?.attempts.map((attempt) => attempt.reason), ["silent-take"]);
    assert.equal((await calls()).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("row 2024: maxRedraws is a hard bound and the last take is accepted with its reason", async () => {
  const { root, service, config, calls } = await setup([fixture("short-220hz-0.4s.wav")]);
  try {
    const result = await service.synthesize(
      { ...config, outputGuards: { ...config.outputGuards, maxRedraws: 1 } },
      { route: "kokoro", text: "This is a reply that is much longer than the half-second take.", voice: "af_heart" },
      new AbortController().signal,
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.guard?.redraws, 1);
    assert.equal(result.guard?.attempts.length, 2);
    assert.equal(result.guard?.attempts[1]?.reason, "short-reply");
    assert.equal(result.guard?.attempts[1]?.bound, "max-redraws");
    assert.equal((await calls()).length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("row 2024: the time budget stops redraws even when the count is left", async () => {
  const { root, config, calls } = await setup([fixture("short-220hz-0.4s.wav")]);
  try {
    const times = [0, 6_000];
    const timed = createLocalSpeechService({
      program: () => ({ file: process.execPath, args: [join(root, "stub.cjs")], env: {} }),
      dataRoot: () => root,
      baseEnv: () => ({ PATH: process.env.PATH, HOME: root, STUB_LOG: process.env.STUB_LOG ?? join(root, "stub.log"), STUB_COUNTER: join(root, "counter-2"), STUB_FILES: JSON.stringify([fixture("short-220hz-0.4s.wav")]) }),
      now: () => times.shift() ?? 6_000,
    });
    const result = await timed.synthesize(
      { ...config, outputGuards: { ...config.outputGuards, redrawBudgetMs: 5_000, maxRedraws: 5 } },
      { route: "kokoro", text: "This is a reply that is much longer than the half-second take.", voice: "af_heart" },
      new AbortController().signal,
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.guard?.attempts.length, 1);
    assert.equal(result.guard?.redraws, 0);
    assert.equal(result.guard?.attempts[0]?.bound, "time-budget");
    assert.equal((await calls()).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("row 2024: a register jump against the previous accepted take of the same voice is redrawn", async () => {
  const { root, service, config, env, calls } = await setup([fixture("clear-tone-220hz-2s.wav")]);
  try {
    const first = await service.synthesize(config, { route: "kokoro", text: "This is a short sentence.", voice: "af_heart" }, new AbortController().signal);
    assert.equal(first.ok, true);
    env.STUB_FILES = JSON.stringify([fixture("high-tone-440hz-2s.wav"), fixture("clear-tone-220hz-2s.wav")]);
    await writeFile(join(root, "counter"), "0");
    const second = await service.synthesize(config, { route: "kokoro", text: "This is a short sentence.", voice: "af_heart" }, new AbortController().signal);
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.deepEqual(second.guard?.attempts.map((attempt) => attempt.reason), ["pitch-register-jump", "clear"]);
    assert.ok((second.guard?.attempts[0]?.pitchJumpSemitones ?? 0) >= 6);
    assert.equal((await calls()).length, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("row 2024: guards off keeps one render and the text exactly as before", async () => {
  const { root, service, config, calls, textSent } = await setup([fixture("short-220hz-0.4s.wav")]);
  delete (config as { outputGuards?: unknown }).outputGuards;
  try {
    const result = await service.synthesize(config, { route: "kokoro", text: "Keep [laughs] this text.", voice: "af_heart" }, new AbortController().signal);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.guard, undefined);
    const rendered = await calls();
    assert.equal(rendered.length, 1);
    assert.equal(textSent(rendered[0]!), "Keep [laughs] this text.");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("row 2024: a reply that is only controls fails before any process starts", async () => {
  const { root, service, config, calls } = await setup([fixture("clear-tone-220hz-2s.wav")]);
  try {
    const result = await service.synthesize(config, { route: "kokoro", text: "[laughs] [sighs]", voice: "af_heart" }, new AbortController().signal);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "speech-text-empty");
    assert.equal((await calls()).length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("row 2024: a WAV the guard cannot decode is a reported failure, not a crash", async () => {
  const root = await mkdtemp(join(tmpdir(), "speech-guard-bad-"));
  try {
    const bad = join(root, "bad.wav");
    await writeFile(bad, "not a wav");
    const stub = join(root, "stub.cjs");
    await writeFile(stub, STUB);
    const env = { PATH: process.env.PATH, HOME: root, STUB_LOG: join(root, "log"), STUB_COUNTER: join(root, "counter"), STUB_FILES: JSON.stringify([bad]) };
    await writeFile(env.STUB_LOG, "");
    const service = createLocalSpeechService({ program: () => ({ file: process.execPath, args: [stub], env: {} }), dataRoot: () => root, baseEnv: () => env });
    const result = await service.synthesize(
      { python: "/stub/python", kokoroModelPath: root, outputGuards: {} },
      { route: "kokoro", text: "A reply.", voice: "af_heart" },
      new AbortController().signal,
    );
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "wav-unreadable");
    assert.ok(result.guard);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
