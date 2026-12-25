// The Git pane's Apply dialog with Squash and "Remove the worktree and its branch afterwards"
// (specs/worktrees.md "Squash") against the real worktree service and a real repository.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { mountWithGitService } from "./gitGraphDomHarness.js";
import { createGitService } from "../../services/src/git/gitService.js";
import { createGitWorktreeService } from "../../services/src/git/worktreeService.js";
import { git, initRepo, commitFiles, useFixtureGitEnvironment } from "../../services/test/fixtures/gitRepoFixture.js";

test("Apply → Squash commits the worktree branch once and removes the throwaway worktree", async () => {
  const restoreEnv = useFixtureGitEnvironment();
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-squash-ui-")));
  const repo = await initRepo(join(base, "repo"));
  await commitFiles(repo, "initial", { "a.txt": "a\n" });
  const worktreeService = createGitWorktreeService({ managedRoot: () => join(base, "data", "worktrees") });
  const created = await worktreeService.create({ workspacePath: repo, title: "Explore" });
  await writeFile(join(created.worktreePath, "b.txt"), "b\n");
  await git(created.worktreePath, "add", "-A");
  await git(created.worktreePath, "commit", "-q", "-m", "explore b");
  const ui = await mountWithGitService(createGitService({ worktreeService }), async () => {
    const { ApplyWorktreeDialog } = await import("../src/GitPaneWorktrees.js");
    return createElement(ApplyWorktreeDialog, {
      worktree: { path: created.worktreePath, branch: created.branch, workspacePath: repo },
      onClose: () => {},
      onApplied: () => {},
    });
  });
  const { body, settle, clickElement } = ui;
  try {
    await settle(() => Boolean(body().querySelector('[data-testid="git-apply-worktree-dialog"]')), "dialog");
    const squash = [...body().querySelectorAll('input[type="radio"]')].find((entry) => entry.closest("label")?.textContent?.startsWith("Squash"))!;
    await clickElement(squash);
    await settle(() => Boolean(body().querySelector('[data-testid="git-apply-squash-options"]')), "squash options");
    await ui.setValue(body().querySelector('textarea[aria-label="Squash commit message"]') as HTMLTextAreaElement, "feat: explore b");
    await clickElement(body().querySelector('[aria-label="Remove the worktree and its branch afterwards"]')!);
    await clickElement(body().querySelector('[data-testid="git-apply-worktree-confirm"]')!);
    await settle(() => /Squashed 1 commit/u.test(body().querySelector('[data-testid="git-apply-worktree-result"]')?.textContent ?? ""), "result");
    assert.match(body().querySelector('[data-testid="git-apply-worktree-cleanup"]')?.textContent ?? "", /Removed the worktree and branch .* Its commits are kept as refs\/orvlet\/backups\/squashed-/u);
    assert.equal(await git(repo, "log", "-1", "--format=%s"), "feat: explore b");
    assert.equal(await readFile(join(repo, "b.txt"), "utf8"), "b\n");
    assert.equal(await git(repo, "branch", "--list", created.branch), "");
  } finally {
    await ui.unmount();
    restoreEnv();
    await rm(base, { recursive: true, force: true });
  }
});
