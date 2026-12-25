// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpAppPanelRetentionRow1621.test.ts
// Row 1621, specs/mcp-apps.md "Panel retention across a relaunch": the open MCP App panels of a
// local task are stored per window and per workspace-and-task scope, validated on read, bounded,
// never stored for remote workspaces, and restored closed (restoredAfterRelaunch) so no page runs
// by itself after a relaunch.
import assert from "node:assert/strict";
import test from "node:test";
import type { ArtifactSidePaneTab, McpAppArtifactTarget } from "../src/artifacts/artifactSidePaneTab.js";
import { createArtifactSidePaneTab, openArtifactSidePane } from "../src/artifacts/openArtifactSidePane.js";
import {
  MAX_STORED_MCP_APP_PANEL_SCOPES,
  MAX_STORED_MCP_APP_PANELS_PER_SCOPE,
  mcpAppPanelScopeKey,
  mcpAppPanelStorageKey,
  mcpAppPanelsChanged,
  mcpAppPanelsOfScope,
  readStoredMcpAppPanels,
  restoreStoredMcpAppPanels,
  sanitizeStoredMcpAppPanel,
  writeStoredMcpAppPanels,
} from "../src/artifacts/mcpAppPanelStore.js";
import type { WorkspaceSidePaneState } from "../src/lib/workspaceSidePane.js";

function fakeStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

const WORKSPACE = "/Users/me/project";
const scope = { workspaceKey: WORKSPACE, ownerTaskId: "task-1" };

function target(toolCallId: string, extra: Partial<McpAppArtifactTarget> = {}): McpAppArtifactTarget {
  return {
    kind: "mcp-app",
    sessionId: "task-1",
    serverName: "coedit",
    toolName: "open_board",
    resourceUri: "ui://coedit/board",
    toolCallId,
    toolInput: {},
    toolResultText: "Board opened.",
    structuredContentJson: JSON.stringify({ orvletDocument: { path: "board.md" } }),
    ...extra,
  };
}

function open(state: WorkspaceSidePaneState | null, t: McpAppArtifactTarget, at: number, extra: { taskId?: string; remoteSessionId?: string; workspacePath?: string } = {}) {
  return openArtifactSidePane(
    state,
    {
      taskId: extra.taskId ?? "task-1",
      workspacePath: extra.workspacePath ?? WORKSPACE,
      ...(extra.remoteSessionId ? { remoteSessionId: extra.remoteSessionId } : {}),
      target: t,
    },
    () => at,
  );
}

test("the open panels of exactly the scope are what a relaunch may restore; remote and other tasks are excluded", () => {
  let state = open(null, target("call-1"), 10);
  state = open(state, target("call-2"), 20);
  state = open(state, { ...target("call-3"), sessionId: "task-2" }, 30, { taskId: "task-2" });
  state = open(state, target("call-4"), 40, { remoteSessionId: "remote-1" });
  state = {
    ...state,
    tabs: [...state.tabs, { ...createArtifactSidePaneTab({ taskId: "task-1", workspacePath: WORKSPACE, target: { kind: "file", path: "a.md", title: "a" } }) }],
  };
  const panels = mcpAppPanelsOfScope(state, scope);
  assert.deepEqual(
    panels.map((panel) => panel.target.toolCallId),
    ["call-2", "call-1"],
    "newest first; another task, a remote workspace and file artifacts are not stored",
  );
  assert.equal(panels[0]!.target.structuredContentJson, JSON.stringify({ orvletDocument: { path: "board.md" } }));
  assert.equal(mcpAppPanelsOfScope(state, { workspaceKey: WORKSPACE, ownerTaskId: null }).length, 0, "a draft scope stores nothing");
  assert.equal(mcpAppPanelScopeKey({ workspaceKey: " ", ownerTaskId: "task-1" }), null);
});

test("write, read back, replace and remove one scope; other windows and scopes are untouched", () => {
  const storage = fakeStorage();
  const state = open(open(null, target("call-1"), 10), target("call-2"), 20);
  writeStoredMcpAppPanels("main", scope, mcpAppPanelsOfScope(state, scope), storage, 100);
  writeStoredMcpAppPanels("task:other", scope, mcpAppPanelsOfScope(state, scope), storage, 100);
  const read = readStoredMcpAppPanels("main", scope, storage);
  assert.deepEqual(read.map((panel) => panel.target.toolCallId), ["call-2", "call-1"]);
  assert.equal(readStoredMcpAppPanels("main", { workspaceKey: WORKSPACE, ownerTaskId: "task-2" }, storage).length, 0);
  assert.equal(readStoredMcpAppPanels("main", { workspaceKey: "/Users/me/other", ownerTaskId: "task-1" }, storage).length, 0);

  // Closing one panel replaces the scope's set; closing the last removes the entry.
  const closed = { ...state, tabs: state.tabs.filter((tab) => !(tab as ArtifactSidePaneTab).id.includes("call-2")) };
  assert.equal(mcpAppPanelsChanged(state, closed, scope), true);
  writeStoredMcpAppPanels("main", scope, mcpAppPanelsOfScope(closed, scope), storage, 200);
  assert.deepEqual(readStoredMcpAppPanels("main", scope, storage).map((panel) => panel.target.toolCallId), ["call-1"]);
  writeStoredMcpAppPanels("main", scope, [], storage, 300);
  assert.equal(storage.map.has(mcpAppPanelStorageKey("main")), false, "the last scope removed deletes the key");
  assert.equal(readStoredMcpAppPanels("task:other", scope, storage).length, 2, "another window's record is separate");
});

test("restored panels come back closed, keep their tab id and order, and never duplicate an open panel", () => {
  const storage = fakeStorage();
  const state = open(open(null, target("call-1"), 10), target("call-2"), 20);
  writeStoredMcpAppPanels("main", scope, mcpAppPanelsOfScope(state, scope), storage, 100);

  const restored = restoreStoredMcpAppPanels(null, readStoredMcpAppPanels("main", scope, storage));
  assert.ok(restored);
  assert.deepEqual(restored.tabs.map((tab) => tab.id), state.tabs.map((tab) => tab.id), "same ids, opening order");
  for (const tab of restored.tabs) {
    const artifact = tab as ArtifactSidePaneTab;
    assert.equal(artifact.target.kind, "mcp-app");
    assert.equal((artifact.target as McpAppArtifactTarget).restoredAfterRelaunch, true, "the page waits for Reopen app");
    assert.equal(artifact.ownerTaskId, "task-1");
    assert.equal(artifact.workspaceKey, WORKSPACE);
  }
  // Restoring again on top of the restored state adds nothing.
  assert.equal(restoreStoredMcpAppPanels(restored, readStoredMcpAppPanels("main", scope, storage)), restored);
  // The flag is never stored and does not count as a change.
  assert.equal(mcpAppPanelsChanged(state, restored, scope), false);

  // Reopening (the same open path the tool row uses) drops the flag and keeps the tab.
  const { restoredAfterRelaunch: _flag, ...reopenedTarget } = (restored.tabs[0] as ArtifactSidePaneTab).target as McpAppArtifactTarget;
  const reopened = openArtifactSidePane(restored, { taskId: "task-1", workspacePath: WORKSPACE, target: reopenedTarget });
  assert.equal(reopened.tabs.length, 2);
  assert.equal(((reopened.tabs[0] as ArtifactSidePaneTab).target as McpAppArtifactTarget).restoredAfterRelaunch, undefined);
  assert.equal((reopened.tabs[0] as ArtifactSidePaneTab).openedAt, 10, "the panel keeps its opening time");
});

test("stored records are validated on read: malformed, foreign-scope, non-ui:// and mismatched panels are dropped", () => {
  const storage = fakeStorage();
  const good = sanitizeStoredMcpAppPanel({ workspacePath: WORKSPACE, taskId: "task-1", openedAt: 1, target: target("ok") });
  assert.ok(good);
  const key = mcpAppPanelScopeKey(scope)!;
  storage.setItem(
    mcpAppPanelStorageKey("main"),
    JSON.stringify({
      version: 1,
      entries: {
        [key]: {
          usedAt: 1,
          panels: [
            good,
            { ...good, target: { ...good.target, resourceUri: "https://example.com/app" } },
            { ...good, target: { ...good.target, sessionId: "task-9" } },
            { ...good, taskId: "task-9", target: { ...good.target, sessionId: "task-9" } },
            { ...good, workspacePath: "/Users/me/other" },
            { ...good, target: { ...good.target, toolInput: ["not", "an", "object"] } },
            { ...good, target: { ...good.target, structuredContentJson: "x".repeat(64 * 1024 + 1) } },
            "garbage",
          ],
        },
      },
    }),
  );
  assert.deepEqual(readStoredMcpAppPanels("main", scope, storage).map((panel) => panel.target.toolCallId), ["ok"]);
  storage.setItem(mcpAppPanelStorageKey("main"), "{not json");
  assert.deepEqual(readStoredMcpAppPanels("main", scope, storage), []);
  storage.setItem(mcpAppPanelStorageKey("main"), JSON.stringify({ version: 2, entries: {} }));
  assert.deepEqual(readStoredMcpAppPanels("main", scope, storage), []);
});

test("bounds: panels per scope, scopes per window (least recently used go first), oversized panels are not stored", () => {
  const storage = fakeStorage();
  let state: WorkspaceSidePaneState | null = null;
  for (let index = 0; index < MAX_STORED_MCP_APP_PANELS_PER_SCOPE + 2; index++) state = open(state, target(`call-${index}`), index);
  const panels = mcpAppPanelsOfScope(state, scope);
  assert.equal(panels.length, MAX_STORED_MCP_APP_PANELS_PER_SCOPE, "only the most recently opened panels");
  assert.equal(panels[0]!.target.toolCallId, `call-${MAX_STORED_MCP_APP_PANELS_PER_SCOPE + 1}`);

  for (let index = 0; index < MAX_STORED_MCP_APP_PANEL_SCOPES + 3; index++) {
    const taskScope = { workspaceKey: WORKSPACE, ownerTaskId: `task-${index}` };
    const panel = sanitizeStoredMcpAppPanel({ workspacePath: WORKSPACE, taskId: `task-${index}`, openedAt: index, target: { ...target("c"), sessionId: `task-${index}` } });
    writeStoredMcpAppPanels("main", taskScope, [panel!], storage, 1_000 + index);
  }
  const record = JSON.parse(storage.getItem(mcpAppPanelStorageKey("main"))!) as { entries: Record<string, unknown> };
  assert.equal(Object.keys(record.entries).length, MAX_STORED_MCP_APP_PANEL_SCOPES);
  assert.equal(readStoredMcpAppPanels("main", { workspaceKey: WORKSPACE, ownerTaskId: "task-0" }, storage).length, 0, "the oldest scope went first");
  assert.equal(readStoredMcpAppPanels("main", { workspaceKey: WORKSPACE, ownerTaskId: `task-${MAX_STORED_MCP_APP_PANEL_SCOPES + 2}` }, storage).length, 1);

  const huge = sanitizeStoredMcpAppPanel({ workspacePath: WORKSPACE, taskId: "task-1", openedAt: 1, target: { ...target("big"), toolResultText: "x".repeat(150_000) } });
  assert.equal(huge, null, "a panel over the size bound is not stored, never truncated");
});

test("storage failures keep the live panels working", () => {
  const throwing = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("quota");
    },
  };
  const state = open(null, target("call-1"), 10);
  assert.doesNotThrow(() => writeStoredMcpAppPanels("main", scope, mcpAppPanelsOfScope(state, scope), throwing, 1));
  assert.deepEqual(readStoredMcpAppPanels("main", scope, throwing), []);
});
