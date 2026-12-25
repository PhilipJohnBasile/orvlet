// Undo journal against real temporary repositories (specs/git-undo-journal.md).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createGitService } from "../src/git/gitService.js";
import {
  commitFiles,
  git,
  initRepo,
  makeTempDir,
  useFixtureGitEnvironment,
  writeRepoFile,
} from "./fixtures/gitRepoFixture.js";

const restoreEnv = useFixtureGitEnvironment();
test.after(restoreEnv);

test("a hard reset and an interactive rebase are journaled and undone with backup refs", async () => {
  const dir = await makeTempDir("orvlet-undo-");
  const repo = await initRepo(join(dir.path, "repo"));
  const service = createGitService();
  try {
    const base = await commitFiles(repo, "base", { "a.txt": "a\n" });
    await commitFiles(repo, "one", { "b.txt": "b\n" });
    const two = await commitFiles(repo, "two", { "c.txt": "c\n" });
    await git(repo, "reset", "-q", "--hard", base);
    let journal = await service.getUndoJournal({ workspacePath: repo });
    assert.equal(journal.branch, "main");
    assert.equal(journal.tipCommitId, base);
    assert.equal(journal.entries[0]!.kind, "reset");
    assert.equal(journal.entries[0]!.previousCommitId, two);
    assert.equal(journal.entries[1]!.kind, "commit");
    assert.ok(journal.entries[0]!.atMs && journal.entries[0]!.atMs > 0);

    const undone = await service.undoToCommit({
      workspacePath: repo,
      branch: "main",
      expectedTip: base,
      targetCommit: journal.entries[0]!.previousCommitId!,
      confirmed: true,
    });
    assert.equal(undone.tipCommitId, two);
    assert.equal(await git(repo, "rev-parse", undone.backupRef), base);
    assert.equal(await readFile(join(repo, "c.txt"), "utf8"), "c\n");

    const plan = await service.planInteractiveRebase({ workspacePath: repo, baseCommit: base });
    await service.startInteractiveRebase({
      workspacePath: repo,
      plan: { ...plan, todos: plan.todos.map((todo, index) => ({ ...todo, action: index === 1 ? "fixup" : "pick" })) },
      confirmed: true,
    });
    const rewritten = await git(repo, "rev-parse", "HEAD");
    assert.notEqual(rewritten, two);
    journal = await service.getUndoJournal({ workspacePath: repo });
    assert.equal(journal.entries[0]!.kind, "rebase");
    assert.equal(journal.entries[0]!.previousCommitId, two);
    assert.equal(journal.backups.length, 2, "the undo and the rebase each left a backup ref");
    const restored = await service.undoToCommit({
      workspacePath: repo,
      branch: "main",
      expectedTip: rewritten,
      targetCommit: two,
      confirmed: true,
    });
    assert.equal(restored.tipCommitId, two);
  } finally {
    await dir.cleanup();
  }
});

test("stale tips and local changes that would be lost are refused without changes; backups restore and delete", async () => {
  const dir = await makeTempDir("orvlet-undo-guard-");
  const repo = await initRepo(join(dir.path, "repo"));
  const service = createGitService();
  try {
    const base = await commitFiles(repo, "base", { "a.txt": "a\n" });
    const next = await commitFiles(repo, "next", { "a.txt": "a changed\n" });
    await assert.rejects(
      service.undoToCommit({ workspacePath: repo, branch: "main", expectedTip: base, targetCommit: base, confirmed: true }),
      /moved since/u,
    );
    await writeRepoFile(repo, "a.txt", "local edit\n");
    await assert.rejects(
      service.undoToCommit({ workspacePath: repo, branch: "main", expectedTip: next, targetCommit: base, confirmed: true }),
      /Nothing was changed/u,
    );
    assert.equal(await git(repo, "rev-parse", "HEAD"), next);
    assert.equal(await readFile(join(repo, "a.txt"), "utf8"), "local edit\n");
    assert.equal(await git(repo, "for-each-ref", "refs/orvlet/backups/"), "", "the failed undo left no backup");
    await git(repo, "checkout", "--", "a.txt");

    const result = await service.undoToCommit({ workspacePath: repo, branch: "main", expectedTip: next, targetCommit: base, confirmed: true });
    const journal = await service.getUndoJournal({ workspacePath: repo });
    assert.deepEqual(journal.backups.map((backup) => backup.ref), [result.backupRef]);
    assert.ok(journal.backups[0]!.atMs && Math.abs(journal.backups[0]!.atMs - Date.now()) < 60_000);
    // Restore the backup (the undo of the undo), then delete it.
    await service.undoToCommit({ workspacePath: repo, branch: "main", expectedTip: base, targetCommit: journal.backups[0]!.commitId, confirmed: true });
    assert.equal(await git(repo, "rev-parse", "HEAD"), next);
    await service.deleteUndoBackup({ workspacePath: repo, ref: result.backupRef, confirmed: true });
    await assert.rejects(
      service.deleteUndoBackup({ workspacePath: repo, ref: "refs/heads/main", confirmed: true }),
      /Only Orvlet backup refs/u,
    );
    assert.equal(await git(repo, "rev-parse", "--verify", "--quiet", "refs/heads/main"), next);

    await git(repo, "checkout", "-q", "--detach", "HEAD");
    const detached = await service.getUndoJournal({ workspacePath: repo });
    assert.equal(detached.branch, null);
    assert.equal(detached.entries[0]!.kind, "checkout");
  } finally {
    await dir.cleanup();
  }
});
