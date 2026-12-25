import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import type { GitFileChange, LinkedPullRequest } from "@orvlet/shared";
import type {
  CodeWorkspaceSuggestion,
  TaskFolderManifest,
  TaskFolderRepoMember,
  TaskFolderRewindResult,
} from "@orvlet/shared/task-folders";
import {
  TaskFolderLaunchPicker,
  TaskFolderRepoSections,
  type TaskFolderLaunchPickerProps,
  type TaskFolderRepoSectionsProps,
} from "../src/workspace/index.js";

function fixture(t: TestContext) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  return {
    container,
    render: async (node: React.ReactNode) => act(async () => root.render(node)),
  };
}

function button(container: ParentNode, label: string) {
  const control = [...container.querySelectorAll("button")]
    .find((element) => (element.getAttribute("aria-label") ?? element.textContent?.trim()) === label);
  assert.ok(control, `Expected button "${label}"`);
  return control;
}

const app = { path: "/projects/app", name: "App" };
const lib = { path: "/projects/lib", name: "Library" };
const sibling = { path: "/sibling", name: "Sibling" };
const projectKey = "remote:ssh:alpha:/projects";
const source = "/projects/team.code-workspace";
const suggestion: CodeWorkspaceSuggestion = {
  name: "Extra",
  rawPath: "./extra",
  resolvedPath: "/projects/extra",
  realPath: "/projects/canonical-extra",
  exists: true,
  isDirectory: true,
  isGitRepository: true,
  isLinkedWorktree: false,
  insideWorkspaceRoot: true,
  sourceWorkspaceFile: source,
};

test("launch sends the exact subset or all tracked repositories and disables an empty selection", async (t) => {
  const { container, render } = fixture(t);
  const launched: Parameters<TaskFolderLaunchPickerProps["onLaunch"]>[0][] = [];
  function Picker() {
    const [repositories, setRepositories] = useState<string[]>();
    return (
      <TaskFolderLaunchPicker
        projectKey={projectKey}
        trackedRepositories={[app, lib]}
        repositories={repositories}
        onRepositoriesChange={setRepositories}
        onAddRepository={() => assert.fail("Launch must not add a repository")}
        onLaunch={(selection) => launched.push(selection)}
      />
    );
  }
  await render(<Picker />);
  const [appToggle, libToggle] = container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]');
  assert.equal(appToggle?.getAttribute("aria-checked"), "true");
  assert.equal(libToggle?.getAttribute("aria-checked"), "true");

  const launch = button(container, "Launch task folder");
  await act(async () => libToggle!.click());
  await act(async () => launch.click());
  assert.deepEqual(launched, [{ trackedFolders: [app.path, lib.path], repositories: [app.path] }]);

  await act(async () => appToggle!.click());
  assert.equal(launch.disabled, true);
  await act(async () => launch.click());
  assert.equal(launched.length, 1);

  await act(async () => button(container, "Select all repositories").click());
  await act(async () => launch.click());
  assert.deepEqual(launched[1], { trackedFolders: [app.path, lib.path] });
});

test("discovery and .code-workspace require explicit additions and dismissal is project-scoped", async (t) => {
  const { container, render } = fixture(t);
  const added: string[] = [];
  const onLaunch: TaskFolderLaunchPickerProps["onLaunch"] = (selection) => {
    assert.deepEqual(selection, { trackedFolders: [app.path] });
  };
  const props: TaskFolderLaunchPickerProps = {
    projectKey,
    trackedRepositories: [app],
    discoveredRepositories: [
      { ...lib, realPath: lib.path, relativePath: "lib", relation: "child", depth: 1 },
      { ...sibling, realPath: sibling.path, relativePath: "../sibling", relation: "sibling", depth: 1 },
    ],
    workspaceSuggestions: [
      suggestion,
      {
        ...suggestion,
        name: "Missing",
        resolvedPath: "/projects/missing",
        realPath: null,
        exists: false,
        isDirectory: false,
        isGitRepository: false,
      },
      { ...suggestion, name: "Linked", realPath: "/projects/worktree", resolvedPath: "/projects/worktree", isLinkedWorktree: true },
      { ...suggestion, name: "Docs", realPath: "/projects/docs", resolvedPath: "/projects/docs", isGitRepository: false },
    ],
    onRepositoriesChange: () => assert.fail("Adding requires a refreshed Host snapshot"),
    onAddRepository: (path) => added.push(path),
    onLaunch,
  };
  await render(<TaskFolderLaunchPicker {...props} />);
  assert.match(container.textContent!, /Library \(child\).*Sibling \(sibling\)/u);
  assert.match(container.textContent!, /Folder is missing/u);
  assert.match(container.textContent!, /Folder is a linked worktree/u);
  assert.match(container.textContent!, /Folder is not a Git repository/u);
  assert.deepEqual([...container.querySelectorAll('[aria-label^="Add"]')].map((item) => item.getAttribute("aria-label")), [
    `Add repository ${lib.path}`, `Add repository ${sibling.path}`, `Add Extra from ${source}`,
  ]);
  await act(async () => button(container, "Launch task folder").click());
  assert.deepEqual(added, []);

  await act(async () => button(container, `Add Extra from ${source}`).click());
  await act(async () => button(container, `Add repository ${lib.path}`).click());
  assert.deepEqual(added, [suggestion.realPath, lib.path]);
  assert.equal(container.querySelectorAll('[role="checkbox"]').length, 1);
  await render(<TaskFolderLaunchPicker {...props} trackedRepositories={[app, { path: suggestion.realPath!, name: "Extra" }]} />);
  assert.match(container.textContent!, /Already tracked/u);
  assert.equal(container.querySelectorAll('[role="checkbox"]').length, 2);

  await act(async () => button(container, "Dismiss").click());
  assert.doesNotMatch(container.textContent!, /Import repositories from/u);
  assert.deepEqual(added, [suggestion.realPath, lib.path]);
  await render(<TaskFolderLaunchPicker {...props} projectKey="remote:ssh:beta:/projects" />);
  assert.match(container.textContent!, /Import repositories from/u);
});

const baseCommit = "a".repeat(40);
const previousCommit = "b".repeat(40);
const createdAt = "2026-11-24T15:00:00.000Z";
function member(repo: typeof app): TaskFolderRepoMember {
  return {
    name: repo.name,
    repositoryPath: repo.path,
    repositoryIdentity: `${projectKey}::repo:${repo.path}`,
    worktreePath: `/worktrees/task/${repo.path.split("/").at(-1)}`,
    branch: "task",
    baseRef: "main",
    baseCommit,
    attachedAt: createdAt,
  };
}

function change(repo: TaskFolderRepoMember, added: number): GitFileChange {
  return {
    path: `${repo.worktreePath}/index.ts`, repoRelativePath: "index.ts", workspaceRelativePath: "index.ts",
    kind: "modified", section: "unstaged", added, removed: 1,
    isStaged: false, isUntracked: false, isConflicted: false,
  };
}

test("repository sections isolate same-named files and PRs, route actions by workspace identity, and show partial rewind", async (t) => {
  const { container, render } = fixture(t);
  const available = member(app);
  const dirty = member(lib);
  const missing = member(sibling);
  const manifest: TaskFolderManifest = {
    projectKey, taskId: "task-1", workspacePath: "/projects", workspaceIdentity: projectKey,
    rootPath: "/worktrees/task", realRootPath: "/worktrees/task", anchorPath: "/",
    projectPath: "/worktrees/task/projects", projectIsWorktree: false, branch: "task",
    createdAt, updatedAt: createdAt, repositories: [available, dirty, missing],
  };
  const ownPr: LinkedPullRequest = {
    host: "github.com", owner: "example", repo: "app", number: 42, url: "https://github.com/example/app/pull/42",
    title: "Update app", headRefName: "task", baseRefName: "main", state: "open", linkedAt: 0, origin: "manual",
  };
  const libPr: LinkedPullRequest = {
    ...ownPr, repo: "lib", url: "https://github.com/example/lib/pull/42", title: "Update library", state: "merged",
  };
  const rewindResult: TaskFolderRewindResult = {
    projectKey, taskId: manifest.taskId,
    rewound: [{ ...available, previousCommit, targetCommit: baseCommit }],
    skipped: [
      { ...dirty, reasonCode: "dirty_worktree", reason: "Untracked changes are present." },
      { ...missing, reasonCode: "missing_worktree", reason: "The checkout directory is missing." },
    ],
  };
  const calls: unknown[] = [];
  const extra = { path: "/projects/extra", name: "Extra" };
  const props: TaskFolderRepoSectionsProps = {
    manifest, rewindResult,
    trackedRepositories: [app, lib, sibling, extra],
    statusByRepository: new Map([
      [available.repositoryIdentity, { checkout: "available", changes: [change(available, 3)], pullRequests: [ownPr] }],
      [dirty.repositoryIdentity, { checkout: "available", changes: [change(dirty, 12)], pullRequests: [libPr] }],
      [missing.repositoryIdentity, { checkout: "missing", changes: [change(missing, 99)], pullRequests: [] }],
    ]),
    onAttachRepository: (request) => calls.push(["attach", request]),
    onRestoreMissing: (request) => calls.push(["restore", request]),
    onOpenDiff: (repo, file) => calls.push(["diff", repo.repositoryIdentity, file.path]),
    onOpenPullRequest: (repo, pr) => calls.push(["pr", repo.repositoryIdentity, pr.url]),
  };
  await render(<TaskFolderRepoSections {...props} />);
  const [appSection, libSection, missingSection] = [...container.querySelectorAll("section[aria-labelledby]")];
  assert.match(appSection!.textContent!, /\+3−1.*#42 Update appopen.*Rewound to a{40}/u);
  assert.doesNotMatch(appSection!.textContent!, /Update library|Local changes kept/u);
  assert.match(libSection!.textContent!, /\+12−1.*#42 Update librarymerged.*Local changes kept.*Untracked changes/u);
  assert.doesNotMatch(libSection!.textContent!, /Rewound to/u);
  assert.match(missingSection!.textContent!, /Checkout is missing.*Diff unavailable.*No pull requests.*Rewind skipped.*directory is missing/u);
  assert.doesNotMatch(missingSection!.textContent!, /\+99|Local changes kept/u);

  assert.equal(container.querySelectorAll('[aria-label^="Attach repository"]').length, 1);
  await act(async () => button(appSection!, "index.ts").click());
  await act(async () => button(libSection!, "#42 Update library").click());
  await act(async () => button(container, `Attach repository ${extra.path}`).click());
  await act(async () => button(container, "Restore missing checkouts").click());
  const scope = { taskId: manifest.taskId, workspacePath: manifest.workspacePath, workspaceIdentity: projectKey };
  assert.deepEqual(calls, [
    ["diff", available.repositoryIdentity, `${available.worktreePath}/index.ts`],
    ["pr", dirty.repositoryIdentity, libPr.url],
    ["attach", { ...scope, repositoryPath: extra.path }],
    ["restore", scope],
  ]);

  await render(<TaskFolderRepoSections {...props} busy rewindResult={{ ...rewindResult, projectKey: "remote:ssh:beta:/projects" }} />);
  assert.equal(button(container, `Attach repository ${extra.path}`).disabled, true);
  assert.equal(button(container, "Restore missing checkouts").disabled, true);
  assert.doesNotMatch(container.textContent!, /Local changes kept|Rewound to|Rewind skipped/u);

  await render(<TaskFolderRepoSections {...props} statusByRepository={new Map([
    [available.repositoryIdentity, { checkout: "available", changes: [] }],
  ])} />);
  assert.match(container.textContent!, /No changes.*Pull request status unavailable/u);
  assert.doesNotMatch(container.textContent!, /Restore missing checkouts/u);
});
