// Run with: pnpm exec tsx --test packages/server/test/connectKeeper.row1749.test.ts
// Row 1749: connectRemote starts the remote server through the keeper bridge when it is given a key,
// reports whether the connection rejoined a server that kept running, and leaves the command and the
// handshake unchanged without a key.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { IRemoteBackend, StdioStream } from "../src/remote/backend.js";
import { createCloseEventController } from "../src/remote/closeEvent.js";
import { buildRemoteServerCommand, connectRemote, type KeeperConnectionInfo } from "../src/remote/connect.js";

const KEY = "0123456789abcdef0123456789abcdef";

function fakeBackend(keeper: { resumed: boolean; detachedMs?: number } | undefined) {
  const commands: string[] = [];
  const acks: string[] = [];
  const backend: IRemoteBackend = {
    detect: async () => ({ platform: "linux", arch: "x64" }),
    upload: async () => undefined,
    exists: async () => true,
    readFile: async () => "",
    dispose: () => undefined,
    async exec(command: string): Promise<StdioStream> {
      commands.push(command);
      const stdout = new PassThrough();
      const stdin = new PassThrough();
      const stderr = new PassThrough();
      stdin.on("data", (chunk: Buffer) => acks.push(chunk.toString("utf8")));
      const onClose = createCloseEventController();
      queueMicrotask(() =>
        stdout.write(
          `${JSON.stringify({
            type: "orvlet-hello", version: "0.0.0", platform: "linux", arch: "x64", pid: 4242,
            ...(keeper ? { keeper: { key: KEY, startedAt: 1, ...keeper } } : {}),
          })}\n`,
        ),
      );
      return { stdin, stdout, stderr, onClose: onClose.event };
    },
  };
  return { backend, commands, acks };
}

test("the keeper command attaches to the keeper by key; without a key the command is the plain server", () => {
  const withKey = buildRemoteServerCommand({}, undefined, KEY);
  assert.match(withKey, / exec ~\/\.orvlet\/server\/node ~\/\.orvlet\/server\/orvlet-server\.cjs --keeper-attach '?0123456789abcdef0123456789abcdef'?$/u);
  assert.match(buildRemoteServerCommand({}, undefined, KEY, "stop"), /--keeper-stop /u);
  assert.doesNotMatch(buildRemoteServerCommand({}, undefined), /keeper/u);
});

test("a rejoined keeper is reported as resumed; a new one is not", async () => {
  for (const [keeper, resumed] of [
    [{ resumed: true, detachedMs: 90_000 }, true],
    [{ resumed: false }, false],
  ] as const) {
    const { backend, commands, acks } = fakeBackend(keeper);
    const seen: KeeperConnectionInfo[] = [];
    const connection = await connectRemote(backend, { skipDeploy: true, keeperKey: KEY, onKeeperInfo: (info) => seen.push(info), clientId: "c" });
    assert.equal(commands.length, 1);
    assert.match(commands[0]!, /--keeper-attach/u);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.resumed, resumed);
    assert.equal(connection.keeper?.key, KEY);
    assert.equal(connection.keeper?.detachedMs, keeper.resumed ? 90_000 : undefined);
    assert.match(acks.join(""), /orvlet-hello-ack/u);
    connection.dispose();
  }
});

test("a server without a keeper reports none", async () => {
  const { backend, commands } = fakeBackend(undefined);
  const seen: unknown[] = [];
  const connection = await connectRemote(backend, { skipDeploy: true, onKeeperInfo: (info) => seen.push(info), clientId: "c" });
  assert.doesNotMatch(commands[0]!, /keeper/u);
  assert.equal(seen.length, 0);
  assert.equal(connection.keeper, undefined);
  connection.dispose();
});
