// Run with: pnpm exec tsx --test packages/desktop/test/browserRecordingLifetime.row3212.test.ts
// Row 3212 (specs/task-history-deletion.md, "Browser recordings"): a deleted thread takes its
// browser recordings with it — abort running captures, forget terminal results early, remove the
// video artifacts now — and other tasks' browser work is never disturbed.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { purgeTaskRecordings, type ForgettableRecording } from "../src/main/browserView/browserRecordingLifetime.ts";

interface Harness {
  purged: ForgettableRecording[];
  aborted: string[];
  removed: string[];
  count: (recordings: readonly ForgettableRecording[], deleted: string[]) => number;
}

function harness(entries: ForgettableRecording[]): Harness {
  const h: Harness = {
    purged: [],
    aborted: [],
    removed: [],
    count: (recordings, deleted) =>
      purgeTaskRecordings(recordings, new Set(deleted), {
        abortRunning: (recording) => {
          assert.ok(recording.running, "only running recordings are aborted");
          h.aborted.push(recording.ownerTaskId ?? "?");
        },
        forgetEntry: (recording) => {
          const at = entries.indexOf(recording);
          if (at >= 0) entries.splice(at, 1);
          h.purged.push(recording);
        },
        removeArtifact: (path) => h.removed.push(path),
      }),
  };
  return h;
}

test("a deleted task's running recording is aborted, forgotten and its artifact removed", () => {
  const entries: ForgettableRecording[] = [
    { ownerTaskId: "task-a", running: true, artifactPath: "/tmp/a.mp4" },
  ];
  const h = harness(entries);
  assert.equal(h.count(entries, ["task-a"]), 1);
  assert.deepEqual(h.aborted, ["task-a"]);
  assert.deepEqual(h.removed, ["/tmp/a.mp4"]);
  assert.equal(entries.length, 0, "the entry is forgotten, not kept for the TTL");
});

test("a finished recording loses its TTL grace: forgotten and removed, nothing to abort", () => {
  const entries: ForgettableRecording[] = [
    { ownerTaskId: "task-a", running: false, artifactPath: "/tmp/a.mp4" },
  ];
  const h = harness(entries);
  assert.equal(h.count(entries, ["task-a"]), 1);
  assert.deepEqual(h.aborted, []);
  assert.deepEqual(h.removed, ["/tmp/a.mp4"]);
  assert.equal(entries.length, 0);
});

test("another task's recordings and ownerless recordings are never touched", () => {
  const entries: ForgettableRecording[] = [
    { ownerTaskId: "task-b", running: true, artifactPath: "/tmp/b.mp4" },
    { ownerTaskId: undefined, running: false, artifactPath: "/tmp/x.mp4" },
  ];
  const h = harness(entries);
  assert.equal(h.count(entries, ["task-a"]), 0);
  assert.deepEqual(h.aborted, []);
  assert.deepEqual(h.removed, []);
  assert.equal(entries.length, 2);
});

test("the artifact rule applies to real files: deleted task's video is gone, the other's stays", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-recording-lifetime-"));
  try {
    const mine = join(dir, "task-a.mp4");
    const theirs = join(dir, "task-b.mp4");
    await writeFile(mine, "movie-a");
    await writeFile(theirs, "movie-b");
    const entries: ForgettableRecording[] = [
      { ownerTaskId: "task-a", running: false, artifactPath: mine },
      { ownerTaskId: "task-b", running: false, artifactPath: theirs },
    ];
    const h = harness(entries);
    assert.equal(h.count(entries, ["task-a"]), 1);
    for (const path of h.removed) await rm(path, { force: true });
    await assert.rejects(() => readFile(mine), "the deleted task's video is removed now, not at TTL");
    assert.equal((await readFile(theirs)).toString(), "movie-b", "the other task's video survives");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
