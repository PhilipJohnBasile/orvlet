// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/temporary-sessions.test.ts
// specs/temporary-chat.md: markers survive until a purge, per-session files are removed, and a sweep
// touches only chats of this process (shutdown) or of processes that are gone (next start).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isRememberedTemporarySession,
  listRememberedTemporarySessionIds,
  purgeTemporarySession,
  rememberTemporarySession,
  sweepTemporarySessions,
} from "../src/orvlet-protocol/temporary-sessions.ts";

test("remember, purge and sweep temporary sessions by owning process", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-temp-sessions-"));
  const purgedFromStore: string[] = [];
  const sessionStore = {
    purgeTemporarySession: async (sessionId: string) => {
      purgedFromStore.push(sessionId);
      return { sessionIds: [sessionId, `${sessionId}_child`] };
    },
  };
  try {
    await rememberTemporarySession(root, "ses_mine");
    await rememberTemporarySession(root, "ses_other_alive");
    await rememberTemporarySession(root, "ses_orphan");
    // Another live process (the test runner's parent) owns one; a dead pid owns another.
    await writeFile(join(root, "temporary-sessions", "ses_other_alive"), `${process.ppid}\n`);
    await writeFile(join(root, "temporary-sessions", "ses_orphan"), "2147483646\n");
    await assert.rejects(rememberTemporarySession(root, "../escape"));
    assert.equal(await isRememberedTemporarySession(root, "ses_mine"), true);
    assert.deepEqual([...(await listRememberedTemporarySessionIds(root))].sort(), [
      "ses_mine",
      "ses_orphan",
      "ses_other_alive",
    ]);

    for (const id of ["ses_mine", "ses_mine_child"]) {
      await mkdir(join(root, "exec", id), { recursive: true });
      await writeFile(join(root, "exec", id, "out.log"), "output");
      await mkdir(join(root, "artifacts", id), { recursive: true });
      // Copies derived from image, PDF and video attachments.
      for (const cache of ["image-cache", "pdf-cache", "video-cache"]) {
        await mkdir(join(root, cache, id), { recursive: true });
        await writeFile(join(root, cache, id, "derived.bin"), "attachment");
      }
    }
    await mkdir(join(root, "rollout"), { recursive: true });
    await writeFile(join(root, "rollout", "model-io-ses_mine.jsonl"), "{}");
    await writeFile(join(root, "rollout", "model-io-ses_kept.jsonl"), "{}");

    // Next start: only the chat whose process is gone.
    assert.equal(await sweepTemporarySessions({ cliStorageRoot: root, sessionStore }, "orphaned"), 1);
    assert.deepEqual(purgedFromStore, ["ses_orphan"]);

    // Shutdown: only this process's chats; child session directories go too.
    assert.equal(await sweepTemporarySessions({ cliStorageRoot: root, sessionStore }, "own"), 1);
    assert.deepEqual(purgedFromStore, ["ses_orphan", "ses_mine"]);
    await assert.rejects(stat(join(root, "exec", "ses_mine")));
    await assert.rejects(stat(join(root, "exec", "ses_mine_child")));
    await assert.rejects(stat(join(root, "artifacts", "ses_mine")));
    for (const cache of ["image-cache", "pdf-cache", "video-cache"]) {
      await assert.rejects(stat(join(root, cache, "ses_mine")), `${cache} is purged`);
      await assert.rejects(stat(join(root, cache, "ses_mine_child")), `${cache} of a child is purged`);
    }
    await assert.rejects(stat(join(root, "rollout", "model-io-ses_mine.jsonl")));
    await stat(join(root, "rollout", "model-io-ses_kept.jsonl"));
    assert.deepEqual(await readdir(join(root, "temporary-sessions")), ["ses_other_alive"]);

    await purgeTemporarySession({ cliStorageRoot: root, sessionStore }, "ses_other_alive");
    assert.deepEqual(await readdir(join(root, "temporary-sessions")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a purge and a shutdown sweep ask the engine to wipe every session of the chat, and a failed wipe never blocks the purge", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-temp-wipe-"));
  const wiped: string[][] = [];
  const sessionStore = {
    purgeTemporarySession: async (sessionId: string) => ({ sessionIds: [sessionId, `${sessionId}_child`] }),
  };
  const summary = { sessions: 1, requests: 2, completed: 2, failed: 0, keptEntriesDropped: 2, diskFiles: 0, diskBytes: 0, diskVerifiedZero: 0, diskFailed: 0 };
  try {
    await rememberTemporarySession(root, "ses_wipe");
    assert.equal(
      await sweepTemporarySessions({ cliStorageRoot: root, sessionStore, wipeEngineCaches: async (ids) => (wiped.push([...ids]), summary) }, "own"),
      1,
    );
    assert.deepEqual(wiped, [["ses_wipe", "ses_wipe_child"]]);
    assert.deepEqual(await readdir(join(root, "temporary-sessions")), []);

    await rememberTemporarySession(root, "ses_broken");
    await purgeTemporarySession(
      { cliStorageRoot: root, sessionStore, wipeEngineCaches: async () => { throw new Error("engine gone"); } },
      "ses_broken",
    );
    assert.deepEqual(await readdir(join(root, "temporary-sessions")), [], "the marker is removed although the engine could not be reached");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a slow engine never holds the quit sweep past its budget", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-temp-wipe-slow-"));
  const sessionStore = {
    purgeTemporarySession: async (sessionId: string) => ({ sessionIds: [sessionId] }),
  };
  const budgets: number[] = [];
  // An engine that accepts the wipe and answers only after 3 seconds.
  const slowWipe = async (_ids: readonly string[], options?: { timeoutMs?: number }) => {
    budgets.push(options?.timeoutMs ?? -1);
    // Unreferenced: the slow fake answer must not keep the file's process alive after the test.
    await new Promise((resolve) => setTimeout(resolve, 3_000).unref());
    return { sessions: 1, requests: 1, completed: 1, failed: 0, keptEntriesDropped: 1, diskFiles: 0, diskBytes: 0, diskVerifiedZero: 0, diskFailed: 0 };
  };
  try {
    await rememberTemporarySession(root, "ses_quit_a");
    await rememberTemporarySession(root, "ses_quit_b");
    const started = Date.now();
    assert.equal(await sweepTemporarySessions({ cliStorageRoot: root, sessionStore, wipeEngineCaches: slowWipe }, "own"), 2);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 400, "two chats purged inside the 400 ms cleanup step: " + elapsed + " ms");
    assert.ok(budgets.every((budget) => budget > 0 && budget <= 100), JSON.stringify(budgets));
    assert.deepEqual(await readdir(join(root, "temporary-sessions")), [], "both markers are removed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
