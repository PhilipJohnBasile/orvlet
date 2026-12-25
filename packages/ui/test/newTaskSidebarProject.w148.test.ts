// Run with: pnpm exec tsx --test packages/ui/test/newTaskSidebarProject.w148.test.ts
// New thread defaults to the sidebar project (specs/sidebar-organization.md, "New task"): the global
// New task uses the project the sidebar shows when the active workspace is No project, while an
// explicit No project choice (no project open) still starts there.
import assert from "node:assert/strict";
import test from "node:test";
import { createTabStore } from "../src/store/tabStore.js";
import { INITIAL_PANE_LAYOUT } from "../src/v4/paneLayoutTree.js";
import { resolveWorkbenchNewTaskTarget } from "../src/v4/workbenchNewTaskTarget.js";

const PROJECT_A = "/projects/alpha";
const PROJECT_B = "/projects/beta";
const NO_PROJECT = "/Users/me/.orvlet/workspace/default";

test("with No project active, New task uses the project shown in the sidebar", () => {
  const target = resolveWorkbenchNewTaskTarget({
    activeWorkspacePath: NO_PROJECT,
    activeWorkspaceIdentity: null,
    activeWorkspacePurpose: "conversation",
    sidebarProject: { workspacePath: PROJECT_B, workspaceIdentity: "ssh:build-box/projects/beta" },
    activeGroup: null,
    paneLayout: INITIAL_PANE_LAYOUT,
  });
  assert.deepEqual(target, {
    workspacePath: PROJECT_B,
    workspaceIdentity: "ssh:build-box/projects/beta",
  });
});

test("without an open project, an explicit No project choice still starts there", () => {
  const target = resolveWorkbenchNewTaskTarget({
    activeWorkspacePath: NO_PROJECT,
    activeWorkspaceIdentity: null,
    activeWorkspacePurpose: "conversation",
    sidebarProject: null,
    activeGroup: null,
    paneLayout: INITIAL_PANE_LAYOUT,
  });
  assert.deepEqual(target, { workspacePath: NO_PROJECT });
});

test("an active project keeps its own workspace even when another project is listed", () => {
  const target = resolveWorkbenchNewTaskTarget({
    activeWorkspacePath: PROJECT_A,
    activeWorkspaceIdentity: null,
    activeWorkspacePurpose: "project",
    sidebarProject: { workspacePath: PROJECT_B },
    activeGroup: null,
    paneLayout: INITIAL_PANE_LAYOUT,
  });
  assert.deepEqual(target, { workspacePath: PROJECT_A });
});

test("the tab store keeps the last project selected while No project is active", () => {
  const store = createTabStore(null);
  const projectA = store.getState().addTab(PROJECT_A);
  store.getState().addTab(NO_PROJECT, { workspacePurpose: "conversation" });
  assert.equal(store.getState().activeWorkspacePath, NO_PROJECT);
  assert.equal(store.getState().lastActiveProjectWorkspacePath, PROJECT_A, "No project does not clear the project");

  const projectB = store.getState().addTab(PROJECT_B);
  store.getState().activateTab(projectA);
  assert.equal(store.getState().lastActiveProjectWorkspacePath, PROJECT_A);
  store.getState().activateTab(projectB);
  assert.equal(store.getState().lastActiveProjectWorkspacePath, PROJECT_B);
});
