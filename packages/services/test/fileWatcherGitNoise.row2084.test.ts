// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFileWatcherService, isHostGitReadNoise, isWatchLimitError } from "../src/fileWatcher/fileWatcherService.js";

test("host git read noise is recognized, real changes are not", () => {
  for (const noisy of ["/r/.git/index.lock", "/r/.git/objects/ab/cdef", "/r/.git/gc.log", "/r/.git/fsmonitor--daemon/x", "C:\\r\\.git\\index.lock"]) {
    assert.equal(isHostGitReadNoise(noisy), true, noisy);
  }
  for (const real of ["/r/.git/HEAD", "/r/.git/index", "/r/.git/refs/heads/main", "/r/src/index.lock", "/r/src/a.ts", "/r/.git/modules/x/index.lock"]) {
    assert.equal(isHostGitReadNoise(real), false, real);
  }
});

test("watch-limit errors are recognized by code", () => {
  assert.equal(isWatchLimitError(Object.assign(new Error("x"), { code: "ENOSPC" })), true);
  assert.equal(isWatchLimitError(Object.assign(new Error("x"), { code: "EMFILE" })), true);
  assert.equal(isWatchLimitError(Object.assign(new Error("x"), { code: "ENOENT" })), false);
  assert.equal(isWatchLimitError(null), false);
});

test("a live watcher ignores a git lock file write but reports a real change", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-watch-")));
  const service = createFileWatcherService();
  try {
    await mkdir(join(dir, ".git"));
    const { id } = await service.watch({ path: dir, recursive: true });
    const events: Array<{ changedPath?: string }> = [];
    const sub = service.onDynamicChange(id)((event) => events.push(event));
    // FSEvents may still deliver the directory creation that preceded the watch; let it settle first.
    await new Promise((resolve) => setTimeout(resolve, 500));
    events.length = 0;
    await writeFile(join(dir, ".git", "index.lock"), "");
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(events.length, 0, "lock file write must not fire");
    await writeFile(join(dir, "real.txt"), "x");
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.ok(events.length >= 1, "real change fires");
    sub.dispose();
    await service.unwatch({ id });
  } finally {
    service.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the host's own git status read does not fire the repository watcher", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { utimes } = await import("node:fs/promises");
  const { createGitCommandProvider } = await import("../src/git/providers/gitCommandProvider.js");
  const run = promisify(execFile);
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-watch-git-")));
  const service = createFileWatcherService();
  try {
    const git = (...args: string[]) => run("git", args, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" } });
    await git("init", "-q", "-b", "main");
    await git("config", "commit.gpgsign", "false");
    await writeFile(join(dir, "a.txt"), "a\n");
    await git("add", ".");
    await git("commit", "-q", "-m", "initial");
    // A stale stat makes an ordinary `git status` want to refresh the index; the host's read must not.
    const later = new Date(Date.now() + 5_000);
    await utimes(join(dir, "a.txt"), later, later);
    const { id } = await service.watch({ path: dir, recursive: true });
    const events: unknown[] = [];
    const sub = service.onDynamicChange(id)((event) => events.push(event));
    await new Promise((resolve) => setTimeout(resolve, 600));
    events.length = 0;
    const provider = createGitCommandProvider();
    for (let i = 0; i < 3; i += 1) await provider.run({ cwd: dir, args: ["status", "--porcelain"] });
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(events.length, 0, `host git reads fired ${events.length} watcher events`);
    sub.dispose();
    await service.unwatch({ id });
  } finally {
    service.disposeAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an exhausted OS watch limit fails clearly at start and reports degraded once at runtime, without retrying", async () => {
  const { EventEmitter } = await import("node:events");
  const limit = () => Object.assign(new Error("ENOSPC: System limit for number of file watchers reached"), { code: "ENOSPC" });
  const failing = createFileWatcherService({
    watchImpl: (() => {
      throw limit();
    }) as never,
  });
  await assert.rejects(failing.watch({ path: "/x" }), /file watch limit is exhausted/u);

  let starts = 0;
  const handle = Object.assign(new EventEmitter(), { close() {} });
  const running = createFileWatcherService({
    watchImpl: (() => {
      starts += 1;
      return handle;
    }) as never,
  });
  const { id } = await running.watch({ path: "/x" });
  const events: Array<{ degraded?: string }> = [];
  running.onDynamicChange(id)((event) => events.push(event));
  handle.emit("error", limit());
  assert.deepEqual(events.map((event) => event.degraded), ["watch-limit"]);
  assert.equal(starts, 1, "no retry");
  running.disposeAll();
});
