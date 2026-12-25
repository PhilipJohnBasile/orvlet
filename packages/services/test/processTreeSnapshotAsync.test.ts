// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/processTreeSnapshotAsync.test.ts
// Rank 29 (wave 3): the awaited process-tree path reads the table without blocking the Host, with
// the same results as the synchronous reader, one `ps` per awaited termination and no wider
// signalling (specs/process-lifecycle.md).
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { resolveCurrentOwnedIdentities, resolveCurrentOwnedIdentitiesAsync } from "../src/process/processTreeOwnership.js";
import {
  captureProcessGroupSnapshot,
  captureProcessTreeSnapshot,
  filterCurrentProcessIdentities,
  readProcessTable,
} from "../src/process/processTreeSnapshot.js";
import {
  captureProcessGroupSnapshotAsync,
  captureProcessTreeSnapshotAsync,
  createProcessTableLoader,
  filterCurrentProcessIdentitiesAsync,
  readProcessTableAsync,
} from "../src/process/processTreeSnapshotAsync.js";
import { terminateProcessTreeAndWait } from "../src/process/processTreeTerminator.js";
import type { ProcessIdentity, ProcessTableSource } from "../src/process/processTreeTypes.js";

const POSIX = process.platform !== "win32";
const MISSING_PS = "orvlet-test-missing-ps-29a1";

function recordingLog(): { warnings: unknown[][]; log: { warn: (...args: unknown[]) => void } } {
  const warnings: unknown[][] = [];
  return { warnings, log: { warn: (_traceId: unknown, ...args: unknown[]) => warnings.push(args) } };
}

function byPid(identities: readonly ProcessIdentity[]): ProcessIdentity[] {
  return [...identities].sort((a, b) => a.pid - b.pid);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A `ps` wrapper that counts its runs in a file; `slowAfter` delays every run after that many. */
function countingPs(slowAfter?: number, delaySeconds = 0.6): { source: ProcessTableSource; count: () => number; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-ps-count-"));
  const countFile = join(dir, "count");
  writeFileSync(countFile, "");
  const script = join(dir, "ps");
  const slow =
    slowAfter === undefined ? "" : `if [ "$n" -ge ${slowAfter} ]; then sleep ${delaySeconds}; fi\n`;
  writeFileSync(
    script,
    `#!/bin/sh\nn=$(wc -l < "${countFile}")\necho run >> "${countFile}"\n${slow}exec ps "$@"\n`,
  );
  chmodSync(script, 0o755);
  return {
    source: { platform: process.platform, psCommand: script, procRoot: "/proc" },
    count: () => readFileSync(countFile, "utf8").split("\n").filter(Boolean).length,
    dir,
  };
}

function spawnTree(command: string): ChildProcess {
  return spawn("/bin/sh", ["-c", command], { detached: true, stdio: "ignore" });
}

function killGroup(child: ChildProcess): void {
  try {
    process.kill(-child.pid!, "SIGKILL");
  } catch {
    // Already gone.
  }
}

test("the async module never blocks: no spawnSync, readFileSync or readdirSync", () => {
  const source = readFileSync(
    new URL("../src/process/processTreeSnapshotAsync.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /\b(spawnSync|execFileSync|execSync|readFileSync|readdirSync)\s*[(,}]/);
  // The sync table readers are not imported, so the async path cannot fall back to them.
  const syncImports = /import \{([^}]*)\} from "#src\/process\/processTreeSnapshot\.js"/.exec(source)?.[1] ?? "";
  for (const name of ["readProcessTable", "filterCurrentProcessIdentities", "captureProcessTreeSnapshot", "captureProcessGroupSnapshot", "readLinuxProcProcessList"]) {
    assert.doesNotMatch(syncImports, new RegExp(`\\b${name}\\b`), name);
  }
});

test("async and sync readers fail the same way", { skip: !POSIX }, async () => {
  const sync = recordingLog();
  const asyncLog = recordingLog();
  const missing: ProcessTableSource = {
    platform: "darwin",
    psCommand: MISSING_PS,
    procRoot: join(tmpdir(), "orvlet-no-proc-29a1"),
  };
  assert.deepEqual(readProcessTable({ log: sync.log }, missing), []);
  assert.deepEqual(await readProcessTableAsync({ log: asyncLog.log }, missing), []);
  assert.equal(asyncLog.warnings.length, 1);
  assert.equal(asyncLog.warnings[0]![0], sync.warnings[0]![0]);
  assert.equal((asyncLog.warnings[0]![1] as NodeJS.ErrnoException).code, "ENOENT");

  const failing: ProcessTableSource = { platform: "darwin", psCommand: "false", procRoot: "/proc" };
  const syncFail = recordingLog();
  const asyncFail = recordingLog();
  assert.deepEqual(readProcessTable({ log: syncFail.log }, failing), []);
  assert.deepEqual(await readProcessTableAsync({ log: asyncFail.log }, failing), []);
  assert.deepEqual(asyncFail.warnings, syncFail.warnings);

  const emptyOutput: ProcessTableSource = { platform: "darwin", psCommand: "true", procRoot: "/proc" };
  const syncEmpty = recordingLog();
  const asyncEmpty = recordingLog();
  assert.deepEqual(readProcessTable({ log: syncEmpty.log }, emptyOutput), []);
  assert.deepEqual(await readProcessTableAsync({ log: asyncEmpty.log }, emptyOutput), []);
  assert.deepEqual(asyncEmpty.warnings, syncEmpty.warnings);
});

test("both readers read a table larger than Node's 1 MiB default", { skip: !POSIX }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-ps-large-"));
  try {
    const script = join(dir, "ps");
    const row = `Thu Dec 24 10:00:00 2026 ${"x".repeat(1_000)}`;
    writeFileSync(join(dir, "table"), Array.from({ length: 2_000 }, (_, index) => `${index + 2} 1 ${index + 2} ${row}\n`).join(""));
    writeFileSync(script, `#!/bin/sh\nexec cat "${join(dir, "table")}"\n`);
    chmodSync(script, 0o755);
    const large: ProcessTableSource = { platform: "darwin", psCommand: script, procRoot: "/proc" };
    assert.equal(readProcessTable({}, large).length, 2_000);
    assert.equal((await readProcessTableAsync({}, large)).length, 2_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a ps that hangs is cut off at the same 1 s bound by both readers", { skip: !POSIX }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-ps-hang-"));
  try {
    const script = join(dir, "ps");
    writeFileSync(script, "#!/bin/sh\nexec sleep 5\n");
    chmodSync(script, 0o755);
    const hanging: ProcessTableSource = { platform: "darwin", psCommand: script, procRoot: "/proc" };
    const syncLog = recordingLog();
    const asyncLog = recordingLog();
    assert.deepEqual(readProcessTable({ log: syncLog.log }, hanging), []);
    const startedAt = Date.now();
    let ticks = 0;
    const ticker = setInterval(() => (ticks += 1), 50);
    assert.deepEqual(await readProcessTableAsync({ log: asyncLog.log }, hanging), []);
    clearInterval(ticker);
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 2_500, `async read bounded (${elapsed} ms)`);
    assert.ok(ticks >= 5, `event loop kept running during the read (${ticks} ticks)`);
    assert.equal(asyncLog.warnings[0]![0], syncLog.warnings[0]![0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Linux /proc fallback gives the same table asynchronously", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-fake-proc-async-"));
  try {
    const stat = (pid: number, ppid: number, pgrp: number, ticks: number) =>
      `${pid} (a b) S ${ppid} ${pgrp} ${pgrp} 0 -1 0 0 0 0 0 1 1 0 0 20 0 1 0 ${ticks} 1 1\n`;
    for (const [pid, content] of [
      [400, stat(400, 1, 400, 10)],
      [401, stat(401, 400, 400, 11)],
    ] as const) {
      mkdirSync(join(root, String(pid)));
      writeFileSync(join(root, String(pid), "stat"), content);
    }
    mkdirSync(join(root, "402"));
    mkdirSync(join(root, "self"));
    const linux: ProcessTableSource = { platform: "linux", psCommand: MISSING_PS, procRoot: root };
    const syncLog = recordingLog();
    const asyncLog = recordingLog();
    const syncTable = readProcessTable({ log: syncLog.log }, linux);
    const asyncTable = await readProcessTableAsync({ log: asyncLog.log }, linux);
    assert.equal(asyncTable.length, 2);
    assert.deepEqual(byPid(asyncTable), byPid(syncTable));
    assert.deepEqual(asyncLog.warnings, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("async snapshot, group snapshot, filter and ownership match the sync ones on a live tree", { skip: !POSIX }, async () => {
  const child = spawnTree("sleep 30 & sleep 30 & wait");
  try {
    await delay(300);
    const syncSnapshot = captureProcessTreeSnapshot(child)!;
    const asyncSnapshot = (await captureProcessTreeSnapshotAsync(child))!;
    assert.ok(syncSnapshot, "sync snapshot");
    assert.equal(asyncSnapshot.rootPid, syncSnapshot.rootPid);
    assert.equal(asyncSnapshot.descendantPids.length, 2);
    assert.deepEqual(byPid(asyncSnapshot.identities), byPid(syncSnapshot.identities));

    const syncGroup = captureProcessGroupSnapshot(child.pid!)!;
    const asyncGroup = (await captureProcessGroupSnapshotAsync(child.pid!))!;
    assert.deepEqual(byPid(asyncGroup.identities), byPid(syncGroup.identities));
    assert.equal(await captureProcessGroupSnapshotAsync(0), undefined);

    const stale: ProcessIdentity = { ...syncSnapshot.identities[0]!, startTime: "stale" };
    const tracked = [...syncSnapshot.identities, stale];
    assert.deepEqual(
      byPid(await filterCurrentProcessIdentitiesAsync(tracked, {})),
      byPid(filterCurrentProcessIdentities(tracked, {})),
    );
    assert.deepEqual(await filterCurrentProcessIdentitiesAsync([], {}), []);

    const syncOwnership = resolveCurrentOwnedIdentities(child, syncSnapshot.identities, {});
    const asyncOwnership = await resolveCurrentOwnedIdentitiesAsync(child, syncSnapshot.identities, {});
    assert.equal(asyncOwnership.childStillOwned, syncOwnership.childStillOwned);
    assert.equal(asyncOwnership.childStillOwned, true);
    assert.deepEqual(byPid(asyncOwnership.currentIdentities), byPid(syncOwnership.currentIdentities));
    assert.deepEqual(byPid(asyncOwnership.knownIdentities), byPid(syncOwnership.knownIdentities));

    // A stale root identity is never treated as owned, by either path.
    const staleRoot = [{ ...syncSnapshot.identities.find((i) => i.pid === child.pid)!, startTime: "stale" }];
    const syncStale = resolveCurrentOwnedIdentities(child, staleRoot, {});
    const asyncStale = await resolveCurrentOwnedIdentitiesAsync(child, staleRoot, {});
    assert.deepEqual(asyncStale, syncStale);
    assert.equal(asyncStale.childStillOwned, false);
    assert.deepEqual(asyncStale.currentIdentities, []);
  } finally {
    killGroup(child);
  }
});

test("one ownership resolution reads the table once", { skip: !POSIX }, async () => {
  const counter = countingPs();
  const child = spawnTree("sleep 30 & wait");
  try {
    await delay(200);
    const options = { processTableSource: counter.source };
    const snapshot = (await captureProcessTreeSnapshotAsync(child, options))!;
    assert.equal(counter.count(), 1);
    const loadTable = createProcessTableLoader(options);
    const ownership = await resolveCurrentOwnedIdentitiesAsync(child, snapshot.identities, options, true, loadTable);
    assert.equal(ownership.childStillOwned, true);
    assert.equal(counter.count(), 2, "root check, live capture and filter share one ps run");
  } finally {
    killGroup(child);
    rmSync(counter.dir, { recursive: true, force: true });
  }
});

test("an awaited termination runs ps once when SIGTERM is enough", { skip: !POSIX }, async () => {
  const counter = countingPs();
  const child = spawnTree("sleep 30 & wait");
  try {
    await delay(200);
    const result = await terminateProcessTreeAndWait(child, {
      processTableSource: counter.source,
      ownedProcessGroupId: child.pid!,
      forceAfterMs: 5_000,
    });
    assert.deepEqual(result.remainingPids, []);
    assert.equal(counter.count(), 1, "group snapshot and ownership share one ps run");
  } finally {
    killGroup(child);
    rmSync(counter.dir, { recursive: true, force: true });
  }
});

test("the force pass reads the table once more and kills a tree that ignores SIGTERM", { skip: !POSIX }, async () => {
  const counter = countingPs();
  const child = spawnTree("trap '' TERM; sleep 30 & wait");
  try {
    await delay(300);
    const snapshot = (await captureProcessTreeSnapshotAsync(child))!;
    const result = await terminateProcessTreeAndWait(child, {
      processTableSource: counter.source,
      snapshot,
      forceAfterMs: 200,
    });
    assert.deepEqual(result.remainingPids, []);
    assert.equal(counter.count(), 2, "first pass plus one force pass");
    for (const pid of snapshot.descendantPids) {
      assert.throws(() => process.kill(pid, 0), /ESRCH/);
    }
  } finally {
    killGroup(child);
    rmSync(counter.dir, { recursive: true, force: true });
  }
});

test("a force pass whose read ends after the wait settled signals nothing", { skip: !POSIX }, async () => {
  // Every ps run after the first takes 0.6 s, so the tree is gone before the force read returns.
  const counter = countingPs(1);
  const child = spawnTree("trap '' TERM; sleep 30 & wait");
  const originalKill = process.kill.bind(process);
  const lateSignals: Array<[number, NodeJS.Signals | number | undefined]> = [];
  let recording = false;
  const killMock = mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    if (recording && signal !== 0) lateSignals.push([pid, signal]);
    return originalKill(pid, signal);
  });
  try {
    await delay(300);
    const snapshot = (await captureProcessTreeSnapshotAsync(child))!;
    const waiting = terminateProcessTreeAndWait(child, { snapshot, forceAfterMs: 100, processTableSource: counter.source });
    const deadline = Date.now() + 3_000;
    while (counter.count() < 2 && Date.now() < deadline) await delay(10);
    assert.equal(counter.count(), 2, "the force read must have started before ending the tree");
    // The force read is now inside the delayed ps wrapper. End the tree from outside.
    originalKill(-child.pid!, "SIGKILL");
    recording = true;
    const result = await waiting;
    assert.deepEqual(result.remainingPids, []);
    await delay(800);
    assert.equal(counter.count(), 2, "the force read ran");
    assert.deepEqual(lateSignals, [], "no signal after the wait settled");
  } finally {
    killMock.mock.restore();
    killGroup(child);
    rmSync(counter.dir, { recursive: true, force: true });
  }
});

for (const pass of ["initial", "force"] as const) {
  test(`a timed out ${pass} table read cannot certify a live child as cleaned up`, { skip: !POSIX }, async () => {
    const counter = countingPs(pass === "initial" ? 0 : 1, 1.3);
    const child = spawnTree(pass === "initial" ? "exec sleep 30" : "trap '' TERM; exec sleep 30");
    const { warnings, log } = recordingLog();
    try {
      await delay(150);
      const snapshot = (await captureProcessTreeSnapshotAsync(child))!;
      const result = await terminateProcessTreeAndWait(child, {
        processTableSource: { ...counter.source, procRoot: join(counter.dir, "no-proc") },
        log, snapshot: pass === "initial" ? undefined : snapshot, forceAfterMs: 50, waitAfterForceMs: 50,
      });
      assert.ok(warnings.length > 0, "the slow ps exceeded the real timeout");
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
      assert.doesNotThrow(() => process.kill(child.pid!, 0));
      assert.deepEqual(result.remainingPids, [child.pid]);
    } finally {
      killGroup(child);
      rmSync(counter.dir, { recursive: true, force: true });
    }
  });
}

test("a failed read reports live descendants without signalling a stale group", { skip: !POSIX }, async () => {
  const counter = countingPs();
  const child = spawnTree("sleep 30 & wait");
  try {
    await delay(200);
    const snapshot = (await captureProcessTreeSnapshotAsync(child))!;
    assert.equal(snapshot.descendantPids.length, 1);
    const { remainingPids } = await terminateProcessTreeAndWait(child, {
      snapshot,
      processTableSource: {
        ...counter.source,
        psCommand: join(counter.dir, "missing-ps"),
        procRoot: join(counter.dir, "no-proc"),
      },
    });
    assert.deepEqual(remainingPids, [child.pid, ...snapshot.descendantPids]);
    for (const pid of remainingPids) assert.doesNotThrow(() => process.kill(pid, 0));
  } finally {
    killGroup(child);
    rmSync(counter.dir, { recursive: true, force: true });
  }
});

test("an exited leader with no saved snapshot cannot hide a live group on a failed read", { skip: !POSIX }, async () => {
  const child = spawnTree("sleep 30 & exit 0");
  try {
    await once(child, "exit");
    assert.ok(child.pid && child.pid > 1);
    const processTableSource = { platform: "darwin" as const, psCommand: MISSING_PS, procRoot: "/proc" };
    const result = await terminateProcessTreeAndWait(child, {
      ownedProcessGroupId: child.pid, processTableSource,
    });
    assert.equal(result.unverifiedProcessGroupId, child.pid);
    assert.deepEqual(result.remainingPids, [], "the exited leader is not a live PID");
    assert.doesNotThrow(() => process.kill(-child.pid!, 0), "the group must only be observed");
    const unowned = await terminateProcessTreeAndWait(child, { processTableSource });
    assert.deepEqual(unowned, { remainingPids: [] });
  } finally {
    killGroup(child);
  }
});

test("a member born after the last snapshot is reported after the leader exits", { skip: !POSIX }, async () => {
  const child = spawn("/bin/sh", ["-c", "read start && { sleep 30 & exit 0; }"], {
    detached: true, stdio: ["pipe", "ignore", "ignore"],
  });
  try {
    assert.ok(child.pid && child.pid > 1);
    const snapshot = await captureProcessTreeSnapshotAsync(child);
    assert.ok(snapshot);
    assert.deepEqual(snapshot.descendantPids, []);
    const exit = once(child, "exit");
    child.stdin.end("start\n");
    await exit;
    const group = await captureProcessGroupSnapshotAsync(child.pid);
    assert.ok(group?.identities.length, "current table includes the new group member");
    const result = await terminateProcessTreeAndWait(child, {
      snapshot, ownedProcessGroupId: child.pid, forceAfterMs: 50,
    });
    assert.deepEqual(result, { remainingPids: [], unverifiedProcessGroupId: child.pid });
    assert.doesNotThrow(() => process.kill(-child.pid!, 0), "no additional signal authority");
    assert.deepEqual(await terminateProcessTreeAndWait(child, { snapshot }), { remainingPids: [] });
  } finally {
    killGroup(child);
  }
});
