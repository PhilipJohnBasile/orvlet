// specs/cli-voice.md, row 1358 real path: the stock built CLI in a private PTY, the real built voice
// helper fed `say` recordings through its hermetic test-audio input (never a microphone), the real
// Orvlet Engine started privately by the CLI with Whisper and Silero VAD from local folders, the real
// runtime and a scripted keyless loopback provider, all under the offline Seatbelt profile; a second
// CLI process checks the real microphone authorization without recording or prompting. Opt-in, because it needs the built helper and
// engine and the two local models:
//   ORVLET_TEST_ENGINE_EXECUTABLE=<orvlet-engine> ORVLET_TEST_WHISPER_CT2=<faster-whisper folder>
//   ORVLET_TEST_SILERO_VAD=<.mlmodelc> node --test apps/orvlet-cli/packages/cli/test/cli-voice-real-path-row1358.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const execute = promisify(execFile);
const repository = fileURLToPath(new URL("../../../../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/cli-voice-real-path-pty.py", import.meta.url));
const helper = join(repository, "packages/desktop/resources/voice/orvlet-voice");
const cli = join(repository, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const engine = process.env.ORVLET_TEST_ENGINE_EXECUTABLE ?? "";
const whisper = process.env.ORVLET_TEST_WHISPER_CT2 ?? "";
const vad = process.env.ORVLET_TEST_SILERO_VAD ?? "";
const ready = process.platform === "darwin" && [helper, cli, engine, whisper, vad, "/usr/bin/say"].every((path) => path && existsSync(path));

test("the stock CLI starts and steers tasks by voice through the real helper and a private Orvlet Engine", {
  skip: ready ? false : "needs macOS, the built voice helper and CLI, ORVLET_TEST_ENGINE_EXECUTABLE, ORVLET_TEST_WHISPER_CT2 and ORVLET_TEST_SILERO_VAD",
  timeout: 900_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1358-voice-"));
  const run = join(root, "run");
  try {
    const { stdout } = await execute("python3", [fixture, process.execPath, repository, run, helper, engine, whisper, vad], {
      timeout: 840_000,
      maxBuffer: 4_000_000,
    });
    const summary = JSON.parse(stdout.trim().split("\n").at(-1));
    const report = JSON.parse(await readFile(join(run, "report.json"), "utf8"));
    assert.equal(summary.passed, true, JSON.stringify({ error: report.error, cleanup: report.cleanup }));
    assert.deepEqual(report.checks.map((check) => check.name).slice(0, -2), [
      "every CLI process runs offline: outbound non-loopback connections and outside name lookups are refused",
      "voice is off until /voice on: no helper start",
      "/voice on persists the consent",
      "idle /voice send: Whisper's text is the prompt, sent once",
      "the CLI started its own Orvlet Engine for voice",
      "/voice send during a turn is admitted to that running turn (queued, like typed input) and reaches the model once, after its tool call, in the same conversation",
      "/voice puts the transcript in the draft for review; only the edited text is sent, on Enter",
      "a lost microphone sends no prompt and no partial text",
      "other input while listening cancels: nothing sent",
      "the helper only recorded and streamed (no recognizer, no permission request)",
      "every turn went to the selected default provider and model",
    ]);
    // The last check depends on this Mac's real microphone authorization, read without a prompt.
    assert.match(report.checks.at(-2).name, /^after restart, voice stays on/);
    assert.match(report.checks.at(-1).name, /^the live microphone was never opened/);
    assert.deepEqual(report.cleanup.engineLeftover, [], "the private engine ended with the CLI");
    assert.deepEqual(report.cleanup.signals, [], "the CLI exited normally");
  } finally {
    console.error(`Row 1358 real-path evidence: ${run}`);
  }
});
