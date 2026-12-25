// Unix-socket allow and deny entries (specs/command-sandbox.md, "Unix sockets"; ledger row 1898):
// real sandbox-exec runs through the execution adapter against a real local Unix-domain socket
// server (macOS only).
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/sandbox/unix-socket-seatbelt-row1898.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type { ExecutionRequest, ExecutionResult } from "@orvlet/contracts";
import { resolveUnixSocketEntries, unixSocketEntryProblem } from "@orvlet/shared/unix-socket-rules";
import { NodeExecutionAdapter } from "../../src/exec/node-execution-adapter.ts";

const supported = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") && existsSync("/usr/bin/nc");
const skip = supported ? false : "macOS sandbox-exec and nc are not available";

let base: string;
let ws: string;
let docker: string;
let other: string;
const servers: Server[] = [];
let adapter: NodeExecutionAdapter;

function listen(path: string, reply: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.end(reply);
    });
    server.once("error", reject);
    server.listen(path, () => resolve());
    servers.push(server);
  });
}

before(async () => {
  if (!supported) return;
  // A short path: Unix socket paths are limited to about 100 bytes.
  base = await mkdtemp("/tmp/orv-us-");
  ws = join(base, "ws");
  await mkdir(ws, { recursive: true });
  docker = join(base, "docker.sock");
  other = join(base, "other.sock");
  await listen(docker, "docker-reply");
  await listen(other, "other-reply");
  adapter = new NodeExecutionAdapter({ outputRootDir: join(base, "exec") });
});

after(async () => {
  for (const server of servers) server.close();
  if (!supported) return;
  await adapter.close?.();
  await rm(base, { recursive: true, force: true });
});

function run(
  command: string,
  network: "off" | "on",
  unixSockets?: { allow: string[]; deny: string[] },
): Promise<ExecutionResult> {
  const request: ExecutionRequest = {
    command: { mode: "shell", command, shellProfile: "posix-bash" },
    cwd: ws,
    timeoutMs: 60_000,
    outputLimit: { maxInlineBytes: 30_000, maxBufferBytes: 30_000, persistOutput: "on_truncate" },
    sandbox: {
      enabled: true,
      enforcement: { mode: "workspace-write", network, workspaceRoot: ws, ...(unixSockets ? { unixSockets } : {}) },
    },
  };
  return adapter.run(request);
}

const out = (result: ExecutionResult) => `${result.stdout.text}\n${result.stderr.text}`;
const talk = (path: string) => `printf ping | /usr/bin/nc -U '${path}'`;

test("entries: absolute or ~/ socket paths only, exact files, deny wins in the profile", () => {
  assert.equal(unixSocketEntryProblem("/var/run/docker.sock"), undefined);
  assert.equal(unixSocketEntryProblem("~/.docker/run/docker.sock"), undefined);
  assert.match(unixSocketEntryProblem("run/docker.sock") ?? "", /absolute/u);
  assert.match(unixSocketEntryProblem("/var/run/*.sock") ?? "", /wildcards/u);
  assert.match(unixSocketEntryProblem("/a/../b.sock") ?? "", /\.\./u);
  assert.deepEqual(resolveUnixSocketEntries(["~/x.sock", "/a//b.sock", "bad"], "/Users/u"), ["/Users/u/x.sock", "/a/b.sock"]);
});

test("with the network off a command cannot reach any Unix socket", { skip }, async () => {
  const result = await run(talk(docker), "off");
  assert.doesNotMatch(out(result), /docker-reply/u, out(result));
});

test("an allowed socket connects with the network off; another socket stays refused", { skip }, async () => {
  const allowed = await run(talk(docker), "off", { allow: [docker], deny: [] });
  assert.match(out(allowed), /docker-reply/u, out(allowed));
  const refused = await run(talk(other), "off", { allow: [docker], deny: [] });
  assert.doesNotMatch(out(refused), /other-reply/u, out(refused));
});

test("with the network on, a denied socket is refused and others still connect", { skip }, async () => {
  const open = await run(talk(docker), "on");
  assert.match(out(open), /docker-reply/u, out(open));
  const denied = await run(talk(docker), "on", { allow: [], deny: [docker] });
  assert.doesNotMatch(out(denied), /docker-reply/u, out(denied));
  const rest = await run(talk(other), "on", { allow: [], deny: [docker] });
  assert.match(out(rest), /other-reply/u, out(rest));
});

test("a socket listed as allowed and denied is denied", { skip }, async () => {
  const result = await run(talk(docker), "off", { allow: [docker], deny: [docker] });
  assert.doesNotMatch(out(result), /docker-reply/u, out(result));
});
