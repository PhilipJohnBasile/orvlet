// Run with: pnpm exec tsx --test packages/services/test/fileServiceAndWatcherHardening.row3318.test.ts
// FileService normalized-path coalescing, bounded libuv slot cap (< 4), stale-flight eviction +
// FileWatcher anti-starvation, inode identity verification, and preserved watch-limit/git-noise filters
// (specs/file-watcher.md, row 3318).
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Dirent, Stats, WatchListener } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { FileWatchEvent } from "@orvlet/shared";
import { createFileService } from "../src/file/fileService.js";
import { createFileWatcherService } from "../src/fileWatcher/fileWatcherService.js";

function fakeDirent(name: string, kind: "file" | "directory"): Dirent {
  return {
    name,
    isDirectory: () => kind === "directory",
    isFile: () => kind === "file",
    isSymbolicLink: () => false,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
    parentPath: "",
    path: "",
  } as unknown as Dirent;
}

function fakeStats(dev: number, ino: number, isDir = true): Stats {
  return {
    dev,
    ino,
    isDirectory: () => isDir,
  } as unknown as Stats;
}

test("FileService.readdir coalesces in-flight calls per normalized path and never caches settled results", async () => {
  let calls = 0;
  const deferreds: Array<{
    path: string;
    resolve: (entries: Dirent[]) => void;
    reject: (error: Error) => void;
  }> = [];

  const fileService = createFileService({
    stalledDirectoryReadThresholdMs: 30_000,
    readdirEntries: (path) => {
      calls += 1;
      return new Promise<Dirent[]>((resolve, reject) => {
        deferreds.push({ path, resolve, reject });
      });
    },
  });

  // 1. Concurrent callers for equivalent path forms coalesce onto one single in-flight readdir.
  const first = fileService.readdir({ path: "/workspace/src" });
  const trailingSlash = fileService.readdir({ path: "/workspace/src/" });
  const dotSegment = fileService.readdir({ path: "/workspace/src/." });
  assert.equal(calls, 1);

  // 2. A distinct path starts its own concurrent read (slot 2 of default cap 2).
  const other = fileService.readdir({ path: "/workspace/docs" });
  assert.equal(calls, 2);
  deferreds[1]!.resolve([fakeDirent("readme.md", "file")]);
  assert.deepEqual(
    (await other).map((entry) => entry.name),
    ["readme.md"],
  );

  // 3. Settling resolves every coalesced caller and clears tracking immediately.
  deferreds[0]!.resolve([fakeDirent("index.ts", "file")]);
  const [firstEntries, trailingEntries, dotEntries] = await Promise.all([
    first,
    trailingSlash,
    dotSegment,
  ]);
  assert.deepEqual(
    firstEntries.map((entry) => entry.name),
    ["index.ts"],
  );
  assert.deepEqual(
    trailingEntries.map((entry) => entry.name),
    ["index.ts"],
  );
  assert.deepEqual(
    dotEntries.map((entry) => entry.name),
    ["index.ts"],
  );

  // 4. Post-settlement reads are NOT cached; a new call immediately invokes readdir again.
  const afterSettle = fileService.readdir({ path: "/workspace/src" });
  assert.equal(calls, 3);
  deferreds[2]!.resolve([fakeDirent("updated.ts", "file")]);
  assert.deepEqual(
    (await afterSettle).map((entry) => entry.name),
    ["updated.ts"],
  );

  // 5. Rejections also propagate to coalesced callers and clear tracking immediately.
  const failingA = fileService.readdir({ path: "/broken" });
  const failingB = fileService.readdir({ path: "/broken/" });
  assert.equal(calls, 4);
  deferreds[3]!.reject(new Error("EIO"));
  await assert.rejects(() => failingA, /EIO/u);
  await assert.rejects(() => failingB, /EIO/u);

  const retry = fileService.readdir({ path: "/broken" });
  assert.equal(calls, 5);
  deferreds[4]!.resolve([fakeDirent("back.txt", "file")]);
  assert.deepEqual(
    (await retry).map((entry) => entry.name),
    ["back.txt"],
  );
});

test("FileService.readdir enforces bounded active slot cap (< 4 libuv threads) and coalesces queued paths", async () => {
  let active = 0;
  let peakActive = 0;
  let startedCount = 0;
  const startedOrder: string[] = [];
  const pendingByPath = new Map<string, (entries: Dirent[]) => void>();

  const fileService = createFileService({
    maxConcurrentDirectoryReads: 2,
    stalledDirectoryReadThresholdMs: 30_000,
    readdirEntries: (path) => {
      active += 1;
      startedCount += 1;
      peakActive = Math.max(peakActive, active);
      startedOrder.push(path);
      return new Promise<Dirent[]>((resolve) => {
        pendingByPath.set(path, (entries) => {
          active -= 1;
          pendingByPath.delete(path);
          resolve(entries);
        });
      });
    },
  });

  // Start 5 distinct directory reads plus duplicate callers for queued paths /d3 and /d4.
  const p1 = fileService.readdir({ path: "/d1" });
  const p2 = fileService.readdir({ path: "/d2" });
  const p3 = fileService.readdir({ path: "/d3" });
  const p3Dup = fileService.readdir({ path: "/d3/" });
  const p4 = fileService.readdir({ path: "/d4" });
  const p4Dup = fileService.readdir({ path: "/d4/." });
  const p5 = fileService.readdir({ path: "/d5" });

  // Only 2 slots may be active simultaneously (strictly below Node's 4 libuv threads).
  assert.equal(active, 2);
  assert.equal(peakActive, 2);
  assert.deepEqual(startedOrder, ["/d1", "/d2"]);

  // Release /d1 -> /d3 starts immediately (FIFO), active remains capped at 2.
  pendingByPath.get("/d1")!([fakeDirent("f1.txt", "file")]);
  assert.deepEqual(
    (await p1).map((entry) => entry.name),
    ["f1.txt"],
  );
  assert.equal(active, 2);
  assert.deepEqual(startedOrder, ["/d1", "/d2", "/d3"]);

  // Release /d2 -> /d4 starts.
  pendingByPath.get("/d2")!([fakeDirent("f2.txt", "file")]);
  assert.deepEqual(
    (await p2).map((entry) => entry.name),
    ["f2.txt"],
  );
  assert.equal(active, 2);
  assert.deepEqual(startedOrder, ["/d1", "/d2", "/d3", "/d4"]);

  // Release /d3 -> resolves BOTH p3 and coalesced p3Dup, and starts /d5.
  pendingByPath.get("/d3")!([fakeDirent("f3.txt", "file")]);
  const [r3, r3Dup] = await Promise.all([p3, p3Dup]);
  assert.deepEqual(
    r3.map((entry) => entry.name),
    ["f3.txt"],
  );
  assert.deepEqual(
    r3Dup.map((entry) => entry.name),
    ["f3.txt"],
  );
  assert.deepEqual(startedOrder, ["/d1", "/d2", "/d3", "/d4", "/d5"]);

  pendingByPath.get("/d4")!([fakeDirent("f4.txt", "file")]);
  pendingByPath.get("/d5")!([fakeDirent("f5.txt", "file")]);
  const [r4, r4Dup, r5] = await Promise.all([p4, p4Dup, p5]);
  assert.deepEqual(
    r4.map((entry) => entry.name),
    ["f4.txt"],
  );
  assert.deepEqual(
    r4Dup.map((entry) => entry.name),
    ["f4.txt"],
  );
  assert.deepEqual(
    r5.map((entry) => entry.name),
    ["f5.txt"],
  );

  // Peak active never exceeded 2, and queued duplicates never triggered extra readdir calls.
  assert.equal(peakActive, 2);
  assert.equal(active, 0);
  assert.equal(startedCount, 5);
});

test("FileService.readdir evicts stale flights past deadline, frees slots for queued directories, and allows fresh retry", async () => {
  // Part A: real timer eviction frees a wedged slot for a queued healthy directory and ignores late settlement.
  let resolveHung: ((entries: Dirent[]) => void) | undefined;
  let calls = 0;
  const timedService = createFileService({
    maxConcurrentDirectoryReads: 1,
    stalledDirectoryReadThresholdMs: 40,
    readdirEntries: (path) => {
      calls += 1;
      if (path === "/hung" && calls === 1) {
        return new Promise<Dirent[]>((resolve) => {
          resolveHung = resolve;
        });
      }
      return Promise.resolve([fakeDirent(`ok-${calls}.txt`, "file")]);
    },
  });

  const hungA = timedService.readdir({ path: "/hung" });
  const hungB = timedService.readdir({ path: "/hung/" });
  const queuedHealthy = timedService.readdir({ path: "/healthy" });

  await assert.rejects(() => hungA, /timed out after 40ms/u);
  await assert.rejects(() => hungB, /timed out after 40ms/u);

  // Once /hung is evicted, its slot is freed and queued /healthy completes promptly.
  assert.deepEqual(
    (await queuedHealthy).map((entry) => entry.name),
    ["ok-2.txt"],
  );

  // Late settlement of the original hung OS read is ignored safely without corrupting state.
  assert.ok(resolveHung);
  resolveHung([fakeDirent("too-late.txt", "file")]);

  // A subsequent retry of /hung starts fresh and succeeds once the mount recovers.
  assert.deepEqual(
    (await timedService.readdir({ path: "/hung" })).map((entry) => entry.name),
    ["ok-3.txt"],
  );

  // Part B: wall-clock eviction via injected `now` clock.
  let currentTime = 1_000;
  let clockCalls = 0;
  const clockService = createFileService({
    now: () => currentTime,
    stalledDirectoryReadThresholdMs: 30_000,
    readdirEntries: () => {
      clockCalls += 1;
      if (clockCalls === 1) {
        return new Promise<Dirent[]>(() => undefined);
      }
      return Promise.resolve([fakeDirent("recovered.txt", "file")]);
    },
  });

  const stale = clockService.readdir({ path: "/mount" });
  currentTime = 31_000;
  // Calling after the stale deadline evicts the hung flight and starts a fresh read.
  const fresh = clockService.readdir({ path: "/mount" });
  await assert.rejects(() => stale, /timed out after 30000ms/u);
  assert.deepEqual(
    (await fresh).map((entry) => entry.name),
    ["recovered.txt"],
  );
  assert.equal(clockCalls, 2);
});

test("FileWatcherService flushes under continuous writes via maxWaitMs without starving subscribers", async () => {
  let listener: WatchListener<string> | undefined;
  let closed = false;
  const handle = Object.assign(new EventEmitter(), {
    close() {
      closed = true;
    },
  });

  const watcher = createFileWatcherService({
    debounceMs: 80,
    maxWaitMs: 140,
    statPath: (async () => fakeStats(1, 100, true)) as never,
    watchImpl: ((_path: string, _opts: unknown, cb: WatchListener<string>) => {
      listener = cb;
      return handle;
    }) as never,
  });

  try {
    const { id } = await watcher.watch({ path: "/continuous" });
    const events: FileWatchEvent[] = [];
    const sub = watcher.onDynamicChange(id)((event) => events.push(event));

    // Emit changes every 25 ms (< debounceMs=80 ms) for 250 ms (> maxWaitMs=140 ms).
    // Trailing debounce alone would never fire during the burst; maxWaitMs guarantees flush.
    assert.ok(listener);
    for (let tick = 0; tick < 10; tick += 1) {
      listener("change", `file-${tick}.ts`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(
      events.length >= 1,
      `expected at least 1 anti-starvation flush during continuous writes, got ${events.length}`,
    );

    // After the burst stops, the remaining batch flushes after debounceMs.
    await new Promise((resolve) => setTimeout(resolve, 130));
    assert.ok(events.length >= 2);
    assert.equal(closed, false);
    sub.dispose();
    await watcher.unwatch({ id });
    assert.equal(closed, true);
  } finally {
    watcher.disposeAll();
  }
});

test("FileWatcherService verifies (dev, ino, isDirectory) on rename flush, preserves git-noise and watch-limit handling, and closes on displaced inode", async () => {
  let listener: WatchListener<string> | undefined;
  let closed = false;
  let statCalls = 0;
  let currentIdentity: { dev: number; ino: number; isDir: boolean } | null = {
    dev: 7,
    ino: 42,
    isDir: true,
  };
  const handle = Object.assign(new EventEmitter(), {
    close() {
      closed = true;
    },
  });

  const watcher = createFileWatcherService({
    debounceMs: 30,
    maxWaitMs: 100,
    statPath: (async () => {
      statCalls += 1;
      if (!currentIdentity) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return fakeStats(currentIdentity.dev, currentIdentity.ino, currentIdentity.isDir);
    }) as never,
    watchImpl: ((_path: string, _opts: unknown, cb: WatchListener<string>) => {
      listener = cb;
      return handle;
    }) as never,
  });

  try {
    const { id } = await watcher.watch({ path: "/repo" });
    assert.equal(statCalls, 1);
    const events: FileWatchEvent[] = [];
    const sub = watcher.onDynamicChange(id)((event) => events.push(event));
    assert.ok(listener);

    // 1. Git lockfile rename noise is dropped before scheduling or triggering stat.
    listener("rename", ".git/index.lock");
    listener("change", ".git/objects/pack/pack-1.idx");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(events.length, 0);
    assert.equal(statCalls, 1);

    // 2. Same-inode rename (child file created/renamed) verifies once and keeps watcher alive.
    listener("rename", "src/a.ts");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(statCalls, 2);
    assert.equal(closed, false);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.changedPath, "/repo/src/a.ts");

    // 3. Replaced directory (different inode) emits one final unknown-path event and closes watcher.
    currentIdentity = { dev: 7, ino: 999, isDir: true };
    listener("rename", "src/stale.ts");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(statCalls, 3);
    assert.equal(closed, true);
    assert.equal(events.length, 2);
    assert.deepEqual(events[1], { dirPath: "/repo" });

    // 4. Subsequent events from the displaced watcher handle are ignored.
    listener("change", "src/ignored.ts");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(events.length, 2);
    sub.dispose();
  } finally {
    watcher.disposeAll();
  }

  // 5. Watch-limit errors (ENOSPC/EMFILE) still emit degraded: "watch-limit" and clean up without retry.
  let limitClosed = false;
  const limitHandle = Object.assign(new EventEmitter(), {
    close() {
      limitClosed = true;
    },
  });
  const limitWatcher = createFileWatcherService({
    statPath: (async () => fakeStats(1, 2, true)) as never,
    watchImpl: (() => limitHandle) as never,
  });
  try {
    const { id } = await limitWatcher.watch({ path: "/limited" });
    const limitEvents: FileWatchEvent[] = [];
    const sub = limitWatcher.onDynamicChange(id)((event) => limitEvents.push(event));
    limitHandle.emit("error", Object.assign(new Error("no space"), { code: "ENOSPC" }));
    assert.equal(limitClosed, true);
    assert.deepEqual(limitEvents, [{ dirPath: "/limited", degraded: "watch-limit" }]);
    sub.dispose();
  } finally {
    limitWatcher.disposeAll();
  }

  // Synchronous EMFILE on watch() throws an actionable watch-limit message.
  const emfileWatcher = createFileWatcherService({
    statPath: (async () => fakeStats(1, 2, true)) as never,
    watchImpl: (() => {
      throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
    }) as never,
  });
  try {
    await assert.rejects(
      () => emfileWatcher.watch({ path: "/emfile" }),
      /file watch limit is exhausted/u,
    );
  } finally {
    emfileWatcher.disposeAll();
  }
});

test("FileWatcherService detects real directory move+recreate on disk and stops watching the displaced inode", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-watch-inode-")));
  const watchedDir = join(root, "target");
  const movedDir = join(root, "moved");
  await mkdir(watchedDir);

  const service = createFileWatcherService({ debounceMs: 50, maxWaitMs: 200 });
  try {
    const { id } = await service.watch({ path: watchedDir, recursive: true });
    const events: FileWatchEvent[] = [];
    const sub = service.onDynamicChange(id)((event) => events.push(event));

    // Allow initial OS watcher settle.
    await new Promise((resolve) => setTimeout(resolve, 250));
    events.length = 0;

    // Move the watched directory aside and replace it with a fresh directory (new inode) at the same path.
    await rename(watchedDir, movedDir);
    await mkdir(watchedDir);
    // Trigger an event inside the displaced directory so the old FSEvents/kqueue watch fires a rename/change.
    await writeFile(join(movedDir, "trigger.txt"), "x", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 400));

    // After the watcher closed on identity mismatch, further writes in the displaced dir must not fire.
    const countAfterSwap = events.length;
    await writeFile(join(movedDir, "after-close.txt"), "y", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.ok(countAfterSwap >= 1, "expected final event after watched directory was replaced");
    assert.equal(
      events.length,
      countAfterSwap,
      "displaced directory writes must not fire after watcher closed",
    );
    sub.dispose();
  } finally {
    service.disposeAll();
    await rm(root, { recursive: true, force: true });
  }
});
