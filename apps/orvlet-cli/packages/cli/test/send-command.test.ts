// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/send-command.test.ts
// `orvlet send` (specs/headless-cli.md): one `tasks.send` request to a fake Orvlet bridge on a real
// Unix socket, the refusals the bridge answers, and nothing done when the app or switch is off.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { after, before, test } from "node:test";
import { runSendCommand } from "../src/send-command.ts";

type Answer = { ok: true; result: unknown } | { ok: false; code: string; message: string };

let dir: string;
let token: string;
let bridgeFile: string;
let bridge: NetServer;
let answer: (method: string, params: unknown) => Answer = () => ({ ok: true, result: { taskId: "task-1" } });
const requests: Array<{ method: string; params: unknown; client: unknown }> = [];

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orvlet-send-"));
  token = randomBytes(32).toString("base64url");
  const socketPath = join(dir, "bridge.sock");
  bridgeFile = join(dir, "bridge.json");
  bridge = createServer((socket: Socket) => {
    let buffer = "";
    let client: unknown;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (line.type === "hello") {
          assert.equal(line.token, token);
          client = line.client;
          socket.write(`${JSON.stringify({ type: "welcome", version: 1, host: { name: "Orvlet", version: "test" } })}\n`);
          continue;
        }
        requests.push({ method: line.method, params: line.params, client });
        const reply = answer(line.method, line.params);
        socket.write(
          `${JSON.stringify(
            reply.ok
              ? { type: "response", id: line.id, ok: true, result: reply.result }
              : { type: "response", id: line.id, ok: false, error: { code: reply.code, message: reply.message } },
          )}\n`,
        );
      }
    });
  });
  await new Promise<void>((resolve) => bridge.listen(socketPath, resolve));
  await writeFile(bridgeFile, JSON.stringify({ version: 1, socketPath, token, pid: process.pid }), { mode: 0o600 });
});

after(async () => {
  await new Promise<void>((resolve) => bridge.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

async function send(argv: string[], stdinText = "") {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
  stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
  const code = await runSendCommand({
    argv,
    stdin: Readable.from([stdinText]),
    stdout,
    stderr,
    env: {},
    version: "test",
  });
  return { code, stdout: out, stderr: err };
}

test("sends one tasks.send request with the message and reports success", async () => {
  requests.length = 0;
  const result = await send(["task-1", "  Please also update the docs.  ", "--bridge-file", bridgeFile]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "Sent to task-1.\n");
  assert.deepEqual(requests, [
    {
      method: "tasks.send",
      params: { taskId: "task-1", text: "Please also update the docs." },
      client: { name: "orvlet send", version: "test" },
    },
  ]);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(token, "u"));
});

test("reads the message from standard input with -", async () => {
  requests.length = 0;
  const result = await send(["task-1", "-", "--bridge-file", bridgeFile], "from stdin\n");
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(requests[0]?.params, { taskId: "task-1", text: "from stdin" });
});

test("the bridge's refusals are reported and exit 1", async () => {
  answer = () => ({ ok: false, code: "refused", message: "The user did not send the message in Orvlet. Nothing was sent." });
  const refused = await send(["task-1", "hi", "--bridge-file", bridgeFile]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /did not send the message/u);
  answer = () => ({ ok: false, code: "not_found", message: "No open Orvlet window has this task." });
  const missing = await send(["task-9", "hi", "--bridge-file", bridgeFile]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /No open Orvlet window has this task/u);
  answer = () => ({ ok: true, result: { taskId: "task-1" } });
});

test("nothing is done when the app or the switch is off, or the message is empty", async () => {
  requests.length = 0;
  const off = await send(["task-1", "hi", "--bridge-file", join(dir, "missing.json")]);
  assert.equal(off.code, 1);
  assert.match(off.stderr, /Orvlet is not running, or “Use Orvlet from other apps” is off/u);
  const empty = await send(["task-1", "   ", "--bridge-file", bridgeFile]);
  assert.equal(empty.code, 1);
  assert.match(empty.stderr, /The message is empty/u);
  const usage = await send(["task-1"]);
  assert.equal(usage.code, 1);
  assert.equal(requests.length, 0);
});
