// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --import ./packages/ui/test/assetStubLoader.mjs --test packages/ui/test/gitPaneTaskFolderPanel.row3289.test.tsx
// Row 3289: the Git pane's Task folders section against a scripted Host system service
// (specs/multi-folder-projects.md, "Desktop wiring").
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { TaskFolderProjectView } from "@orvlet/shared/task-folder-view";
import { testDom } from "./domGlobals.js";

const calls: Array<{ method: string; request: Record<string, unknown> }> = [];
const pendingReads: Array<{ request: Record<string, unknown>; resolve: (view: TaskFolderProjectView) => void }> = [];
let holdReads = false;
let confirmAction: () => Promise<boolean> = async () => true;

const view = (projectKey: string, extra: Partial<TaskFolderProjectView> = {}): TaskFolderProjectView => ({
  projectKey,
  choices: [{ path: `${projectKey}/app`, name: "app" }, { path: `${projectKey}/lib`, name: "lib" }],
  trackedRepositories: [],
  exclusions: [],
  discovered: [{ path: `${projectKey}/vendor`, realPath: `${projectKey}/vendor`, name: "vendor", relativePath: "vendor", depth: 1, relation: "child" }],
  discovery: { visitedDirectories: 7, truncated: false },
  suggestions: [],
  suggestionErrors: [],
  taskFolders: [],
  ...extra,
});

const systemService = {
  getTaskFolders: (request: Record<string, unknown>) => {
    calls.push({ method: "getTaskFolders", request });
    if (holdReads) return new Promise<TaskFolderProjectView>((resolve) => pendingReads.push({ request, resolve }));
    return Promise.resolve(view(String(request.workspacePath)));
  },
  updateTaskFolderProject: async (request: Record<string, unknown>) => { calls.push({ method: "updateTaskFolderProject", request }); return view(String(request.workspacePath)); },
  createTaskFolder: async (request: Record<string, unknown>) => { calls.push({ method: "createTaskFolder", request }); return {}; },
  attachTaskFolderRepository: async () => ({}),
  restoreTaskFolder: async () => ({}),
  rewindTaskFolder: async () => ({}),
  removeTaskFolder: async (request: Record<string, unknown>) => { calls.push({ method: "removeTaskFolder", request }); return { taskId: request.taskId, removed: [], kept: [], manifestRemoved: true }; },
};
mock.module(new URL("../src/hooks/useWorkspaceServices.tsx", import.meta.url), {
  namedExports: {
    useWorkspaceServicesResolution: () => ({ rpcReady: true, services: { systemService } }),
    useOptionalBaseWorkspaceServices: () => null,
    useBaseWorkspaceServices: () => ({ systemService }),
    useWorkspaceServices: () => ({ systemService }),
  },
});
mock.module(new URL("../src/hooks/useConfirmDialog.ts", import.meta.url), {
  namedExports: { useConfirmDialog: () => confirmAction },
});
const { GitPaneTaskFolderPanel, taskFolderIdFromBranch } = await import("../src/GitPane/GitPaneTaskFolderPanel.js");

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
const byLabel = (container: Element, label: string) => {
  const found = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  assert.ok(found, `button ${label}`);
  return found;
};
const byText = (container: Element, text: string) => {
  const found = [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === text);
  assert.ok(found, `button ${text}`);
  return found;
};

test("task folder IDs come from the branch and stay inside the allowed characters", () => {
  assert.equal(taskFolderIdFromBranch("task-folder/1", 36), "task-folder-1-10");
  assert.equal(taskFolderIdFromBranch("///", 35), "task-folder-z");
});

test("the panel routes add, exclude, subset launch and confirmed removal to the Host and drops stale reads", async () => {
  const document = testDom.window.document;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<GitPaneTaskFolderPanel workspacePath="/work/a" />));
    await act(async () => pause());
    assert.match(container.textContent ?? "", /Scanned 7 folders/u);

    await act(async () => byLabel(container, "Add repository /work/a/vendor").click());
    await act(async () => pause());
    await act(async () => byLabel(container, "Exclude repository /work/a/vendor").click());
    await act(async () => pause());
    const updates = calls.filter((call) => call.method === "updateTaskFolderProject").map((call) => call.request);
    assert.deepEqual(updates, [
      { workspacePath: "/work/a", action: "track", path: "/work/a/vendor" },
      { workspacePath: "/work/a", action: "exclude", path: "/work/a/vendor" },
    ]);

    const toggles = container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]');
    await act(async () => toggles[1]!.click());
    await act(async () => byText(container, "Launch task folder").click());
    await act(async () => pause());
    const created = calls.find((call) => call.method === "createTaskFolder")!.request;
    assert.equal(created.branch, "task-folder/1");
    assert.match(String(created.taskId), /^task-folder-1-[0-9a-z]+$/u);
    assert.deepEqual(created.repositories, ["/work/a/app"]);
    assert.deepEqual(created.trackedFolders, ["/work/a/app", "/work/a/lib"]);

    // A read for the previous project that resolves after the switch is dropped.
    holdReads = true;
    await act(async () => root.render(<GitPaneTaskFolderPanel workspacePath="/work/b" />));
    await act(async () => root.render(<GitPaneTaskFolderPanel workspacePath="/work/c" />));
    const staleB = pendingReads.find((read) => read.request.workspacePath === "/work/b")!;
    const currentC = pendingReads.find((read) => read.request.workspacePath === "/work/c")!;
    await act(async () => { staleB.resolve(view("/work/b")); await pause(); });
    assert.equal(container.textContent ?? "", "", "the stale response for /work/b is not shown");
    const manifest = {
      taskId: "tf-c", workspacePath: "/work/c", projectKey: "/work/c", rootPath: "/wt/tf-c", realRootPath: "/wt/tf-c",
      anchorPath: "/work/c", projectPath: "/wt/tf-c", projectIsWorktree: false, branch: "task-folder/1",
      repositories: [], createdAt: "2026-12-15T00:00:00.000Z", updatedAt: "2026-12-15T00:00:00.000Z",
    };
    await act(async () => { currentC.resolve(view("/work/c", { taskFolders: [{ manifest, members: [] }] })); await pause(); });
    assert.match(container.textContent ?? "", /\/work\/c\/app/u);
    holdReads = false;

    await act(async () => byText(container, "Remove…").click());
    await act(async () => pause());
    const removal = calls.find((call) => call.method === "removeTaskFolder")!.request;
    assert.deepEqual(removal, { workspacePath: "/work/c", taskId: "tf-c", confirm: true, expectedRevision: manifest.updatedAt });

    holdReads = true;
    let finish!: (answer: boolean) => void;
    confirmAction = () => new Promise<boolean>((resolve) => { finish = resolve; });
    await act(async () => root.render(<GitPaneTaskFolderPanel workspacePath="/work/d" />));
    const currentD = pendingReads.find((read) => read.request.workspacePath === "/work/d")!;
    const next = { ...manifest, taskId: "tf-d", workspacePath: "/work/d", projectKey: "/work/d" };
    await act(async () => { currentD.resolve(view("/work/d", { taskFolders: [{ manifest: next, members: [] }] })); await pause(); });
    await act(async () => byText(container, "Remove…").click());
    await act(async () => root.render(<GitPaneTaskFolderPanel workspacePath="/work/e" />));
    await act(async () => { finish(true); await pause(); });
    assert.equal(calls.filter((call) => call.method === "removeTaskFolder").length, 1, "a late confirmation cannot remove the previous owner's folder");
  } finally {
    holdReads = false;
    confirmAction = async () => true;
    await act(async () => root.unmount());
    container.remove();
  }
});
