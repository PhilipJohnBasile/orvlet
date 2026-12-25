// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/files-pane-tabs.test.ts
// Files pane tabs (specs/file-editor.md, specs/review-and-diff.md): files opened from the file tree
// become side-pane tabs, one per file and workspace. Opening the same file again activates its tab
// (with the newest request, for example a line to show) instead of adding a duplicate; the same path
// in another workspace identity is another file; tabs can be reordered and closed, and closing the
// active tab activates its neighbour. The tree, its file-name search and content search
// (`/codesearch`) are covered by tests/workspace-file-tree-search.test.ts and
// apps/orvlet-cli/packages/bootstrap/test/review-feedback-broker.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import type { CodeViewerSource } from "../packages/ui/src/lib/codeViewer.ts";
import {
  closeSidePaneTab,
  applyBrowserUseSidePaneEvent,
  getActiveSidePaneTab,
  openCodeViewerSidePane,
  openCodeViewerSidePanes,
  reorderSidePaneTab,
  setActiveSidePaneTab,
  type WorkspaceSidePaneState,
} from "../packages/ui/src/lib/workspaceSidePane.ts";

const fromTree = (path: string, extra: Partial<CodeViewerSource> = {}): CodeViewerSource =>
  ({
    type: "file",
    title: path.split("/").at(-1)!,
    path,
    openMode: "edit",
    workspacePath: "/work/app",
    ...extra,
  }) as CodeViewerSource;

const titles = (state: WorkspaceSidePaneState | null) =>
  (state?.tabs ?? []).map((tab) => (tab.type === "code-viewer" ? tab.source.title : tab.type));
const active = (state: WorkspaceSidePaneState | null) => {
  const tab = getActiveSidePaneTab(state);
  return tab?.type === "code-viewer" ? tab.source.title : tab?.type;
};

test("each file opened from the tree gets one tab; reopening activates it", () => {
  let state: WorkspaceSidePaneState | null = null;
  state = openCodeViewerSidePane(state, fromTree("/work/app/src/main.ts"));
  state = openCodeViewerSidePane(state, fromTree("/work/app/README.md"));
  assert.deepEqual(titles(state), ["main.ts", "README.md"]);
  assert.equal(active(state), "README.md");

  // Reopening main.ts (for example from a link at line 12) reuses its tab with the new request.
  state = openCodeViewerSidePane(
    state,
    fromTree("/work/app/src/main.ts", { line: 12, lineRequestId: "r1" } as never),
  );
  assert.deepEqual(titles(state), ["main.ts", "README.md"], "no duplicate tab");
  assert.equal(active(state), "main.ts");
  const main = getActiveSidePaneTab(state);
  assert.ok(main?.type === "code-viewer" && main.source.type === "file");
  assert.equal((main.source as { line?: number }).line, 12);
  assert.equal((main.source as { openMode?: string }).openMode, "edit");

  // The same path in a remote workspace (its own identity) is a different file.
  state = openCodeViewerSidePane(
    state,
    fromTree("/work/app/src/main.ts", {
      workspaceIdentity: "ssh:build-host",
      title: "main.ts (remote)",
    } as never),
  );
  assert.deepEqual(titles(state), ["main.ts", "README.md", "main.ts (remote)"]);
});

test("tabs switch, reorder and close; closing the active tab activates its neighbour", () => {
  let state: WorkspaceSidePaneState | null = openCodeViewerSidePanes(
    null,
    [
      fromTree("/work/app/a.ts"),
      fromTree("/work/app/b.ts"),
      fromTree("/work/app/a.ts"),
      fromTree("/work/app/c.ts"),
    ],
    null,
    1,
  );
  assert.deepEqual(titles(state), ["a.ts", "b.ts", "c.ts"], "a batch opens each file once");
  assert.equal(active(state), "b.ts", "the requested file of the batch is active");

  const ids = state.tabs.map((tab) => tab.id);
  state = setActiveSidePaneTab(state, ids[2]!);
  assert.equal(active(state), "c.ts");
  state = reorderSidePaneTab(state, ids[2]!, ids[0]!);
  assert.deepEqual(titles(state), ["c.ts", "a.ts", "b.ts"]);

  state = closeSidePaneTab(state, ids[2]!);
  assert.deepEqual(titles(state), ["a.ts", "b.ts"]);
  assert.equal(active(state), "a.ts", "the tab that took its place becomes active");
  state = closeSidePaneTab(state, ids[1]!);
  assert.equal(active(state), "a.ts", "closing an inactive tab keeps the active one");
  state = closeSidePaneTab(state, ids[0]!);
  assert.equal(state, null, "closing the last tab empties the pane");
});

test("BrowserViewReady reuses a matching user Browser tab without a duplicate webview", () => {
  const browserTab = {
    id: "browser:user-tab",
    type: "browser" as const,
    ownerTaskId: "task-1",
    workspaceKey: "/work/app",
    remoteSessionId: "remote-1",
    initialUrl: "http://127.0.0.1/",
    title: "Fixture page",
  };
  const current: WorkspaceSidePaneState = {
    tabs: [
      browserTab,
      { id: "git", type: "git", ownerTaskId: "task-1", workspaceKey: "/work/app" },
    ],
    activeTabId: "git",
  };
  const matching = applyBrowserUseSidePaneEvent(
    current,
    {
      workspaceKey: "/work/app",
      remoteSessionId: "remote-1",
      sessionId: "task-1",
      tabId: browserTab.id,
      browserId: "iab:agent",
      browserGeneration: 4,
    },
    { workspaceKey: "/work/app", remoteSessionId: "remote-1", ownerTaskId: "task-1" },
  );
  assert.equal(matching.shouldReveal, true);
  assert.equal(matching.state.tabs.length, 2);
  assert.deepEqual(matching.state.tabs[0], { ...browserTab, browserId: "iab:agent", browserGeneration: 4 });
  assert.equal(matching.state.activeTabId, browserTab.id);

  const otherScopes = [
    { workspaceKey: "/work/other", remoteSessionId: "remote-1", sessionId: "task-1" },
    { workspaceKey: "/work/app", remoteSessionId: "remote-2", sessionId: "task-1" },
    { workspaceKey: "/work/app", remoteSessionId: "remote-1", sessionId: "task-2" },
  ];
  for (const [index, scope] of otherScopes.entries()) {
    const otherScope = applyBrowserUseSidePaneEvent(
      current,
      {
        ...scope,
        tabId: browserTab.id,
        browserId: `iab:other-agent-${index}`,
        browserGeneration: 5,
      },
      { workspaceKey: "/work/app", remoteSessionId: "remote-1", ownerTaskId: "task-1" },
    );
    assert.equal(otherScope.shouldReveal, false);
    assert.strictEqual(otherScope.state, current, "a late event with another owner or connection cannot create a duplicate tab");
    assert.equal(otherScope.state.activeTabId, "git");
  }
});
