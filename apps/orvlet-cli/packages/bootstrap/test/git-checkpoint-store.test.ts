// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/git-checkpoint-store.test.ts
// Row 3408 (specs/trajectory-time-travel-row3408.md, "Where checkpoints are kept", "Turning checkpoints
// off", "Limits", "Expiry and cleanup"): Orvlet's own checkpoint store on real repositories. The user's
// repository gets no object or ref; the off switch takes nothing; the byte limit and an ended capture
// record no checkpoint; the sweep removes expired and orphaned checkpoints and stores of moved
// repositories, and keeps live ones.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createTurnWorktreeTreePort } from "../src/orvlet-protocol/turn-worktree-tree-port.ts";
import { CHECKPOINT_STORE_MARKER, resetCheckpointStoresForTests } from "../src/orvlet-protocol/git-checkpoint-store.ts";
import { CHECKPOINT_MAX_AGE_MS, sweepCheckpointStores, type CheckpointTaskState } from "../src/orvlet-protocol/git-checkpoint-sweep.ts";
import { checkpointTaskState } from "../src/app/git-checkpoint-task-state.ts";
import { deleteWithCheckpointRefs, checkpointRefSegment } from "../src/orvlet-protocol/git-step-checkpoint-files.ts";

const run = promisify(execFile);
const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, env: ENV })).stdout;
const exists = (path: string) => stat(path).then(() => true, () => false);

async function fixture(): Promise<{ base: string; root: string; storeRoot: string }> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-checkpoint-store-")));
  const root = join(base, "repo");
  await mkdir(root);
  await git(root, "init", "-q", "-b", "main");
  await writeFile(join(root, "a.txt"), "A0\n");
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "initial");
  resetCheckpointStoresForTests();
  return { base, root, storeRoot: join(base, "orvlet-data", "checkpoints") };
}

const key = (at: number, sequence: number) => `${at.toString(36)}-${sequence}`;

test("captures write only to Orvlet's store; the user's objects and refs stay as they were", { timeout: 60_000 }, async () => {
  const { base, root, storeRoot } = await fixture();
  try {
    const objects = await git(root, "count-objects", "-v");
    const refs = await git(root, "for-each-ref");
    await writeFile(join(root, "a.txt"), "A1 never committed\n");
    await writeFile(join(root, "new.txt"), "untracked work\n");
    const port = createTurnWorktreeTreePort({ storeRoot });
    const result = await port.checkpoint!(root, `refs/orvlet/checkpoints/task_a/${key(Date.now(), 1)}`, "Orvlet checkpoint (step)");
    assert.ok(result.ok, JSON.stringify(result));
    if (!result.ok) return;
    assert.equal(await git(root, "count-objects", "-v"), objects, "no new object in the user's repository");
    assert.equal(await git(root, "for-each-ref"), refs, "no new ref in the user's repository");
    assert.equal(await exists(join(root, ".git", "logs", "refs", "orvlet")), false, "no reflog in the user's repository");
    // The store: bare, no hooks, its marker, alternates naming the user's objects, gc off.
    const store = result.store!;
    assert.equal((await git(store, "rev-parse", "--is-bare-repository")).trim(), "true");
    assert.deepEqual(await readdir(join(store, "hooks")).catch(() => []), []);
    assert.ok(await exists(join(store, CHECKPOINT_STORE_MARKER)));
    assert.equal((await git(store, "config", "gc.auto")).trim(), "0");
    const alternates = (await git(store, "rev-parse", "--git-path", "objects/info/alternates")).trim();
    assert.ok(alternates.length > 0);
    assert.equal((await git(store, "cat-file", "-p", `${result.commit}:new.txt`)), "untracked work\n");
    // A push of every ref, as `git push --mirror` would send, has nothing of the checkpoint.
    assert.equal((await git(root, "rev-list", "--all")).includes(result.commit), false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("the off switch takes nothing and opens no store", { timeout: 60_000 }, async () => {
  const { base, root, storeRoot } = await fixture();
  try {
    const asked: unknown[] = [];
    const port = createTurnWorktreeTreePort({
      storeRoot,
      checkpointsEnabled: async (workspace) => {
        asked.push(workspace);
        return false;
      },
    });
    const workspace = { workspacePath: root, workspaceIdentity: "remote:box/repo" };
    const result = await port.checkpoint!(root, `refs/orvlet/checkpoints/task_b/${key(Date.now(), 1)}`, "x", { workspace });
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.off, true);
    assert.deepEqual(asked, [workspace], "the setting is asked with the task's workspace identity");
    assert.equal(await exists(storeRoot), false, "no store was created");
    const failing = createTurnWorktreeTreePort({ storeRoot, checkpointsEnabled: async () => Promise.reject(new Error("unreadable")) });
    const refused = await failing.checkpoint!(root, `refs/orvlet/checkpoints/task_b/${key(Date.now(), 2)}`, "x");
    assert.equal(!refused.ok && refused.off, true, "a setting that cannot be read means off");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("over the byte limit, or ended by its time limit, a capture records no checkpoint", { timeout: 60_000 }, async () => {
  const { base, root, storeRoot } = await fixture();
  try {
    const port = createTurnWorktreeTreePort({ storeRoot });
    await writeFile(join(root, "a.txt"), Buffer.alloc(300 * 1024, 1));
    await writeFile(join(root, "big-new.bin"), Buffer.alloc(400 * 1024, 2));
    const ref = `refs/orvlet/checkpoints/task_c/${key(Date.now(), 1)}`;
    const over = await port.checkpoint!(root, ref, "x", { maxNewBytes: 512 * 1024 });
    assert.equal(over.ok, false);
    assert.equal(over.ok ? "" : over.reason, "No checkpoint was taken: 0.7 MB of changed and untracked files, over the 0.5 MB limit.");
    const under = await port.checkpoint!(root, ref, "x", { maxNewBytes: 1024 * 1024 });
    assert.ok(under.ok, JSON.stringify(under));

    const ended = new AbortController();
    ended.abort();
    const aborted = await port.checkpoint!(root, `refs/orvlet/checkpoints/task_c/${key(Date.now(), 2)}`, "x", { signal: ended.signal });
    assert.equal(aborted.ok, false);
    const store = under.ok ? under.store! : "";
    assert.equal((await git(store, "for-each-ref", "--format=%(refname)")).trim(), ref, "only the capture under the limit was kept");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("the sweep removes expired and orphaned checkpoints, half-made and moved stores, and keeps live ones", { timeout: 120_000 }, async () => {
  const { base, root, storeRoot } = await fixture();
  try {
    const port = createTurnWorktreeTreePort({ storeRoot });
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    const refs = {
      expired: `refs/orvlet/checkpoints/task_live/${key(now - CHECKPOINT_MAX_AGE_MS - hour, 1)}`,
      live: `refs/orvlet/checkpoints/task_live/${key(now - 2 * hour, 2)}`,
      unrecordedOld: `refs/orvlet/checkpoints/task_live/${key(now - 2 * hour, 3)}`,
      unrecordedNew: `refs/orvlet/checkpoints/task_live/${key(now - 60_000, 4)}`,
      deletedTask: `refs/orvlet/checkpoints/task_gone/${key(now - 60_000, 1)}`,
      unknownTask: `refs/orvlet/checkpoints/${checkpointRefSegment("task with spaces")}/${key(now - 2 * hour, 1)}`,
    };
    let store = "";
    for (const ref of Object.values(refs)) {
      const result = await port.checkpoint!(root, ref, "x");
      assert.ok(result.ok, JSON.stringify(result));
      if (result.ok) store = result.store!;
    }
    const recorded = new Set([refs.live.split("/").pop()!]);
    const taskState = async (segment: string): Promise<CheckpointTaskState> => {
      if (segment === "task_live") return { exists: true, keys: recorded };
      if (segment === "task_gone") return { exists: false };
      throw new Error(`asked for ${segment}`);
    };
    const partial = join(storeRoot, ".f1cd96ba-b058-4271-bcc4-acaf8a5d84d8.partial");
    await mkdir(partial);
    await utimes(partial, new Date(now - 2 * hour), new Date(now - 2 * hour));
    const fresh = join(storeRoot, ".1e666aa2-a46f-461e-8d96-b4af8e98fdda.partial");
    await mkdir(fresh);

    const swept = await sweepCheckpointStores({ storeRoot, now, taskState });
    const left = (await git(store, "for-each-ref", "--format=%(refname)")).split("\n").filter(Boolean).sort();
    assert.deepEqual(left, [refs.live, refs.unrecordedNew, refs.unknownTask].sort(), JSON.stringify(swept));
    assert.equal(swept.removedRefs, 3);
    assert.equal(await exists(partial), false, "a half-made store from a crash is removed");
    assert.equal(await exists(fresh), true, "a store being made now is kept");

    // Everything expires; an empty old store goes too.
    const later = now + CHECKPOINT_MAX_AGE_MS + 2 * hour;
    const all = await sweepCheckpointStores({ storeRoot, now: later, taskState });
    assert.equal(all.removedRefs, 3);
    assert.equal(all.removedStores, 1);
    assert.equal(await exists(store), false);

    // A repository that moved: its store can no longer be used and is removed.
    resetCheckpointStoresForTests();
    const again = await port.checkpoint!(root, `refs/orvlet/checkpoints/task_live/${key(Date.now(), 9)}`, "x");
    assert.ok(again.ok, JSON.stringify(again));
    await rename(root, join(base, "moved"));
    const moved = await sweepCheckpointStores({ storeRoot, now: Date.now() });
    assert.equal(moved.removedStores, 1);
    assert.equal(await exists(again.ok ? again.store! : ""), false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a checkpoint whose store is gone, or whose objects the user pruned, is never shown as exact", { timeout: 60_000 }, async () => {
  const { base, root, storeRoot } = await fixture();
  try {
    const port = createTurnWorktreeTreePort({ storeRoot });
    // A file staged and unstaged again: its blob stays in the user's repository only as a loose object,
    // so the capture borrows it through alternates instead of copying it.
    await writeFile(join(root, "draft.txt"), "draft\n");
    await git(root, "add", "draft.txt");
    await git(root, "reset", "-q", "--", "draft.txt");
    const result = await port.checkpoint!(root, `refs/orvlet/checkpoints/task_d/${key(Date.now(), 1)}`, "x");
    assert.ok(result.ok, JSON.stringify(result));
    if (!result.ok) return;
    assert.equal(await port.checkpointAvailable!(root, result.commit, result.store), true);
    assert.equal(await port.checkpointAvailable!(root, result.commit, undefined), false, "a record from before the store");
    assert.equal(await port.checkpointAvailable!(root, result.commit, join(storeRoot, "other.git")), false);
    assert.deepEqual(await port.readCheckpointFile!(root, result.commit, "draft.txt", 1024), { kind: "text", content: "draft\n" });
    assert.deepEqual(await port.readCheckpointFile!(root, result.commit, "never.txt", 1024), { kind: "absent" });

    await git(root, "prune", "--expire=now");
    await assert.rejects(port.readCheckpointFile!(root, result.commit, "draft.txt", 1024), /can no longer be read completely/u);

    await rm(result.store!, { recursive: true, force: true });
    resetCheckpointStoresForTests();
    assert.equal(await port.checkpointAvailable!(root, result.commit, result.store), false, "the store is gone");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("checkpoint cleanup follows only admitted task deletions and cannot block artifact cleanup", async () => {
  const read: string[] = [];
  const store = {
    listSessionDeletionTree: async () => ["parent", "child"],
    sessionEntries: async ({ sessionID }: { sessionID: string }) => {
      read.push(sessionID);
      return [];
    },
  };
  const deletion = { sessionIds: ["parent", "child"], fileCleanupToken: "pending", linkedArtifacts: ["kept"] };
  const deleted = await deleteWithCheckpointRefs(store, "parent", async () => deletion);
  assert.deepEqual(read, deletion.sessionIds);
  assert.equal(deleted.fileCleanupToken, "pending");
  assert.deepEqual(deleted.linkedArtifacts, ["kept"]);
  await assert.rejects(deleteWithCheckpointRefs(store, "parent", async () => { throw new Error("busy"); }), /busy/u);
  const failedLookup = await deleteWithCheckpointRefs({
    ...store,
    sessionEntries: async () => { throw new Error("missing metadata"); },
  }, "parent", async () => deletion);
  assert.equal(failedLookup.checkpointRefs.failed, 1);
  assert.equal(await checkpointTaskState({ getSession: async () => null }, "other_task"), "unknown");
});
