// Row 1410 (specs/ssh-remote-workspaces.md, "Connection loss"): an SSH exec stream reports that it
// closed, with a failure code, when the connection is lost before the command's exit status, even
// if its stdout was never read. ssh2 emits a dead channel's "close" only after stdout has been read
// to the end, so an exec upload (which writes stdin and never reads stdout) used to wait forever: a
// real Dev Container deploy over an SSH host stalled while uploading the Node runtime, and the test
// process later exited with "Promise resolution is still pending but the event loop has already
// resolved". Also: a command killed by a signal must not report success.
// Real OpenSSH server (unprivileged, loopback) behind a loopback TCP relay that the test cuts.
// Run with: pnpm exec tsx --test tests/ssh-exec-connection-loss-row1410.test.ts
import assert from "node:assert/strict";
import { createServer, connect, type Server, type Socket } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { StdioStream } from "../packages/server/src/remote/backend.ts";
import { startTestSshd, sshdAvailable, type TestSshd } from "./support/unprivilegedSshd.ts";

const { createRemoteBackend } = await import("../packages/server/src/remote/create-backend.ts");
const { SSH_CONNECTION_LOST_EXIT_CODE, sshExitCodeForSignal } = await import(
  "../packages/server/src/remote/ssh-backend.ts"
);
const { SshKnownHosts } = await import("../packages/shared/src/node.ts");

const skip = sshdAvailable && process.platform !== "win32" ? false : "needs /usr/sbin/sshd";

interface Relay {
  port: number;
  cut(): void;
  close(): Promise<void>;
}

async function startRelay(targetPort: number): Promise<Relay> {
  const sockets = new Set<Socket>();
  const server: Server = createServer((client) => {
    const upstream = connect({ host: "127.0.0.1", port: targetPort });
    sockets.add(client);
    sockets.add(upstream);
    client.pipe(upstream);
    upstream.pipe(client);
    const drop = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on("error", drop);
    upstream.on("error", drop);
    client.on("close", drop);
    upstream.on("close", drop);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: (server.address() as { port: number }).port,
    cut: () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    },
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

function closeCode(stream: StdioStream, timeoutMs: number): Promise<number | "timeout"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), timeoutMs);
    stream.onClose((code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function connectThrough(sshd: TestSshd, port: number) {
  const fingerprint = await sshd.fingerprint();
  return createRemoteBackend(
    {
      kind: "ssh",
      host: "127.0.0.1",
      port,
      username: userInfo().username,
      privateKeyPath: sshd.clientKey,
      confirmedHostKeys: [{ host: "127.0.0.1", port, fingerprint }],
    },
    { hostKeys: { knownHosts: new SshKnownHosts({ orvletStorePath: join(sshd.dir, "kh"), readOnlyFiles: [] }) } },
  );
}

test("a lost connection closes an exec stream whose stdout is never read, with a failure code", { skip, timeout: 60_000 }, async () => {
  const sshd = await startTestSshd();
  const relay = await startRelay(sshd.port);
  const backend = await connectThrough(sshd, relay.port);
  try {
    // Like an upload: write stdin, never read stdout or stderr.
    const stream = await backend.exec("cat > /dev/null");
    stream.stdin.write(Buffer.alloc(256 * 1024, 7));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const closed = closeCode(stream, 10_000);
    relay.cut();
    assert.equal(await closed, SSH_CONNECTION_LOST_EXIT_CODE);
  } finally {
    backend.dispose();
    relay.cut();
    await relay.close();
    await sshd.stop();
  }
});

test("dispose closes pending exec streams instead of leaving them open", { skip, timeout: 60_000 }, async () => {
  const sshd = await startTestSshd();
  const backend = await connectThrough(sshd, sshd.port);
  try {
    const stream = await backend.exec("sleep 30");
    const closed = closeCode(stream, 10_000);
    backend.dispose();
    assert.equal(await closed, SSH_CONNECTION_LOST_EXIT_CODE);
  } finally {
    backend.dispose();
    await sshd.stop();
  }
});

test("a normal exit still reports its own code and an unread stream still closes", { skip, timeout: 60_000 }, async () => {
  const sshd = await startTestSshd();
  const backend = await connectThrough(sshd, sshd.port);
  try {
    const ok = await backend.exec("cat > /dev/null; exit 0");
    const okClosed = closeCode(ok, 10_000);
    ok.stdin.end(Buffer.alloc(512 * 1024, 1));
    assert.equal(await okClosed, 0);
    const failing = await backend.exec("exit 7");
    const failingClosed = closeCode(failing, 10_000);
    failing.stdin.end();
    assert.equal(await failingClosed, 7);
    const killed = await backend.exec("kill -TERM $$; sleep 5");
    const killedClosed = closeCode(killed, 10_000);
    killed.stdin.end();
    const killedCode = await killedClosed;
    assert.notEqual(killedCode, 0, "a signal-killed command does not read as success");
  } finally {
    backend.dispose();
    await sshd.stop();
  }
});

test("signal names map to 128 + the signal number", () => {
  assert.equal(sshExitCodeForSignal("TERM"), 143);
  assert.equal(sshExitCodeForSignal("SIGKILL"), 137);
  assert.equal(sshExitCodeForSignal(undefined), SSH_CONNECTION_LOST_EXIT_CODE);
  assert.equal(sshExitCodeForSignal("NOT_A_SIGNAL"), SSH_CONNECTION_LOST_EXIT_CODE);
});
