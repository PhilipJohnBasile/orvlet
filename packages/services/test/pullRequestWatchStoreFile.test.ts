// specs/pull-request-watch.md: the watch file keeps unknown fields and is never replaced without a backup.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPullRequestWatchStore } from "../src/pull-request-watch/pullRequestWatchStore.js";

const signal = { attempts: 0, sentSignatures: [], exhausted: false };
const record = {
  watchId: "w1",
  taskId: "t1",
  workspacePath: "/p",
  workspaceKey: "/p",
  repository: { host: "github.com", owner: "o", repo: "r", futureRepoField: 1 },
  number: 7,
  url: "https://github.com/o/r/pull/7",
  title: "Title",
  headRefName: "feature",
  baseRefName: "main",
  reactions: { fixFailingCi: true, addressReviewComments: true, resolveMergeConflicts: true },
  autoMerge: { enabled: false, method: "squash" },
  signals: { ci: signal, conflict: signal, review: signal },
  reviewCursor: 0,
  createdAt: 1,
  updatedAt: 1,
  futureRecordField: { kept: true },
};

test("unknown fields at every level survive a write", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-pr-watch-"));
  const filePath = join(dir, "watches-v1.json");
  try {
    await writeFile(
      filePath,
      JSON.stringify({
        schemaVersion: 1,
        futureTopLevel: "kept",
        settings: { pollIntervalSeconds: 120, futureSetting: true },
        watches: [record],
      }),
    );
    const store = createPullRequestWatchStore({ filePath });
    await store.mutate((state) => {
      state.watches[0]!.title = "Renamed";
    });
    const written = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal(written.futureTopLevel, "kept");
    assert.equal(written.settings.futureSetting, true);
    assert.equal(written.watches[0].title, "Renamed");
    assert.deepEqual(written.watches[0].futureRecordField, { kept: true });
    assert.equal(written.watches[0].repository.futureRepoField, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a corrupt file that cannot be backed up is never overwritten", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-pr-watch-"));
  const filePath = join(dir, "watches-v1.json");
  try {
    const damaged = '{"schemaVersion":1,"watches":[{"watchId":';
    await writeFile(filePath, damaged);
    let reported: string | null | undefined;
    const failing = createPullRequestWatchStore({
      filePath,
      onCorrupt: (backupPath) => (reported = backupPath),
      backupCorruptFile: async () => {
        throw new Error("disk full");
      },
    });
    assert.deepEqual((await failing.read()).watches, []);
    await assert.rejects(failing.mutate(() => undefined), /left unchanged/);
    assert.equal(reported, null);
    assert.equal(await readFile(filePath, "utf8"), damaged);

    // With a backup the file is replaced by a valid empty store, and the backup keeps the bytes.
    await createPullRequestWatchStore({ filePath }).mutate(() => undefined);
    const backups = (await readdir(dir)).filter((name) => name.includes(".corrupt-"));
    assert.equal(backups.length, 1);
    assert.equal(await readFile(join(dir, backups[0]!), "utf8"), damaged);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
