// Row 1762 (specs/worktrees.md, "Permanent worktrees"): the project menu's New permanent worktree… dialog against
// the real Git and worktree services and a real repository, and the model facts the sidebar uses.
import assert from "node:assert/strict";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { act, createElement } from "react";
import { mountWithGitService } from "./gitGraphDomHarness.js";
import { describeWorktreeRemoval, resolveWorktreeProjectInfo } from "../src/git-action-menu/worktreeProjectModel.js";
import { createGitService } from "../../services/src/git/gitService.js";
import { createGitWorktreeService } from "../../services/src/git/worktreeService.js";
import { commitFiles, git, initRepo, useFixtureGitEnvironment } from "../../services/test/fixtures/gitRepoFixture.js";

const exists = (path: string) => lstat(path).then(() => true, () => false);

test("the permanent worktree dialog says so, creates a permanent managed worktree and opens it as a project", async () => {
  const restoreEnv = useFixtureGitEnvironment();
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-permanent-worktree-ui-")));
  const repo = await initRepo(join(base, "repo"));
  await git(repo, "config", "commit.gpgsign", "false");
  await commitFiles(repo, "initial", { "a.txt": "a\n" });
  const worktreeService = createGitWorktreeService({ managedRoot: () => join(base, "data", "worktrees") });
  const opened: string[] = [];
  const onOpen = (event: Event) => opened.push(((event as CustomEvent).detail as { worktreePath: string }).worktreePath);
  const ui = await mountWithGitService(
    createGitService({ worktreeService }),
    async () => {
      const { NewWorktreeTaskDialog } = await import("../src/GitPaneWorktrees.js");
      return createElement(NewWorktreeTaskDialog, { open: true, onOpenChange: () => {}, workspacePath: repo, permanent: true });
    },
    { services: { settingService: { get: async () => ({ gitWorkflow: {} }), update: async () => {} } }, platform: {} },
  );
  const { body, settle, setValue, clickElement } = ui;
  window.addEventListener("orvlet:open-worktree-task", onOpen);
  try {
    await settle(() => Boolean(body().querySelector('[data-testid="git-new-worktree-dialog"]')), "dialog");
    const text = body().textContent ?? "";
    assert.match(text, /New permanent worktree/u);
    assert.match(text, /Orvlet never cleans it up on its own/u);
    assert.match(text, /start several tasks/u);
    assert.match(body().querySelector('[data-testid="git-new-worktree-create"]')?.textContent ?? "", /Create permanent worktree/u);
    await setValue(body().querySelector("#git-worktree-title") as HTMLInputElement, "refactor cache");
    await clickElement(body().querySelector('[data-testid="git-new-worktree-create"]')!);
    await settle(() => opened.length === 1, "project opened");
    const listed = await worktreeService.list({ workspacePath: repo });
    const created = listed.worktrees.find((entry) => entry.branch === "orvlet/refactor-cache");
    assert.ok(created, "worktree on orvlet/refactor-cache");
    assert.equal(created.isManaged, true);
    assert.equal(created.metadata?.permanent, true);
    assert.equal(opened[0], created.path, "it opens as its own project");
    assert.equal(await exists(created.path), true);
  } finally {
    window.removeEventListener("orvlet:open-worktree-task", onOpen);
    for (let i = 0; i < 40; i++) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 100))));
    await ui.unmount();
    restoreEnv();
    await rm(base, { recursive: true, force: true });
  }
});

test("the ordinary dialog is unchanged and does not make a permanent worktree", async () => {
  const restoreEnv = useFixtureGitEnvironment();
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-ordinary-worktree-ui-")));
  const repo = await initRepo(join(base, "repo"));
  await git(repo, "config", "commit.gpgsign", "false");
  await commitFiles(repo, "initial", { "a.txt": "a\n" });
  const worktreeService = createGitWorktreeService({ managedRoot: () => join(base, "data", "worktrees") });
  const created: string[] = [];
  const ui = await mountWithGitService(
    createGitService({ worktreeService }),
    async () => {
      const { NewWorktreeTaskDialog } = await import("../src/GitPaneWorktrees.js");
      return createElement(NewWorktreeTaskDialog, { open: true, onOpenChange: () => {}, workspacePath: repo, onCreated: () => created.push("created") });
    },
    { services: { settingService: { get: async () => ({ gitWorkflow: {} }), update: async () => {} } }, platform: {} },
  );
  const { body, settle, setValue, clickElement } = ui;
  try {
    await settle(() => Boolean(body().querySelector('[data-testid="git-new-worktree-dialog"]')), "dialog");
    assert.match(body().textContent ?? "", /New worktree task/u);
    assert.doesNotMatch(body().textContent ?? "", /permanent/iu);
    await setValue(body().querySelector("#git-worktree-title") as HTMLInputElement, "quick fix");
    await clickElement(body().querySelector('[data-testid="git-new-worktree-create"]')!);
    await settle(() => created.length === 1, "created");
    const entry = (await worktreeService.list({ workspacePath: repo })).worktrees.find((item) => item.branch === "orvlet/quick-fix");
    assert.equal(entry?.metadata?.permanent, undefined);
  } finally {
    for (let i = 0; i < 40; i++) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 100))));
    await ui.unmount();
    restoreEnv();
    await rm(base, { recursive: true, force: true });
  }
});

test("the sidebar knows a permanent worktree and its removal prompt says it is the user's decision", () => {
  const entry = (permanent?: boolean) => ({
    path: "/data/worktrees/abc/wt",
    head: "a".repeat(40),
    branch: "orvlet/wt",
    isMain: false,
    isBare: false,
    isDetached: false,
    locked: false,
    prunable: false,
    isManaged: true,
    isCurrent: true,
    isDirty: false,
    metadata: { version: 1, taskId: "wt", worktreePath: "/data/worktrees/abc/wt", branch: "orvlet/wt", baseRef: "HEAD", baseCommit: "b".repeat(40), parentRepoRoot: "/work/app", parentWorkspacePath: "/work/app", parentProjectIdentity: "/work/app", createdAt: "2026-10-01T00:00:00Z", createdBy: "user", ...(permanent ? { permanent: true } : {}) },
  });
  const info = (permanent?: boolean) => resolveWorktreeProjectInfo({ repoRoot: "/work/app", managedRoot: "/data/worktrees", worktrees: [entry(permanent)] } as never);
  assert.equal(info(true)?.permanent, true);
  assert.equal(info(false)?.permanent, undefined);
  assert.match(describeWorktreeRemoval({ worktreePath: "/p", branch: "b", hasRunningTask: false, permanent: true }), /permanent worktree: Orvlet never removes it on its own/u);
  assert.doesNotMatch(describeWorktreeRemoval({ worktreePath: "/p", branch: "b", hasRunningTask: false }), /permanent/u);
});
