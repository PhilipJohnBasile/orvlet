// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/cli-voice-remote-row1685.test.ts
// specs/cli-voice.md, "Remote dictation with this Mac's microphone" (row 1685): the real server and
// client over 127.0.0.1 with the fake voice helper (scripted transcripts, never a device). The "Mac"
// and the "remote host" are two isolated homes in this process; SSH itself is not run here.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { PassThrough, Writable } from "node:stream";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createCliVoice } from "../src/voice/cli-voice.ts";
import {
  readRemoteMicConnection,
  REMOTE_MIC_PERMISSION_NOTE,
  REMOTE_MIC_UNREACHABLE,
  remoteMicConnectionPath,
  writeRemoteMicConnection,
} from "../src/voice/cli-voice-remote-client.ts";
import { startRemoteMicServer } from "../src/voice/cli-voice-remote-server.ts";
import { remoteMicSshCommands, runVoiceCommand } from "../src/voice/voice-command.ts";

const FAKE_HELPER = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../../../tests/fixtures/fake-voice-helper.mjs");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function mac(t: test.TestContext, script: Record<string, unknown>, pauseMs = 250) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-remote-mic-mac-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const helper = join(home, "orvlet-voice");
  await writeFile(helper, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_HELPER}" "$@"\n`);
  await chmod(helper, 0o755);
  const log = join(home, "helper.log");
  process.env.FAKE_VOICE_SCRIPT = JSON.stringify(script);
  process.env.FAKE_VOICE_LOG = log;
  const env = { HOME: home, ORVLET_VOICE_HELPER: helper, PATH: process.env.PATH };
  const voice = createCliVoice({ env, pauseMs });
  await voice.command("on");
  const starts = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter((line) => line.includes('"method":"start"')).length;
  return { env, voice, starts };
}

async function remote(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-remote-mic-host-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  // The remote host has no helper at all: dictation must come from the Mac.
  const env = { HOME: home, ORVLET_VOICE_HELPER: join(home, "missing-helper"), PATH: process.env.PATH };
  const voice = createCliVoice({ env });
  await voice.command("on");
  return { env, voice };
}

function post(port: number, token: string | undefined): Promise<{ status: number; body: string }> {
  return new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port, path: "/v1/dictation", method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {} }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", fail);
    req.end("{}");
  });
}

test("a remote CLI dictates through the Mac's server: partials, final text and the file's mode", async (t) => {
  const m = await mac(t, { sessions: [{ partials: ["remote", "remote hello"], final: "remote hello", intervalMs: 40 }] });
  const server = await startRemoteMicServer({ voice: m.voice, port: 0 });
  t.after(() => server.close());
  const r = await remote(t);
  await writeRemoteMicConnection(r.env, { version: 1, port: server.port, token: server.token });
  assert.equal((await stat(remoteMicConnectionPath(r.env))).mode & 0o777, 0o600);
  assert.deepEqual(await readRemoteMicConnection(r.env), { version: 1, port: server.port, token: server.token });
  const partials: string[] = [];
  const result = await r.voice.dictate({ signal: new AbortController().signal, onPartial: (text) => partials.push(text) });
  assert.deepEqual(result, { text: "remote hello" });
  assert.deepEqual(partials, ["remote", "remote hello"]);
  assert.equal(await m.starts(), 1);
  assert.equal(await r.voice.command("allow"), REMOTE_MIC_PERMISSION_NOTE);
});

test("a wrong or missing token is refused before anything starts; other paths are not served", async (t) => {
  const m = await mac(t, { sessions: [{ partials: ["x"], final: "x" }] });
  const server = await startRemoteMicServer({ voice: m.voice, port: 0 });
  t.after(() => server.close());
  assert.equal((await post(server.port, "A".repeat(43))).status, 401);
  assert.equal((await post(server.port, undefined)).status, 401);
  const r = await remote(t);
  await writeRemoteMicConnection(r.env, { version: 1, port: server.port, token: "B".repeat(43) });
  assert.match(("message" in (await r.voice.dictate({ signal: new AbortController().signal, onPartial: () => {} })) ? "refused" : "text"), /refused/u);
  assert.equal(await m.starts(), 0, "no helper session started for a wrong token");
  const other = await new Promise<number>((done) => {
    request({ host: "127.0.0.1", port: server.port, path: "/", method: "GET" }, (res) => {
      res.resume();
      done(res.statusCode ?? 0);
    }).end();
  });
  assert.equal(other, 404);
});

test("one dictation at a time; a client disconnect cancels the Mac's dictation and frees the server for the next one", async (t) => {
  const m = await mac(t, { sessions: [{ partials: ["still talking"], intervalMs: 50 }, { partials: ["next"], final: "next" }] }, 5_000);
  const server = await startRemoteMicServer({ voice: m.voice, port: 0 });
  t.after(() => server.close());
  const r = await remote(t);
  await writeRemoteMicConnection(r.env, { version: 1, port: server.port, token: server.token });
  const controller = new AbortController();
  const first = r.voice.dictate({ signal: controller.signal, onPartial: () => {} });
  for (let attempt = 0; attempt < 100 && (await m.starts()) === 0; attempt += 1) await sleep(20);
  assert.equal((await post(server.port, server.token)).status, 409);
  controller.abort();
  assert.deepEqual(await first, { message: "Voice input was cancelled." });
  // The Mac side noticed the disconnect: the next dictation is admitted and completes.
  let next: unknown;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    next = await r.voice.dictate({ signal: new AbortController().signal, onPartial: () => {} });
    if (!(typeof next === "object" && next && "message" in next && String((next as { message: string }).message).includes("Another"))) break;
    await sleep(50);
  }
  assert.deepEqual(next, { text: "next" });
});

test("an unreachable Mac, an invalid connection file and the SSH command lines", async (t) => {
  const r = await remote(t);
  await writeRemoteMicConnection(r.env, { version: 1, port: 9, token: "C".repeat(43) });
  assert.deepEqual(await r.voice.dictate({ signal: new AbortController().signal, onPartial: () => {} }), { message: REMOTE_MIC_UNREACHABLE });
  await writeFile(remoteMicConnectionPath(r.env), JSON.stringify({ version: 1, port: 1, token: "short" }));
  assert.equal(await readRemoteMicConnection(r.env), null, "an invalid file is never used");
  const commands = remoteMicSshCommands("me@box", 47815, ["--mode", "build"]);
  assert.deepEqual(commands.session, [
    "ssh", "-o", "ExitOnForwardFailure=yes", "-t", "-R", "127.0.0.1:47815:127.0.0.1:47815", "me@box", "orvlet", "--mode", "build",
  ]);
  assert.deepEqual(remoteMicSshCommands("me@box", 47815, [], 50123).session, [
    "ssh", "-o", "ExitOnForwardFailure=yes", "-t", "-R", "127.0.0.1:50123:127.0.0.1:47815", "me@box", "orvlet",
  ]);
  assert.deepEqual(commands.writeFile, ["ssh", "me@box", "umask 077 && mkdir -p ~/.orvlet/cli && cat > ~/.orvlet/cli/remote-mic.json"]);
  assert.deepEqual(commands.removeFile, ["ssh", "me@box", "rm -f ~/.orvlet/cli/remote-mic.json"]);
  for (const argv of Object.values(commands)) assert.ok(argv.every((arg) => !/token/iu.test(arg)), "no token in argv");
});

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const address = probe.address();
  await new Promise<void>((done) => probe.close(() => done()));
  return typeof address === "object" && address ? address.port : 0;
}

test("serve --ssh --remote-port: the file names the remote port, the tunnel maps it to the Mac's port, and the session's status is returned", async (t) => {
  const m = await mac(t, { sessions: [] });
  const port = await freePort();
  const calls: { argv: string[]; stdin: string }[] = [];
  const spawnProcess = (command: string, args: readonly string[]) => {
    const child = new EventEmitter() as EventEmitter & { stdin: PassThrough };
    const call = { argv: [command, ...args], stdin: "" };
    calls.push(call);
    child.stdin = new PassThrough();
    child.stdin.on("data", (chunk: Buffer) => (call.stdin += chunk.toString("utf8")));
    // The session (the second call) ends with the remote CLI's status; the others succeed.
    const status = calls.length === 2 ? 3 : 0;
    setTimeout(() => child.emit("exit", status), 20);
    return child as never;
  };
  const sink = () => new Writable({ write: (_chunk, _encoding, done) => done() });
  const code = await runVoiceCommand({
    argv: ["serve", "--port", String(port), "--ssh", "me@box", "--remote-port", "50123", "--", "--mode", "build"],
    stdin: new PassThrough(), stdout: sink(), stderr: sink(), env: m.env, cwd: () => "/", version: "test", spawnProcess,
  });
  assert.equal(code, 3, "serve returns the SSH session's exit status");
  assert.deepEqual(calls.map((call) => call.argv[0]), ["ssh", "ssh", "ssh"]);
  assert.deepEqual(calls[1]?.argv, ["ssh", "-o", "ExitOnForwardFailure=yes", "-t", "-R", `127.0.0.1:50123:127.0.0.1:${port}`, "me@box", "orvlet", "--mode", "build"]);
  const written = JSON.parse(calls[0]?.stdin ?? "") as { version: number; port: number; token: string };
  assert.equal(written.port, 50123);
  assert.match(written.token, /^[A-Za-z0-9_-]{43}$/u);
  for (const call of calls) assert.ok(call.argv.every((arg) => !arg.includes(written.token)), "the token is never in argv");
  assert.deepEqual(calls[2]?.argv, ["ssh", "me@box", "rm -f ~/.orvlet/cli/remote-mic.json"]);
  const usage = await runVoiceCommand({
    argv: ["serve", "--port", String(port), "--remote-port", "50123"],
    stdin: new PassThrough(), stdout: sink(), stderr: sink(), env: m.env, cwd: () => "/", version: "test", spawnProcess,
  });
  assert.equal(usage, 1, "--remote-port needs --ssh");
});
