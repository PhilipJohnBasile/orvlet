// The Git pane's New worktree task dialog (specs/worktrees.md, "New worktree task dialog") against the
// real Git and worktree services and a real repository: rows 1742 (.worktreeinclude copy on by
// default), 1766 (starting branch, or the current branch with its uncommitted changes) and 1879
// (the starting-point and sparse checkout settings).
import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { act, createElement } from "react";
import type { GitWorkflowSettings } from "@orvlet/shared";
import { mountWithGitService } from "./gitGraphDomHarness.js";
import { createGitService } from "../../services/src/git/gitService.js";
import { createGitWorktreeService } from "../../services/src/git/worktreeService.js";
import { commitFiles, git, initRepo, useFixtureGitEnvironment } from "../../services/test/fixtures/gitRepoFixture.js";

async function exists(path: string): Promise<boolean> {
  return await lstat(path).then(
    () => true,
    () => false,
  );
}

async function mountDialog(gitWorkflow: GitWorkflowSettings, prepare?: (repo: string, base: string) => Promise<void>) {
  const restoreEnv = useFixtureGitEnvironment();
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-new-worktree-ui-")));
  const repo = await initRepo(join(base, "repo"));
  await git(repo, "config", "commit.gpgsign", "false");
  await commitFiles(repo, "initial", {
    ".gitignore": ".env.local\n",
    "a.txt": "a\n",
    "packages/app/index.ts": "app\n",
    "docs/readme.md": "docs\n",
  });
  await commitFiles(repo, "feature", { "feature.txt": "feature\n" });
  await git(repo, "branch", "-q", "feature");
  await git(repo, "reset", "-q", "--hard", "HEAD~1");
  const worktreeService = createGitWorktreeService({
    managedRoot: () => join(base, "data", "worktrees"),
    preferences: async () => {
      const { resolveWorktreePreferences } = await import("@orvlet/shared");
      return resolveWorktreePreferences(gitWorkflow);
    },
  });
  await writeFile(join(repo, ".env.local"), "TOKEN=local\n");
  await writeFile(join(repo, ".worktreeinclude"), ".env.local\n");
  await prepare?.(repo, base);
  const settingService = {
    get: async () => ({ gitWorkflow }),
    update: async () => {},
  };
  const created: string[] = [];
  const ui = await mountWithGitService(
    createGitService({ worktreeService }),
    async () => {
      const { NewWorktreeTaskDialog } = await import("../src/GitPaneWorktrees.js");
      return createElement(NewWorktreeTaskDialog, {
        open: true,
        onOpenChange: () => {},
        workspacePath: repo,
        defaultBaseRef: "main",
        onCreated: () => created.push("created"),
      });
    },
    { services: { settingService }, platform: {} },
  );
  const checkbox = (label: string) => ui.body().querySelector(`[aria-label="${label}"]`) as HTMLButtonElement | null;
  const isChecked = (label: string) => checkbox(label)?.getAttribute("aria-checked") === "true";
  const cleanup = async () => {
    // Toasts render outside act and close 3 s after they mount; flush and wait while the DOM exists.
    for (let i = 0; i < 40; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
    }
    await ui.unmount();
    restoreEnv();
    await rm(base, { recursive: true, force: true });
  };
  return { ui, repo, worktreeService, checkbox, isChecked, created, cleanup };
}

test("rows 1742/1766: include copy on by default, carry only from the current branch, worktree has the exact state", async () => {
  const { ui, repo, worktreeService, checkbox, isChecked, created, cleanup } = await mountDialog({});
  const { body, settle, setValue, clickElement } = ui;
  try {
    await settle(() => Boolean(body().querySelector('[data-testid="git-new-worktree-dialog"]')), "dialog");
    await settle(() => isChecked("Copy files listed in .worktreeinclude"), "include copy checked by default");
    const base = ui.input("Starting branch");
    assert.equal(base.value, "main");
    await settle(
      () => [...body().querySelectorAll("#git-worktree-base-branches option")].some((o) => o.getAttribute("value") === "feature"),
      "branch list",
    );
    await setValue(base, "feature");
    await settle(() => checkbox("Bring uncommitted changes")?.disabled === true, "carry disabled for another branch");
    await setValue(body().querySelector("#git-worktree-title") as HTMLInputElement, "from feature");
    await clickElement(body().querySelector('[data-testid="git-new-worktree-create"]')!);
    await settle(() => created.length === 1, "created from feature");
    const listed = await worktreeService.list({ workspacePath: repo });
    const fromFeature = listed.worktrees.find((entry) => entry.isManaged && entry.branch === "orvlet/from-feature");
    assert.ok(fromFeature, "worktree on orvlet/from-feature");
    assert.equal(fromFeature.head, await git(repo, "rev-parse", "feature"));
    assert.equal(await readFile(join(fromFeature.path, "feature.txt"), "utf8"), "feature\n");
    assert.equal(await readFile(join(fromFeature.path, ".env.local"), "utf8"), "TOKEN=local\n");
  } finally {
    await cleanup();
  }
});

test("row 1766: Bring uncommitted changes starts the worktree from the current branch's exact state", async () => {
  const { ui, repo, worktreeService, checkbox, isChecked, created, cleanup } = await mountDialog({}, async (repo) => {
    await writeFile(join(repo, "a.txt"), "staged\n");
    await git(repo, "add", "a.txt");
    await writeFile(join(repo, "packages", "app", "index.ts"), "unstaged\n");
    await writeFile(join(repo, "scratch.txt"), "untracked\n");
  });
  const { body, settle, clickElement } = ui;
  try {
    await settle(() => /4 changed files/.test(body().querySelector('[data-testid="git-new-worktree-carry-hint"]')?.textContent ?? ""), "carry hint");
    assert.equal(checkbox("Bring uncommitted changes")?.disabled, false);
    await clickElement(checkbox("Bring uncommitted changes")!);
    await settle(() => isChecked("Bring uncommitted changes"), "carry checked");
    await clickElement(body().querySelector('[data-testid="git-new-worktree-create"]')!);
    await settle(() => created.length === 1, "created with changes");
    const worktree = (await worktreeService.list({ workspacePath: repo })).worktrees.find((entry) => entry.isManaged);
    assert.ok(worktree);
    assert.equal(worktree.head, await git(repo, "rev-parse", "HEAD"));
    assert.equal(worktree.metadata?.carriedChanges, true);
    assert.equal(await git(worktree.path, "diff", "--cached", "--name-only"), "a.txt");
    assert.equal(await git(worktree.path, "diff", "--name-only"), "packages/app/index.ts");
    assert.equal(await readFile(join(worktree.path, "scratch.txt"), "utf8"), "untracked\n");
    assert.equal(await readFile(join(repo, "scratch.txt"), "utf8"), "untracked\n", "the source keeps its changes");
  } finally {
    await cleanup();
  }
});

test("row 1879: remote default branch and sparse checkout settings drive the dialog's worktree", async () => {
  let remoteCommit = "";
  const { ui, repo, worktreeService, isChecked, created, cleanup } = await mountDialog(
    { worktreeBaseRef: "remote-default", worktreeSparsePaths: ["packages/app"] },
    async (repo, base) => {
      const origin = join(base, "origin.git");
      await git(base, "init", "-q", "--bare", "-b", "main", origin);
      await git(repo, "remote", "add", "origin", origin);
      await git(repo, "push", "-q", "origin", "main");
      await git(repo, "fetch", "-q", "origin");
      await git(repo, "remote", "set-head", "origin", "main");
      remoteCommit = await git(repo, "rev-parse", "origin/main");
      await commitFiles(repo, "local only", { "local.txt": "local\n" });
    },
  );
  const { body, settle, clickElement } = ui;
  try {
    await settle(() => Boolean(body().querySelector('[data-testid="git-new-worktree-sparse-hint"]')), "sparse option");
    await settle(() => isChecked("Sparse checkout"), "sparse checked by default");
    const base = ui.input("Starting branch");
    assert.equal(base.value, "");
    assert.equal(base.getAttribute("placeholder"), "Remote default branch");
    await clickElement(body().querySelector('[data-testid="git-new-worktree-create"]')!);
    await settle(() => created.length === 1, "created");
    const worktree = (await worktreeService.list({ workspacePath: repo })).worktrees.find((entry) => entry.isManaged);
    assert.ok(worktree);
    assert.equal(worktree.head, remoteCommit);
    assert.equal(worktree.metadata?.baseRef, "origin/main");
    assert.deepEqual(worktree.metadata?.sparsePaths, ["packages/app"]);
    assert.equal(await readFile(join(worktree.path, "packages", "app", "index.ts"), "utf8"), "app\n");
    assert.equal(await exists(join(worktree.path, "docs")), false);
    assert.equal(await exists(join(worktree.path, "local.txt")), false);
  } finally {
    await cleanup();
  }
});
