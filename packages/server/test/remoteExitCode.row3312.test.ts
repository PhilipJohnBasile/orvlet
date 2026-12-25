// Run with: pnpm exec tsx --test packages/server/test/remoteExitCode.row3312.test.ts
// Row #3312 (specs/ssh-remote-workspaces.md): verifies unified remote exit-code normalization across
// closeEvent.ts, ssh-backend.ts, docker-backend.ts, wsl-backend.ts, and remoteShells.ts.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { ClientChannel, Client as SSHClient } from "ssh2";
import {
  UNKNOWN_REMOTE_EXIT_CODE,
  resolveRemoteExitCode,
} from "../src/remote/closeEvent.js";
import { DockerBackend } from "../src/remote/docker-backend.js";
import { RemoteShells } from "../src/remote/files/remoteShells.js";
import {
  SSHBackend,
  SSH_CONNECTION_LOST_EXIT_CODE,
  sshExitCodeForSignal,
} from "../src/remote/ssh-backend.js";

function createFakeSshChannel() {
  const channel = Object.assign(new PassThrough(), {
    stdin: new PassThrough(),
    stderr: new PassThrough(),
    close() {
      channel.emit("close");
    },
    setWindow() {},
  });
  return channel;
}

test("resolveRemoteExitCode preserves 0 only when code===0 && !signal, supports named & numeric signals, and defaults to 255", () => {
  assert.equal(UNKNOWN_REMOTE_EXIT_CODE, 255);
  assert.equal(SSH_CONNECTION_LOST_EXIT_CODE, 255);

  // Exit code 0 is preserved ONLY when no signal is present (null/undefined/blank/0).
  assert.equal(resolveRemoteExitCode(0, undefined), 0);
  assert.equal(resolveRemoteExitCode(0, null), 0);
  assert.equal(resolveRemoteExitCode(0, ""), 0);
  assert.equal(resolveRemoteExitCode(0, "   "), 0);
  assert.equal(resolveRemoteExitCode(0, 0), 0);

  // When code===0 arrives alongside a signal, NEVER treat it as success.
  assert.equal(resolveRemoteExitCode(0, "SIGKILL"), 128 + osConstants.signals.SIGKILL);
  assert.equal(resolveRemoteExitCode(0, "SIGTERM"), 128 + osConstants.signals.SIGTERM);
  assert.equal(resolveRemoteExitCode(0, "TERM"), 128 + osConstants.signals.SIGTERM);
  assert.equal(resolveRemoteExitCode(0, 9), 137);
  assert.equal(resolveRemoteExitCode(0, 15), 143);
  assert.equal(resolveRemoteExitCode(0, "NOT_A_REAL_SIGNAL"), 255);

  // Non-zero integer exit codes are preserved verbatim (including Windows signed exit codes).
  assert.equal(resolveRemoteExitCode(1, null), 1);
  assert.equal(resolveRemoteExitCode(42, "TERM"), 42);
  assert.equal(resolveRemoteExitCode(127, undefined), 127);
  assert.equal(resolveRemoteExitCode(-1073741510, null), -1073741510);

  // Named POSIX signals (child_process), ssh2 unprefixed names, case-insensitive names, and numeric signals.
  assert.equal(resolveRemoteExitCode(null, "SIGKILL"), 128 + osConstants.signals.SIGKILL);
  assert.equal(resolveRemoteExitCode(null, "KILL"), 128 + osConstants.signals.SIGKILL);
  assert.equal(resolveRemoteExitCode(null, "sigkill"), 128 + osConstants.signals.SIGKILL);
  assert.equal(resolveRemoteExitCode(undefined, "SIGTERM"), 128 + osConstants.signals.SIGTERM);
  assert.equal(resolveRemoteExitCode(null, "TERM"), 128 + osConstants.signals.SIGTERM);
  assert.equal(resolveRemoteExitCode(null, "term"), 128 + osConstants.signals.SIGTERM);
  assert.equal(resolveRemoteExitCode(null, "SIGINT"), 128 + osConstants.signals.SIGINT);
  assert.equal(resolveRemoteExitCode(null, 9), 137);
  assert.equal(resolveRemoteExitCode(null, 15), 143);
  assert.equal(resolveRemoteExitCode(undefined, "9"), 137);
  assert.equal(resolveRemoteExitCode(undefined, "15"), 143);

  // Missing, non-integer, out-of-range, or unrecognized values never coerce to 0.
  assert.equal(resolveRemoteExitCode(null, null), 255);
  assert.equal(resolveRemoteExitCode(undefined, undefined), 255);
  assert.equal(resolveRemoteExitCode(null, ""), 255);
  assert.equal(resolveRemoteExitCode(null, 0), 255);
  assert.equal(resolveRemoteExitCode(null, -1), 255);
  assert.equal(resolveRemoteExitCode(null, 128), 255);
  assert.equal(resolveRemoteExitCode(null, 1.5), 255);
  assert.equal(resolveRemoteExitCode(null, "0"), 255);
  assert.equal(resolveRemoteExitCode(null, "999"), 255);
  assert.equal(resolveRemoteExitCode(null, "NOT_A_REAL_SIGNAL"), 255);
  assert.equal(resolveRemoteExitCode(null, "toString"), 255);
  assert.equal(resolveRemoteExitCode(Number.NaN, undefined), 255);
  assert.equal(resolveRemoteExitCode(1.5, undefined), 255);

  // Legacy sshExitCodeForSignal export delegates cleanly.
  assert.equal(sshExitCodeForSignal("TERM"), 128 + osConstants.signals.SIGTERM);
  assert.equal(sshExitCodeForSignal("SIGKILL"), 128 + osConstants.signals.SIGKILL);
  assert.equal(sshExitCodeForSignal(undefined), 255);
});

test("SSHBackend exec and execSimple never coerce signal kills or statusless closes to 0", async () => {
  const channels: ReturnType<typeof createFakeSshChannel>[] = [];
  const fakeClient = Object.assign(new EventEmitter(), {
    exec(_command: string, callback: (err: Error | undefined, channel: ClientChannel) => void) {
      const channel = createFakeSshChannel();
      channels.push(channel);
      callback(undefined, channel as unknown as ClientChannel);
    },
    end() {},
  });

  const backend = new SSHBackend({ host: "127.0.0.1", username: "tester" });
  Object.assign(backend as unknown as Record<string, unknown>, {
    client: fakeClient,
    connected: true,
    hasEverConnected: true,
  });

  try {
    // 1. exec(): signal exit reports 128 + SIGKILL, not 0.
    const killedStream = await backend.exec("run-killed");
    const killedCode = new Promise<number>((resolve) => killedStream.onClose(resolve));
    channels.at(-1)!.emit("exit", null, "KILL");
    channels.at(-1)!.emit("close");
    assert.equal(await killedCode, 128 + osConstants.signals.SIGKILL);

    // 2. exec(): close without exit-status reports 255, not 0.
    const statuslessStream = await backend.exec("run-dropped");
    const statuslessCode = new Promise<number>((resolve) => statuslessStream.onClose(resolve));
    channels.at(-1)!.emit("close");
    assert.equal(await statuslessCode, 255);

    // 3. exec(): normal 0 exit still reports 0.
    const okStream = await backend.exec("run-ok");
    const okCode = new Promise<number>((resolve) => okStream.onClose(resolve));
    channels.at(-1)!.emit("exit", 0);
    channels.at(-1)!.emit("close");
    assert.equal(await okCode, 0);

    // 4. execSimple() (via readFile): signal kill rejects with 128 + SIGTERM.
    const signalRead = backend.readFile("/tmp/killed");
    // readFile resolves HOME first via execSimple; wait for the HOME probe channel.
    await new Promise((resolve) => setImmediate(resolve));
    const homeChannel = channels.at(-1)!;
    homeChannel.emit("data", Buffer.from("/home/tester"));
    homeChannel.emit("exit", 0);
    homeChannel.emit("close");
    await new Promise((resolve) => setImmediate(resolve));
    const catChannel = channels.at(-1)!;
    catChannel.emit("exit", null, "TERM");
    catChannel.emit("close");
    await assert.rejects(
      signalRead,
      new RegExp(`Command failed \\(code ${128 + osConstants.signals.SIGTERM}\\)`),
    );

    // 5. execSimple() (via readFile): statusless close rejects with code 255.
    const droppedRead = backend.readFile("/tmp/dropped");
    await new Promise((resolve) => setImmediate(resolve));
    const droppedCatChannel = channels.at(-1)!;
    droppedCatChannel.emit("close");
    await assert.rejects(droppedRead, /Command failed \(code 255\)/);
  } finally {
    backend.dispose();
  }
});

test(
  "DockerBackend.exec reports 128 + signal (never 0) when the child process is killed by a signal",
  { skip: process.platform === "win32" },
  async () => {
    const shimDir = await mkdtemp(join(tmpdir(), "orvlet-docker-shim-row3312-"));
    const shimPath = join(shimDir, "docker");
    const shimScript = `#!/bin/sh
case "$1" in
  version)
    echo "27.0.0"
    exit 0
    ;;
  ps)
    printf '{"ID":"deadbeef1234","Image":"alpine","Names":"test-box","State":"running","Status":"Up"}\\n'
    exit 0
    ;;
  exec)
    shift 3
    case "$3" in
      "printf %s ~")
        printf '/root'
        exit 0
        ;;
      kill-me)
        kill -KILL $$
        ;;
      exit-0)
        exit 0
        ;;
      exit-7)
        exit 7
        ;;
    esac
    ;;
esac
exit 1
`;
    await writeFile(shimPath, shimScript, "utf8");
    await chmod(shimPath, 0o755);

    const previousPath = process.env.PATH;
    process.env.PATH = `${shimDir}:${previousPath ?? ""}`;

    try {
      const backend = new DockerBackend({ container: "test-box" });

      const killed = await backend.exec("kill-me");
      const killedCode = await new Promise<number>((resolve) => killed.onClose(resolve));
      assert.equal(killedCode, 128 + osConstants.signals.SIGKILL);

      const ok = await backend.exec("exit-0");
      const okCode = await new Promise<number>((resolve) => ok.onClose(resolve));
      assert.equal(okCode, 0);

      const failing = await backend.exec("exit-7");
      const failingCode = await new Promise<number>((resolve) => failing.onClose(resolve));
      assert.equal(failingCode, 7);
    } finally {
      process.env.PATH = previousPath;
      await rm(shimDir, { force: true, recursive: true });
    }
  },
);

test("RemoteShells.attach normalizes signal kills and statusless closes without breaking reconnect grace", async () => {
  const openShell = async () => {
    const channel = createFakeSshChannel();
    const fakeClient = {
      shell(_pty: unknown, callback: (err: Error | undefined, ch: ClientChannel) => void) {
        callback(undefined, channel as unknown as ClientChannel);
      },
    } as unknown as SSHClient;
    const shells = new RemoteShells();
    const opened = await shells.open(fakeClient, "sess-1", {
      cols: 80,
      rows: 24,
      persistent: false,
      trackDirectory: false,
    });
    return { shells, channel, id: opened.id };
  };

  // 1. Signal kill reports 128 + SIGTERM instead of 0.
  {
    const { shells, channel, id } = await openShell();
    const exited = new Promise<number>((resolve) => {
      shells.onExit(id)(resolve);
    });
    channel.emit("exit", null, "TERM");
    channel.emit("close");
    assert.equal(await exited, 128 + osConstants.signals.SIGTERM);
  }

  // 2. Statusless close on an active generation reports 255 instead of 0.
  {
    const { shells, channel, id } = await openShell();
    const exited = new Promise<number>((resolve) => {
      shells.onExit(id)(resolve);
    });
    channel.emit("close");
    assert.equal(await exited, 255);
  }

  // 3. Normal exit code 0 still reports 0.
  {
    const { shells, channel, id } = await openShell();
    const exited = new Promise<number>((resolve) => {
      shells.onExit(id)(resolve);
    });
    channel.emit("exit", 0);
    channel.emit("close");
    assert.equal(await exited, 0);
  }

  // 4. Dropped connection (close without exit + connectionLost within 300ms) keeps shell alive for reattach.
  {
    const { shells, channel, id } = await openShell();
    let firedCode: number | null = null;
    shells.onExit(id)((code) => {
      firedCode = code;
    });
    channel.emit("close");
    shells.connectionLost("sess-1");
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(firedCode, null, "dropped connection must wait for reattach instead of exiting");
    await shells.close(null, id);
  }
});
