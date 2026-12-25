// Run with: pnpm exec tsx --test tests/remote-connection-disconnect.test.ts
// specs/herd.md, "Remote hosts": once a remote endpoint is gone, calls through its services reject
// at once instead of hanging, both when its stdio closes and when the SSH backend reports a
// disconnect (keepalive loss) while the stdio stream is still open. A scripted backend speaks the
// real handshake; no server answers RPC calls, so a call can only end through disposal.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { Emitter } from "../packages/rpc/src/index.ts";
import type { IRemoteBackend, RemoteDisconnectEvent, StdioStream } from "../packages/server/src/remote/backend.ts";

(globalThis as { __ORVLET_VERSION__?: string }).__ORVLET_VERSION__ = "9.9.9";
const { connectRemote } = await import("../packages/server/src/remote/connect.ts");

function scriptedBackend() {
  const disconnect = new Emitter<RemoteDisconnectEvent>();
  const close = new Emitter<number>();
  const stdout = new PassThrough();
  const stream: StdioStream = { stdin: new PassThrough(), stdout, stderr: new PassThrough(), onClose: close.event };
  const backend: IRemoteBackend = {
    onDidDisconnect: disconnect.event,
    detect: async () => ({ platform: "linux", arch: "x64" }),
    upload: async () => undefined,
    exists: async () => true,
    readFile: async () => "",
    exec: async () => {
      setTimeout(() => stdout.write(`${JSON.stringify({ type: "orvlet-hello", version: "9.9.9", platform: "linux", arch: "x64", pid: 4242 })}\n`), 10);
      return stream;
    },
    dispose: () => undefined,
  };
  return { backend, disconnect, close };
}

for (const how of ["backend disconnect", "stdio close"] as const) {
  test(`a pending call rejects when the remote is lost by ${how}`, async () => {
    const scripted = scriptedBackend();
    let closedWith: number | undefined;
    const connection = await connectRemote(scripted.backend, {
      skipDeploy: true,
      clientId: "disconnect-test",
      onDidRemoteClose: ({ code }) => {
        closedWith = code;
      },
    });
    try {
      const pending = connection.services.herdPaneService!.readOrvletPane({ terminalId: "0", lines: 5 });
      const outcome = pending.then(
        () => "resolved",
        (error: Error) => `rejected:${error.message}`,
      );
      await new Promise((done) => setTimeout(done, 50));
      if (how === "backend disconnect") scripted.disconnect.fire({ reason: "error", error: new Error("keepalive timeout") });
      else scripted.close.fire(255);
      let pendingTimer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([outcome, new Promise((done) => (pendingTimer = setTimeout(() => done("still pending"), 2_000)))]);
      clearTimeout(pendingTimer);
      assert.match(String(result), /^rejected:/u, `the pending call ended: ${String(result)}`);
      assert.ok(closedWith !== undefined, "the owner was told the remote closed");
      await assert.rejects(connection.services.herdPaneService!.readOrvletPane({ terminalId: "0" }), "later calls reject too");
    } finally {
      connection.dispose();
    }
  });
}
