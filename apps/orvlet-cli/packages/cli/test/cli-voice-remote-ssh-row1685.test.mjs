// specs/cli-voice.md, "Remote dictation with this Mac's microphone" (row 1685) over real SSH: the
// stock built CLI runs `orvlet voice serve --ssh` in a private PTY with the real /usr/bin/ssh and a
// user-mode /usr/sbin/sshd on a loopback port (no root, no System Settings, disposable keys, HOMEs
// and config); the Mac side records from the real built voice helper fed a `say` recording through
// its hermetic test-audio input and transcribes with the real Orvlet Engine (Silero VAD + Whisper).
// Opt-in, because it needs the built helper and engine and the two local models:
//   ORVLET_TEST_ENGINE_EXECUTABLE=<orvlet-engine> ORVLET_TEST_WHISPER=<whisper folder>
//   ORVLET_TEST_SILERO_VAD=<.mlmodelc> node --test apps/orvlet-cli/packages/cli/test/cli-voice-remote-ssh-row1685.test.mjs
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
const fixture = fileURLToPath(new URL("./fixtures/cli-voice-remote-ssh-row1685-pty.py", import.meta.url));
const helper = join(repository, "packages/desktop/resources/voice/orvlet-voice");
const cli = join(repository, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const engine = process.env.ORVLET_TEST_ENGINE_EXECUTABLE ?? "";
const whisper = process.env.ORVLET_TEST_WHISPER ?? "";
const vad = process.env.ORVLET_TEST_SILERO_VAD ?? "";
const ready =
  process.platform === "darwin" &&
  [helper, cli, engine, whisper, vad, "/usr/bin/say", "/usr/sbin/sshd", "/usr/bin/ssh", "/usr/sbin/lsof"].every((path) => path && existsSync(path));

test("remote dictation over a real SSH reverse tunnel: real helper audio, Whisper text in the remote draft, wrong token refused, cleanup", {
  skip: ready ? false : "needs macOS, sshd/ssh, the built voice helper and CLI, ORVLET_TEST_ENGINE_EXECUTABLE, ORVLET_TEST_WHISPER and ORVLET_TEST_SILERO_VAD",
  timeout: 900_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1685-ssh-"));
  const run = join(root, "run");
  try {
    const { stdout } = await execute("python3", [fixture, process.execPath, repository, run, helper, engine, whisper, vad], {
      timeout: 840_000,
      maxBuffer: 4_000_000,
    }).catch((error) => ({ stdout: String(error.stdout ?? "") }));
    const summary = JSON.parse(stdout.trim().split("\n").at(-1));
    const report = JSON.parse(await readFile(join(run, "report.json"), "utf8"));
    assert.equal(summary.passed, true, JSON.stringify({ error: report.error, cleanup: report.cleanup }));
    assert.deepEqual(report.checks.map((check) => check.name), [
      "a user-mode OpenSSH server runs without root on a loopback port; the CLIs and ssh run under the offline Seatbelt profile",
      "serve --ssh wrote the remote file through ssh (mode 0600, the remote port) and started the remote CLI with ssh -t",
      "the Mac's server listens on 127.0.0.1 only; the remote end of the -R tunnel is sshd's own listener",
      "the token is in no process's argv or environment (ps -axww and ps -E)",
      "the remote CLI's /voice reached the Mac through the -R tunnel; Whisper's text of the recording is in the remote draft",
      "a wrong token in the remote file is refused over the tunnel (401) and the helper never starts",
      "exiting the remote CLI ends the ssh session; serve exits 0, the remote file is removed, nothing listens on either port",
      "a remote port another process holds: ssh ends the session (ExitOnForwardFailure), serve exits non-zero, no token reaches that listener",
    ]);
    assert.equal(report.macExitCode, 0);
    assert.equal(report.tokenFoundIn, undefined, "the token is in no evidence file");
  } finally {
    console.error(`Row 1685 SSH evidence: ${run}`);
  }
});
