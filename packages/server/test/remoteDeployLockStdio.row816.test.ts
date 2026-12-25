// Run with: pnpm exec tsx --test packages/server/test/remoteDeployLockStdio.row816.test.ts
// Ledger row 816 (container shells open and reconnect): Docker, Dev Container and local exec streams
// report completion only after stdout and stderr close. The install-root lock holder's heartbeat must
// therefore not inherit those pipes, or releasing the lock waits for the heartbeat's `sleep` (up to
// 30 seconds) and times out after 5 seconds, failing the deploy (specs/ssh-remote-workspaces.md,
// "Docker terminals"). The real lock script runs here through a backend with those pipe semantics.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { IRemoteBackend, StdioStream } from "../src/remote/backend.js";
import { createCloseEventController } from "../src/remote/closeEvent.js";
import { acquireRemoteDeployLock } from "../src/remote/remoteDeployLock.js";

/** Runs commands with `sh -c` and reports completion on the child's `close` event, like `docker exec`. */
class PipeClosingBackend {
  readonly processGroups = new Set<number>();

  async exec(command: string): Promise<StdioStream> {
    const child = spawn("/bin/sh", ["-c", command], { detached: true, stdio: "pipe" });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    if (child.pid) this.processGroups.add(child.pid);
    const onClose = createCloseEventController();
    child.once("close", (code) => onClose.fire(code ?? 1));
    return {
      stdin: child.stdin!,
      stdout: child.stdout!,
      stderr: child.stderr!,
      onClose: onClose.event,
    };
  }

  /** Ends whatever the lock scripts left behind (the heartbeat's last `sleep`). */
  killProcessGroups(): void {
    for (const pid of this.processGroups) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // The group already ended.
      }
    }
  }
}

function processGroupIsAlive(processGroup: number): boolean {
  try {
    process.kill(-processGroup, 0);
    return true;
  } catch {
    return false;
  }
}

test(
  "row 816: releasing the install-root lock closes a pipe-closing exec stream at once",
  { skip: process.platform === "win32", timeout: 30_000 },
  async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-deploy-lock-")));
    const backend = new PipeClosingBackend();
    try {
      const lockDir = join(dir, "server", ".deploy.lock");
      const remote = backend as unknown as IRemoteBackend;
      const first = await acquireRemoteDeployLock(remote, { lockDir, acquireTimeoutMs: 10_000 });
      assert.ok(existsSync(join(lockDir, "owner")), "the holder owns the lock");
      // A deploy holds the lock for a while; by then the heartbeat is inside its `sleep`.
      await new Promise((resolve) => setTimeout(resolve, 1_500));

      const releaseStartedAt = Date.now();
      await first.release();
      const releaseMs = Date.now() - releaseStartedAt;
      assert.ok(releaseMs < 4_000, `the release took ${releaseMs} ms`);
      assert.equal(existsSync(lockDir), false, "the lock folder is removed on release");
      // Nothing of the holder is left behind on the host (its heartbeat sleep included).
      const holderGroup = [...backend.processGroups][0]!;
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && processGroupIsAlive(holderGroup)) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(
        processGroupIsAlive(holderGroup),
        false,
        "the heartbeat sleep ended with the holder",
      );

      // The next deploy gets the lock at once.
      const second = await acquireRemoteDeployLock(remote, { lockDir, acquireTimeoutMs: 3_000 });
      await second.release();
      assert.equal(existsSync(lockDir), false);
    } finally {
      backend.killProcessGroups();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

// The same lock over a real SSH channel (opt-in: ORVLET_TEST_SSHD=1, an unprivileged loopback sshd
// with a scratch HOME). SSH reports completion on the exit status, so this guards the script itself:
// acquire, release, lock folder removed, and no heartbeat left running on the host.
test(
  "row 816: the install-root lock acquires and releases over a real SSH channel",
  { skip: process.env.ORVLET_TEST_SSHD !== "1", timeout: 60_000 },
  async () => {
    const { startTestSshd, sshdAvailable, withoutSshAgent } =
      await import("../../../tests/support/unprivilegedSshd.ts");
    if (!sshdAvailable) return;
    const { SshKnownHosts } = await import("@orvlet/shared/node");
    const { createRemoteBackend } = await import("../src/remote/create-backend.js");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const { userInfo } = await import("node:os");
    await withoutSshAgent(async () => {
      const sshd = await startTestSshd();
      try {
        const fingerprint = await sshd.fingerprint();
        const backend = await createRemoteBackend(
          {
            kind: "ssh",
            host: "127.0.0.1",
            port: sshd.port,
            username: userInfo().username,
            privateKeyPath: sshd.clientKey,
            confirmedHostKeys: [{ host: "127.0.0.1", port: sshd.port, fingerprint }],
          },
          {
            hostKeys: {
              knownHosts: new SshKnownHosts({
                orvletStorePath: join(sshd.dir, "orvlet-known_hosts"),
                readOnlyFiles: [],
              }),
            },
          },
        );
        // Processes as `pid pgid command`. sshd starts each exec channel's shell in its own session
        // and process group, and the lock scripts do not use job control, so the heartbeat and its
        // `sleep` stay in that group even when orphaned. The `sleep` itself does not name the lock.
        const listProcesses = async () =>
          (
            await promisify(execFile)("ps", ["-axo", "pid=,pgid=,command="], {
              encoding: "utf8",
              maxBuffer: 8 * 1024 * 1024,
            })
          ).stdout
            .split("\n")
            .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line))
            .filter((match): match is RegExpExecArray => match !== null)
            .map(([, pid, pgid, command]) => ({
              pid: Number(pid),
              pgid: Number(pgid),
              command: command!,
            }));
        const ownGroup = Number(
          (
            await promisify(execFile)("ps", ["-o", "pgid=", "-p", String(process.pid)], {
              encoding: "utf8",
            })
          ).stdout.trim(),
        );
        const holderGroups = new Set<number>();
        try {
          const lockDir = join(sshd.home, ".orvlet", "server", ".deploy.lock");
          const lock = await acquireRemoteDeployLock(backend, {
            lockDir,
            acquireTimeoutMs: 15_000,
          });
          assert.ok(existsSync(join(lockDir, "owner")));
          await new Promise((resolve) => setTimeout(resolve, 1_500));
          // The holder's process groups on the host: the exec shell and `sh <holder script>` name the lock.
          for (const entry of await listProcesses()) {
            if (entry.command.includes(lockDir) && entry.pgid > 1 && entry.pgid !== ownGroup)
              holderGroups.add(entry.pgid);
          }
          assert.ok(holderGroups.size > 0, "the lock holder runs on the host");
          assert.ok(
            (await listProcesses()).some(
              (entry) => holderGroups.has(entry.pgid) && /(^|\/)sleep\s/u.test(entry.command),
            ),
            "the heartbeat is sleeping in the holder's process group",
          );
          const startedAt = Date.now();
          await lock.release();
          assert.ok(Date.now() - startedAt < 4_000);
          assert.equal(existsSync(lockDir), false);
          // Nothing of the holder keeps running on the host: not the scripts, not the heartbeat, not its sleep.
          let leftovers = (await listProcesses()).filter((entry) => holderGroups.has(entry.pgid));
          const deadline = Date.now() + 3_000;
          while (leftovers.length > 0 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            leftovers = (await listProcesses()).filter((entry) => holderGroups.has(entry.pgid));
          }
          assert.deepEqual(
            leftovers.map((entry) => entry.command),
            [],
          );
        } finally {
          backend.dispose();
          // A failed run must not leave the holder's processes behind (only its own process groups).
          for (const group of holderGroups) {
            try {
              process.kill(-group, "SIGKILL");
            } catch {
              // The group already ended.
            }
          }
        }
      } finally {
        await sshd.stop();
      }
    });
  },
);
