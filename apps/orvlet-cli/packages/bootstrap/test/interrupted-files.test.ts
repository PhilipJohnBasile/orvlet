// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/interrupted-files.test.ts
// Restore files of an interrupted turn (specs/interrupted-turns.md): the undo point is pinned and
// recorded before any file is written, so a failed pin writes nothing and a restore that stops
// halfway can still be undone. Real Git repositories; the session store is an in-memory map.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  InterruptedFilesRestoreError,
  readWorkspaceSnapshotEntry,
  restoreInterruptedTurnFiles,
  turnStartRef,
  undoRef,
} from "../src/orvlet-protocol/interrupted-files.ts";
import { captureWorkspaceSnapshot, pinWorkspaceSnapshot } from "../src/orvlet-protocol/workspace-snapshot.ts";

const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
const SESSION = "sess_restore";

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-interrupted-files-")));
  gitIn(root, "init", "-q", "-b", "main");
  await mkdir(join(root, "locked"));
  await writeFile(join(root, "a.txt"), "A0");
  await writeFile(join(root, "locked", "b.txt"), "B0");
  gitIn(root, "add", ".");
  gitIn(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "init");
  const entries = new Map<string, { data: unknown }>();
  const store = {
    async sessionEntries(input: { type?: string }) {
      return [...entries.values()].filter((entry) => (entry as { type?: string }).type === input.type);
    },
    async saveSessionEntry(entry: { id: string; type: string; data: unknown }) {
      entries.set(entry.id, entry);
    },
  };
  const context = { deps: { sessionStore: store, env: process.env }, logger: undefined } as never;
  const snapshot = (await captureWorkspaceSnapshot(root))!;
  await pinWorkspaceSnapshot(root, turnStartRef(SESSION), snapshot.commit);
  await store.saveSessionEntry({
    id: `${SESSION}:workspace_snapshot`,
    type: "runtime/workspace_snapshot",
    data: { anchorMessageId: "msg_1", commit: snapshot.commit, folder: root, root, scope: "", takenAt: 1, late: false, skippedFiles: [] },
  });
  // The interrupted turn's work.
  await writeFile(join(root, "a.txt"), "A1-agent-work");
  await writeFile(join(root, "locked", "b.txt"), "B1-agent-work");
  return { root, context, store, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("a failed undo pin writes nothing (a stale lock)", async () => {
  const { root, context, store, cleanup } = await setup();
  try {
    const refDir = join(root, ".git", "refs", "orvlet", "snapshots", SESSION);
    await mkdir(refDir, { recursive: true });
    await writeFile(join(refDir, "undo.lock"), "");
    await assert.rejects(restoreInterruptedTurnFiles(context, SESSION, "msg_1", "turnStart"), /cannot lock ref|update-ref failed/u);
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "A1-agent-work", "no file was written");
    assert.equal((await readWorkspaceSnapshotEntry(store, SESSION))?.restoredAt, undefined);
  } finally {
    await cleanup();
  }
});

test("a restore that stops halfway can still be undone", async () => {
  const { root, context, store, cleanup } = await setup();
  try {
    // One file cannot be written: its folder is read-only.
    await chmod(join(root, "locked"), 0o555);
    await assert.rejects(restoreInterruptedTurnFiles(context, SESSION, "msg_1", "turnStart"));
    const entry = await readWorkspaceSnapshotEntry(store, SESSION);
    assert.ok(entry?.undoCommit, "the undo point was recorded before writing");
    assert.equal(typeof entry.restoredAt, "number");
    assert.equal(gitIn(root, "rev-parse", undoRef(SESSION)).trim(), entry.undoCommit, "and pinned");
    await chmod(join(root, "locked"), 0o755);
    await restoreInterruptedTurnFiles(context, SESSION, "msg_1", "undo");
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "A1-agent-work");
    assert.equal(await readFile(join(root, "locked", "b.txt"), "utf8"), "B1-agent-work");
    assert.equal((await readWorkspaceSnapshotEntry(store, SESSION))?.undoCommit, undefined);
    assert.equal(gitIn(root, "for-each-ref", "refs/orvlet/snapshots/sess_restore/undo"), "", "the undo ref is gone");
    await assert.rejects(restoreInterruptedTurnFiles(context, SESSION, "msg_1", "undo"), InterruptedFilesRestoreError);
  } finally {
    await chmod(join(root, "locked"), 0o755).catch(() => undefined);
    await cleanup();
  }
});

test("restore and undo round trip", async () => {
  const { root, context, cleanup } = await setup();
  try {
    await restoreInterruptedTurnFiles(context, SESSION, "msg_1", "turnStart");
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "A0");
    await restoreInterruptedTurnFiles(context, SESSION, "msg_1", "undo");
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "A1-agent-work");
  } finally {
    await cleanup();
  }
});

test("Undo is refused when the files changed after Restore, so nothing edited since is lost", async () => {
  const { root, context, cleanup } = await setup();
  try {
    await restoreInterruptedTurnFiles(context, SESSION, "msg_1", "turnStart");
    await writeFile(join(root, "a.txt"), "user edit after restore");
    await assert.rejects(restoreInterruptedTurnFiles(context, SESSION, "msg_1", "undo"), /changed since the restore \(a\.txt\)/u);
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "user edit after restore");
  } finally {
    await cleanup();
  }
});

test("a second Restore after one that did not finish keeps the first undo point", async () => {
  const { root, context, store, cleanup } = await setup();
  try {
    await chmod(join(root, "locked"), 0o555);
    await assert.rejects(restoreInterruptedTurnFiles(context, SESSION, "msg_1", "turnStart"));
    const first = (await readWorkspaceSnapshotEntry(store, SESSION))!.undoCommit;
    await chmod(join(root, "locked"), 0o755);
    await restoreInterruptedTurnFiles(context, SESSION, "msg_1", "turnStart");
    assert.equal((await readWorkspaceSnapshotEntry(store, SESSION))?.undoCommit, first, "not replaced");
    assert.equal(gitIn(root, "rev-parse", undoRef(SESSION)).trim(), first, "still pinned");
    await restoreInterruptedTurnFiles(context, SESSION, "msg_1", "undo");
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "A1-agent-work", "the crash state comes back");
    assert.equal(await readFile(join(root, "locked", "b.txt"), "utf8"), "B1-agent-work");
  } finally {
    await chmod(join(root, "locked"), 0o755).catch(() => undefined);
    await cleanup();
  }
});

test("Undo is allowed while every path is in its turn-start or undo-point state (a partial restore)", async () => {
  const { root, context, store, cleanup } = await setup();
  try {
    // A restore killed before writing anything: the undo point is recorded, no file changed.
    const snapshot = (await captureWorkspaceSnapshot(root))!;
    await pinWorkspaceSnapshot(root, undoRef(SESSION), snapshot.commit);
    const entry = (await readWorkspaceSnapshotEntry(store, SESSION))!;
    await store.saveSessionEntry({
      id: `${SESSION}:workspace_snapshot`,
      type: "runtime/workspace_snapshot",
      data: { ...entry, restoredAt: 2, undoCommit: snapshot.commit },
    });
    // Half restored: one file back at its turn-start content, the other still as the crash left it.
    await writeFile(join(root, "a.txt"), "A0");
    await restoreInterruptedTurnFiles(context, SESSION, "msg_1", "undo");
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "A1-agent-work");
    assert.equal(await readFile(join(root, "locked", "b.txt"), "utf8"), "B1-agent-work");
  } finally {
    await cleanup();
  }
});
