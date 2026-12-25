// Run with: pnpm exec tsx --test tests/remote-files-mosh.test.ts
// Check Mosh readiness and Local Host transport selection with local fixtures. A real Mosh server,
// client and UDP network are not required or contacted by these tests.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { detectMosh, explainMosh, findLocalMosh, MOSH_SERVER_PROBE_COMMAND, probeServerMosh } from "../packages/server/src/remote/files/moshDetection.ts";
import { RemoteFilesService } from "../packages/server/src/remote/files/remoteFilesService.ts";
import type { Client as SSHClient, ClientChannel } from "ssh2";

test("the local search finds only an executable mosh", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mosh-"));
  try {
    const empty = join(dir, "empty");
    const notExecutable = join(dir, "plain");
    const withMosh = join(dir, "bin");
    await mkdir(empty);
    await mkdir(notExecutable);
    await mkdir(withMosh);
    await writeFile(join(notExecutable, "mosh-client"), "not a program\n", { mode: 0o644 });
    await writeFile(join(withMosh, "mosh-client"), "#!/bin/sh\nexit 0\n");
    await chmod(join(withMosh, "mosh-client"), 0o755);
    assert.equal(await findLocalMosh([empty, notExecutable].join(delimiter), []), null);
    assert.equal(await findLocalMosh(undefined, []), null);
    assert.equal(await findLocalMosh([empty, notExecutable, withMosh].join(delimiter), []), join(withMosh, "mosh-client"));
    assert.equal(await findLocalMosh(empty, [withMosh]), join(withMosh, "mosh-client"), "the extra folders are searched too");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the server probe runs command -v mosh-server, then checks the Homebrew and /usr/local folders", async () => {
  const commands: string[] = [];
  const found = await probeServerMosh(async (command) => {
    commands.push(command);
    return "/usr/bin/mosh-server\n";
  });
  assert.deepEqual(found, { found: true, path: "/usr/bin/mosh-server" });
  assert.deepEqual(commands, [
    `command -v mosh-server || for p in '/opt/homebrew/bin/mosh-server' '/usr/local/bin/mosh-server'; do if [ -x "$p" ]; then echo "$p"; break; fi; done; true`,
  ]);
  assert.deepEqual(await probeServerMosh(async () => ""), { found: false });
  assert.equal(await probeServerMosh(async () => Promise.reject(new Error("channel refused"))), null);
});

test("the server probe is bounded in time and output", async () => {
  const started = Date.now();
  assert.equal(await probeServerMosh(() => new Promise<string>(() => undefined), 50), null, "a probe that never answers counts as not checked");
  assert.ok(Date.now() - started < 2_000);
  const flood = `${"x".repeat(8 * 1024)}\n/usr/bin/mosh-server\n`;
  assert.deepEqual(await probeServerMosh(async () => flood), { found: false }, "only the first 4 KiB are read");
});

test("the explanation names what is missing and always says Orvlet uses SSH", async () => {
  const both = explainMosh(null, { found: false });
  assert.equal(
    both,
    "Mosh's mosh-client is not installed on this Mac; the server does not have mosh-server installed. The terminal uses SSH until you select Mosh; Mosh needs a direct UDP route to the server.",
  );
  assert.match(explainMosh("/opt/homebrew/bin/mosh-client", { found: false }), /^The server does not have mosh-server installed\. The terminal uses SSH/u);
  assert.match(explainMosh(null, { found: true, path: "/usr/bin/mosh-server" }), /^Mosh's mosh-client is not installed on this Mac\. The terminal uses SSH/u);
  assert.match(explainMosh(null, null), /the server could not be checked for mosh-server/u);
  assert.match(explainMosh("/usr/local/bin/mosh-client", { found: true }), /^Mosh is ready: mosh-client and mosh-server were found\./u);
  const result = await detectMosh({ searchPath: "", extraDirs: [], runOnServer: async () => "" });
  assert.deepEqual({ ...result, explanation: undefined }, { localClient: null, serverFound: false, explanation: undefined });
});

test("Check Mosh needs a connected SFTP server", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mosh-service-"));
  const service = new RemoteFilesService({ storageDir: join(dir, "store") });
  try {
    await assert.rejects(service.moshAvailability({ sessionId: "missing" }), /needs a connected SFTP/u);
  } finally {
    await service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("openShell keeps SSH as the default and dispatches checked Mosh paths to the Local Host owner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mosh-open-shell-"));
  const bin = join(dir, "bin");
  const clientPath = join(bin, "mosh-client");
  await mkdir(bin);
  await writeFile(clientPath, "#!/bin/sh\nexit 0\n");
  await chmod(clientPath, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = bin;
  const commands: string[] = [];
  const sshClient = {
    exec(command: string, callback: (error: Error | undefined, channel: ClientChannel) => void) {
      commands.push(command);
      const channel = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(),
        close() { channel.emit("close"); },
      });
      callback(undefined, channel as unknown as ClientChannel);
      queueMicrotask(() => {
        channel.emit("data", Buffer.from("/usr/bin/mosh-server\n"));
        channel.emit("exit", 0);
        channel.emit("close");
      });
      return this;
    },
  } as unknown as SSHClient;
  const service = new RemoteFilesService({ storageDir: join(dir, "store") });
  const sessionId = "service-mosh-session";
  const shellCalls: Array<{ options: Record<string, unknown> }> = [];
  const shellOwner = {
    async open(_client: SSHClient, _id: string, options: Record<string, unknown>) {
      shellCalls.push({ options });
      return { id: "shell", multiplexer: null, transport: options.transport ?? "ssh" };
    },
    async closeSession() {},
  };
  const runtime = service as unknown as { sessions: Map<string, unknown> };
  runtime.sessions.set(sessionId, {
    endpoint: { kind: "sftp", host: "server.example.test" },
    client: sshClient,
    close() {},
    view: { sessionId },
  });
  Object.defineProperty(service, "shells", { value: shellOwner });

  try {
    const mosh = await service.openShell({ sessionId, cols: 80, rows: 24, persistent: false, transport: "mosh" });
    assert.equal(mosh.transport, "mosh");
    assert.equal(shellCalls[0]?.options.transport, "mosh");
    assert.equal(shellCalls[0]?.options.moshClientPath, clientPath);
    assert.equal(shellCalls[0]?.options.moshServerPath, "/usr/bin/mosh-server");
    assert.equal(shellCalls[0]?.options.moshHost, "server.example.test");

    const ssh = await service.openShell({ sessionId, cols: 80, rows: 24, persistent: false });
    assert.equal(ssh.transport, "ssh");
    assert.equal(shellCalls[1]?.options.transport, "ssh");
    assert.deepEqual(commands, [MOSH_SERVER_PROBE_COMMAND], "only Mosh selection runs the remote probe");
  } finally {
    runtime.sessions.delete(sessionId);
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
