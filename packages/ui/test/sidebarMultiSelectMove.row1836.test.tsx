import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor, OrvletTaskBulkMoveResult } from "@orvlet/services";
import type { IPlatformService, OrvletTaskMeta } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider, useTabStoreApi } from "../src/store/TabStoreProvider.js";
import type { WorkspaceTabOptions } from "../src/store/tabStore.js";
import { useTaskQueryCacheStore } from "../src/store/taskQueryCacheStore.js";
import { buildTaskListCacheDescriptor, buildTaskListCacheKeyFromDescriptor } from "../src/lib/taskQueryCache.js";
import { useTaskListMembershipVersion } from "../src/v4/taskListMembershipVersion.js";
import { appActionHistory } from "../src/sidebar-tasks/appActionHistory.js";
import { TaskTriageScope } from "../src/sidebar-tasks/TaskTriageScope.js";
import { TaskSelectionBar } from "../src/sidebar-tasks/TaskSelectionBar.js";
import { TaskProjectMenuItems } from "../src/sidebar-tasks/TaskProjectMenuItems.js";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "../src/components/ui/context-menu.js";
import { useTaskDecorationsStore } from "../src/sidebar-tasks/taskDecorations.js";
import { useTaskRowTriage } from "../src/sidebar-tasks/useTaskRowTriage.js";
import { useTaskSelectionStore } from "../src/sidebar-tasks/taskSelection.js";
import {
  groupMovedItemsByOriginalProject,
  listMovableLocalProjects,
  validateProjectMoveSelection,
} from "../src/sidebar-tasks/taskProjectMove.js";
import { useTaskCollectionStore } from "../src/store/taskCollectionStore.js";

// specs/sidebar-organization.md, "Multi-select and bulk actions": row 1836 moves one or several
// selected tasks to an open local project via moveTasksWorkspace (and retains Move to collection).
function makeTask(id: string, workspacePath = "/local/project", workspaceIdentity?: string): OrvletTaskMeta {
  return {
    taskId: id,
    traceId: `trace-${id}`,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    title: `Task ${id}`,
    createdAt: 100,
    updatedAt: 200,
    mode: "build",
  } as OrvletTaskMeta;
}
const tasks = ["a", "b", "c", "d"].map((id) => makeTask(id));

function Row({ task }: { task: OrvletTaskMeta }) {
  const triage = useTaskRowTriage(task);
  return (
    <div
      role="listitem"
      tabIndex={0}
      data-testid={`row-${task.taskId}`}
      data-selected={triage.isSelected ? "true" : undefined}
      onClick={(event) => void triage.handleClick(event)}
      onKeyDown={(event) => void triage.handleKeyDown(event)}
    >
      {task.title}
    </div>
  );
}

const doc = () => testDom.window.document;
const row = (id: string) => doc().querySelector<HTMLElement>(`[data-testid="row-${id}"]`)!;
const selectedIds = () =>
  tasks.filter((task) => row(task.taskId).dataset.selected === "true").map((task) => task.taskId);

async function click(id: string, init: MouseEventInit) {
  await act(async () => {
    row(id).dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
  });
}
async function key(id: string, init: KeyboardEventInit) {
  await act(async () => {
    row(id).dispatchEvent(new testDom.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });
}

test("multi-select by click and keyboard, Escape clears, bulk move calls setTaskCollection once per task", async () => {
  const calls: Array<{ workspacePath: string; taskId: string; groupId: string | null }> = [];
  const services = {
    settingService: { get: async () => ({}) },
    broadcastService: {},
    orvletAgentService: {},
    orvletTaskService: {
      setTaskCollection: async (input: { workspacePath: string; taskId: string; groupId: string | null }) => {
        calls.push(input);
      },
    },
  } as unknown as IServiceAccessor;
  useTaskSelectionStore.getState().clear();
  useTaskCollectionStore.setState({
    collections: [{ id: "col-1", title: "Launch", color: "blue" }],
  } as never);
  const container = doc().getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider initialLocale="en-US">
          <PlatformProvider platform={{} as IPlatformService}>
          <ServiceProvider services={services}>
            <TooltipProvider>
              <TaskSelectionBar />
            </TooltipProvider>
            <TaskTriageScope tasks={tasks}>
              {tasks.map((task) => (
                <Row key={task.taskId} task={task} />
              ))}
            </TaskTriageScope>
          </ServiceProvider>
          </PlatformProvider>
        </OrvletIntlProvider>,
      ),
    );
    assert.equal(doc().querySelector('[data-testid="sidebar-selection-bar"]'), null, "no bar without a selection");

    const toggle = { ctrlKey: true, metaKey: true };
    await click("a", toggle);
    await click("c", toggle);
    assert.deepEqual(selectedIds(), ["a", "c"]);
    assert.ok(doc().querySelector('[data-testid="sidebar-selection-bar"]'), "bar shows with a selection");

    await click("d", { shiftKey: true });
    assert.deepEqual(selectedIds(), ["a", "c", "d"], "range extends from the last toggled row");

    await key("b", { key: " " });
    assert.deepEqual(selectedIds(), ["a", "b", "c", "d"], "Space toggles while a selection exists");
    await key("b", { key: " ", shiftKey: true });
    assert.deepEqual(selectedIds(), ["a", "c", "d"], "Shift+Space toggles off");

    await key("a", { key: "Escape" });
    assert.deepEqual(selectedIds(), [], "Escape clears");
    assert.equal(doc().querySelector('[data-testid="sidebar-selection-bar"]'), null);

    await key("b", { key: " ", shiftKey: true });
    assert.deepEqual(selectedIds(), ["b"], "Shift+Space starts a selection from the keyboard");
    await key("c", { key: " " });
    assert.deepEqual(selectedIds(), ["b", "c"]);

    const more = doc().querySelector<HTMLElement>('[data-testid="sidebar-selection-more"]')!;
    await act(async () => {
      more.dispatchEvent(new testDom.window.MouseEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
    });
    const move = doc().querySelector<HTMLElement>('[data-testid="sidebar-bulk-move"]');
    assert.ok(move, "bulk menu offers Move to collection");
    await act(async () => {
      move.focus();
      move.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
    });
    const target = Array.from(doc().querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent?.includes("Launch"),
    );
    assert.ok(target, "collection is listed as a target");
    await act(async () => {
      target.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    assert.deepEqual(
      calls.map((call) => [call.taskId, call.groupId]).sort(),
      [
        ["b", "col-1"],
        ["c", "col-1"],
      ],
    );
    assert.deepEqual(selectedIds(), [], "selection clears after the move");
  } finally {
    await act(async () => root.unmount());
    useTaskSelectionStore.getState().clear();
  }
});

function TabSeeder({
  tabs,
}: {
  tabs: ReadonlyArray<{ workspacePath: string; options?: WorkspaceTabOptions }>;
}) {
  const store = useTabStoreApi();
  useEffect(() => {
    for (const entry of tabs) {
      store.getState().ensureWorkspaceTab(entry.workspacePath, entry.options);
    }
  }, [store, tabs]);
  return null;
}

function MembershipVersionProbe({ onChange }: { onChange: (version: number) => void }) {
  const version = useTaskListMembershipVersion();
  useEffect(() => {
    onChange(version);
  }, [onChange, version]);
  return null;
}

test("row 1836 pure project-move helpers order local projects, exclude remote/read-only/archived/conversation, and group Undo by origin", () => {
  const tabs = [
    { id: "1", kind: "workspace" as const, label: "No project", workspacePath: "/home/.orvlet/workspace/default", workspacePurpose: "conversation" as const },
    { id: "2", kind: "workspace" as const, label: "Alpha", workspacePath: "/local/alpha" },
    { id: "3", kind: "workspace" as const, label: "Beta", workspacePath: "/local/beta" },
    { id: "4", kind: "workspace" as const, label: "ReadOnly", workspacePath: "/local/ro", availability: "unavailable-local-directory" as const },
    { id: "5", kind: "workspace" as const, label: "Archived", workspacePath: "/local/archived" },
    { id: "6", kind: "workspace" as const, label: "RemoteBeta", workspacePath: "/local/beta", workspaceIdentity: "remote:ssh:prod:22:u:/local/beta", remoteSessionId: "r-1" },
  ];
  const options = listMovableLocalProjects({
    tabs,
    displayNames: { "/local/beta": "Beta Custom" },
    projectPrefs: {
      "/local/beta": { pinned: true },
      "/local/archived": { archived: true },
    },
    selectedTargets: [{ task: makeTask("t1", "/local/alpha") }],
  });
  assert.deepEqual(
    options.map((option) => [option.key, option.label, option.isCurrentForAll]),
    [
      ["/local/beta", "Beta Custom", false],
      ["/local/alpha", "Alpha", true],
    ],
  );

  // Remote source with matching local path is refused.
  const remoteValidation = validateProjectMoveSelection(
    [{ task: makeTask("r1", "/local/alpha", "remote:ssh:prod:22:u:/local/alpha"), remoteSessionId: "r-1" }],
    { workspacePath: "/local/beta" },
  );
  assert.equal(remoteValidation.ok, false);
  if (!remoteValidation.ok) {
    assert.equal(remoteValidation.kind, "remote");
    assert.match(remoteValidation.message, /Remote and cross-environment tasks cannot be moved/u);
  }

  // Invalid relative destination is refused.
  const invalidDest = validateProjectMoveSelection(
    [{ task: makeTask("t1", "/local/alpha") }],
    { workspacePath: "relative/path" },
  );
  assert.equal(invalidDest.ok, false);
  if (!invalidDest.ok) assert.equal(invalidDest.kind, "invalid-destination");

  // Multi-origin grouping for Undo.
  const grouped = groupMovedItemsByOriginalProject([
    { taskId: "t1", source: { workspacePath: "/local/a" } },
    { taskId: "t2", source: { workspacePath: "/local/c" } },
    { taskId: "t3", source: { workspacePath: "/local/a" } },
  ]);
  assert.deepEqual(
    grouped.map((group) => [group.workspacePath, group.items.map((item) => item.taskId)]),
    [
      ["/local/a", ["t1", "t3"]],
      ["/local/c", ["t2"]],
    ],
  );
});

test("row 1836 UI multi-select -> Move to project picker updates cache cleanly with Undo and zero broadcast loops", async () => {
  const projectA = "/local/alpha";
  const projectB = "/local/beta";
  const localTasks = [
    makeTask("t1", projectA),
    makeTask("t2", projectA),
    makeTask("t3", projectB),
  ];
  const bulkCalls: Array<{ items: Array<{ taskId: string; source: { workspacePath: string } }>; destination: { workspacePath: string } }> = [];
  const versionHistory: number[] = [];

  const services = {
    settingService: { get: async () => ({}) },
    broadcastService: {},
    orvletAgentService: {},
    orvletTaskService: {
      moveTasksWorkspace: async (params: {
        items: Array<{ taskId: string; source: { workspacePath: string; workspaceIdentity?: string } }>;
        destination: { workspacePath: string; workspaceIdentity?: string };
      }): Promise<OrvletTaskBulkMoveResult> => {
        bulkCalls.push(params);
        return {
          destination: params.destination,
          moved: params.items.map((item) => ({
            taskId: item.taskId,
            source: item.source,
            meta: makeTask(item.taskId, params.destination.workspacePath),
          })),
          skipped: [],
          failed: [],
        };
      },
    },
  } as unknown as IServiceAccessor;

  useTaskSelectionStore.getState().clear();
  useTaskQueryCacheStore.getState().clearAll();
  appActionHistory.clear();

  const descA = buildTaskListCacheDescriptor({
    kind: "workspace",
    workspaceScopes: [{ workspacePath: projectA }],
    sortBy: "updated",
    expanded: true,
  });
  const descB = buildTaskListCacheDescriptor({
    kind: "workspace",
    workspaceScopes: [{ workspacePath: projectB }],
    sortBy: "updated",
    expanded: true,
  });
  const keyA = buildTaskListCacheKeyFromDescriptor(descA);
  const keyB = buildTaskListCacheKeyFromDescriptor(descB);
  useTaskQueryCacheStore.getState().setQueryResults([
    { queryKey: keyA, descriptor: descA, items: [localTasks[0]!, localTasks[1]!], total: 2, hasMore: false },
    { queryKey: keyB, descriptor: descB, items: [localTasks[2]!], total: 1, hasMore: false },
  ]);
  useTaskDecorationsStore.getState().setTaskIcon(`${projectA}::t1`, "🚀");

  const tabSeed: ReadonlyArray<{ workspacePath: string; options?: WorkspaceTabOptions }> = [
    { workspacePath: projectA },
    { workspacePath: projectB },
    {
      workspacePath: projectB,
      options: {
        workspaceIdentity: `remote:ssh:prod:22:u:${projectB}`,
        remoteSessionId: "remote-1",
      },
    },
    { workspacePath: "/home/.orvlet/workspace/default", options: { workspacePurpose: "conversation" } },
  ];

  const container = doc().getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider initialLocale="en-US">
          <PlatformProvider platform={{} as IPlatformService}>
            <ServiceProvider services={services}>
              <TabStoreProvider>
                <TabSeeder tabs={tabSeed} />
                <MembershipVersionProbe onChange={(v) => versionHistory.push(v)} />
                <TooltipProvider>
                  <TaskSelectionBar />
                </TooltipProvider>
                <TaskTriageScope tasks={localTasks}>
                  {localTasks.map((task) => (
                    <Row key={`${task.workspacePath}::${task.taskId}`} task={task} />
                  ))}
                </TaskTriageScope>
              </TabStoreProvider>
            </ServiceProvider>
          </PlatformProvider>
        </OrvletIntlProvider>,
      ),
    );

    const toggle = { ctrlKey: true, metaKey: true };
    await click("t1", toggle);
    await click("t2", toggle);
    assert.equal(useTaskSelectionStore.getState().selectedKeys.length, 2);

    const versionsBeforeMove = versionHistory.length;
    const pickerButton = doc().querySelector<HTMLElement>('[data-testid="sidebar-selection-move-to-project"]');
    assert.ok(pickerButton, "selection bar exposes Move to project picker button");
    await act(async () => {
      pickerButton.dispatchEvent(new testDom.window.MouseEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
    });

    // Only open local projects appear (not the remote tab with the same path or conversation tab).
    const menuItems = Array.from(doc().querySelectorAll<HTMLElement>('[role="menuitem"]'));
    assert.equal(menuItems.length, 2, "only the two open local projects are listed");
    const betaOption = doc().querySelector<HTMLElement>(`[data-testid="sidebar-selection-move-project-${projectB}"]`);
    assert.ok(betaOption, "destination local project appears in picker");
    const alphaOption = doc().querySelector<HTMLElement>(`[data-testid="sidebar-selection-move-project-${projectA}"]`);
    assert.equal(alphaOption?.getAttribute("aria-disabled"), "true", "current project of all selected tasks is disabled");

    await act(async () => {
      betaOption.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    assert.equal(bulkCalls.length, 1, "one bulk service call without loops");
    assert.deepEqual(
      bulkCalls[0]?.items.map((item) => item.taskId),
      ["t1", "t2"],
    );
    assert.equal(bulkCalls[0]?.destination.workspacePath, projectB);

    // Query cache updated immediately: A lost t1 & t2, B gained t1 & t2.
    const cache = useTaskQueryCacheStore.getState();
    assert.deepEqual(cache.resultsByQueryKey[keyA]?.taskKeys, []);
    assert.deepEqual(
      cache.resultsByQueryKey[keyB]?.taskKeys.slice().sort(),
      [`${projectB}::t1`, `${projectB}::t2`, `${projectB}::t3`],
    );
    // Membership version bumped exactly once (no broadcast loop).
    assert.equal(versionHistory.length - versionsBeforeMove, 1, "single membership bump, no broadcast loop");
    // Selection cleared and task decoration migrated to new entity key.
    assert.deepEqual(useTaskSelectionStore.getState().selectedKeys, []);
    assert.equal(useTaskDecorationsStore.getState().taskIcons[`${projectA}::t1`], undefined);
    assert.equal(useTaskDecorationsStore.getState().taskIcons[`${projectB}::t1`], "🚀");

    // Undo moves both tasks back to projectA in one call.
    const undoOutcome = await act(async () => appActionHistory.undo());
    assert.equal(undoOutcome.status, "applied");
    assert.equal(bulkCalls.length, 2);
    assert.equal(bulkCalls[1]?.destination.workspacePath, projectA);
    assert.deepEqual(
      bulkCalls[1]?.items.map((item) => item.taskId),
      ["t1", "t2"],
    );
    assert.deepEqual(
      useTaskQueryCacheStore.getState().resultsByQueryKey[keyA]?.taskKeys.slice().sort(),
      [`${projectA}::t1`, `${projectA}::t2`],
    );
  } finally {
    await act(async () => root.unmount());
    useTaskSelectionStore.getState().clear();
    useTaskQueryCacheStore.getState().clearAll();
    useTaskDecorationsStore.getState().setTaskIcon(`${projectA}::t1`, null);
    useTaskDecorationsStore.getState().setTaskIcon(`${projectB}::t1`, null);
    appActionHistory.clear();
  }
});

test("row 1836 UI refuses moving a selection containing a remote task and leaves selection & service untouched", async () => {
  const projectA = "/local/alpha";
  const projectB = "/local/beta";
  const mixedTasks = [
    makeTask("local-1", projectA),
    makeTask("remote-1", projectA, `remote:ssh:prod:22:u:${projectA}`),
  ];
  let moveCalls = 0;
  const services = {
    settingService: { get: async () => ({}) },
    broadcastService: {},
    orvletAgentService: {},
    orvletTaskService: {
      moveTasksWorkspace: async () => {
        moveCalls += 1;
        return { destination: { workspacePath: projectB }, moved: [], skipped: [], failed: [] };
      },
    },
  } as unknown as IServiceAccessor;

  useTaskSelectionStore.getState().clear();
  const tabSeed: ReadonlyArray<{ workspacePath: string; options?: WorkspaceTabOptions }> = [
    { workspacePath: projectA },
    { workspacePath: projectB },
  ];

  const container = doc().getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider initialLocale="en-US">
          <PlatformProvider platform={{} as IPlatformService}>
            <ServiceProvider services={services}>
              <TabStoreProvider>
                <TabSeeder tabs={tabSeed} />
                <TooltipProvider>
                  <TaskSelectionBar />
                </TooltipProvider>
                <TaskTriageScope
                  tasks={mixedTasks}
                  remoteSessionIdOf={(task) => (task.workspaceIdentity ? "remote-sess-1" : undefined)}
                >
                  {mixedTasks.map((task) => (
                    <Row key={`${task.workspaceIdentity ?? task.workspacePath}::${task.taskId}`} task={task} />
                  ))}
                </TaskTriageScope>
              </TabStoreProvider>
            </ServiceProvider>
          </PlatformProvider>
        </OrvletIntlProvider>,
      ),
    );

    const toggle = { ctrlKey: true, metaKey: true };
    await click("local-1", toggle);
    await click("remote-1", toggle);
    assert.equal(useTaskSelectionStore.getState().selectedKeys.length, 2);

    const pickerButton = doc().querySelector<HTMLElement>('[data-testid="sidebar-selection-move-to-project"]')!;
    await act(async () => {
      pickerButton.dispatchEvent(new testDom.window.MouseEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
    });
    assert.ok(
      doc().querySelector('[data-testid="sidebar-selection-move-project-remote-notice"]'),
      "picker displays notice when remote tasks are selected",
    );
    const betaOption = doc().querySelector<HTMLElement>(`[data-testid="sidebar-selection-move-project-${projectB}"]`)!;
    await act(async () => {
      betaOption.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    assert.equal(moveCalls, 0, "service is never called when selection includes a remote task");
    assert.equal(useTaskSelectionStore.getState().selectedKeys.length, 2, "selection is preserved on refusal");
    const toastHost = doc().getElementById("orvlet-toast-host");
    assert.match(
      toastHost?.textContent ?? "",
      /Remote and cross-environment tasks cannot be moved to another project\./u,
    );
  } finally {
    await act(async () => root.unmount());
    useTaskSelectionStore.getState().clear();
  }
});

test("row 1836 single-task context menu moves 1 local task to another project and explains refusal on remote tasks", async () => {
  if (typeof globalThis.DOMRect === "undefined") {
    class PolyfillDOMRect {
      x: number;
      y: number;
      width: number;
      height: number;
      top: number;
      right: number;
      bottom: number;
      left: number;
      constructor(x = 0, y = 0, width = 0, height = 0) {
        this.x = x;
        this.y = y;
        this.width = width;
        this.height = height;
        this.top = y;
        this.right = x + width;
        this.bottom = y + height;
        this.left = x;
      }
      static fromRect(rect: { x?: number; y?: number; width?: number; height?: number } = {}) {
        return new PolyfillDOMRect(rect.x, rect.y, rect.width, rect.height);
      }
      toJSON() {
        return { ...this };
      }
    }
    (globalThis as unknown as { DOMRect: typeof PolyfillDOMRect }).DOMRect = PolyfillDOMRect;
  }
  const projectA = "/local/alpha";
  const projectB = "/local/beta";
  const localTask = makeTask("single-1", projectA);
  const remoteTask = makeTask("remote-1", projectA, `remote:ssh:prod:22:u:${projectA}`);
  const bulkCalls: Array<{ items: Array<{ taskId: string }>; destination: { workspacePath: string } }> = [];

  const services = {
    settingService: { get: async () => ({}) },
    broadcastService: {},
    orvletAgentService: {},
    orvletTaskService: {
      moveTasksWorkspace: async (params: {
        items: Array<{ taskId: string; source: { workspacePath: string } }>;
        destination: { workspacePath: string };
      }): Promise<OrvletTaskBulkMoveResult> => {
        bulkCalls.push(params);
        return {
          destination: params.destination,
          moved: params.items.map((item) => ({
            taskId: item.taskId,
            source: item.source,
            meta: makeTask(item.taskId, params.destination.workspacePath),
          })),
          skipped: [],
          failed: [],
        };
      },
    },
  } as unknown as IServiceAccessor;

  const tabSeed: ReadonlyArray<{ workspacePath: string; options?: WorkspaceTabOptions }> = [
    { workspacePath: projectA },
    { workspacePath: projectB },
  ];

  const container = doc().getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider initialLocale="en-US">
          <PlatformProvider platform={{} as IPlatformService}>
            <ServiceProvider services={services}>
              <TabStoreProvider>
                <TabSeeder tabs={tabSeed} />
                <ContextMenu>
                  <ContextMenuTrigger asChild>
                    <div data-testid="local-trigger">Local</div>
                  </ContextMenuTrigger>
                  <ContextMenuContent>
                    <TaskProjectMenuItems task={localTask} />
                  </ContextMenuContent>
                </ContextMenu>
                <ContextMenu>
                  <ContextMenuTrigger asChild>
                    <div data-testid="remote-trigger">Remote</div>
                  </ContextMenuTrigger>
                  <ContextMenuContent>
                    <TaskProjectMenuItems task={remoteTask} remoteSessionId="remote-sess-1" />
                  </ContextMenuContent>
                </ContextMenu>
              </TabStoreProvider>
            </ServiceProvider>
          </PlatformProvider>
        </OrvletIntlProvider>,
      ),
    );

    // Open single-task context menu for local task and choose Project B.
    const localTrigger = doc().querySelector<HTMLElement>('[data-testid="local-trigger"]')!;
    await act(async () => {
      localTrigger.dispatchEvent(new testDom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    });
    const moveTrigger = doc().querySelector<HTMLElement>('[data-testid="task-move-to-project"]');
    assert.ok(moveTrigger, "single-task menu renders Move to project submenu");
    assert.notEqual(moveTrigger.getAttribute("aria-disabled"), "true");
    await act(async () => {
      moveTrigger.focus();
      moveTrigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
    });
    const betaChoice = doc().querySelector<HTMLElement>(`[data-testid="task-move-project-${projectB}"]`)!;
    assert.ok(betaChoice, "Project B is listed in single-task Move to project submenu");
    await act(async () => {
      betaChoice.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    assert.equal(bulkCalls.length, 1);
    assert.deepEqual(bulkCalls[0]?.items.map((item) => item.taskId), ["single-1"]);
    assert.equal(bulkCalls[0]?.destination.workspacePath, projectB);

    // Open single-task context menu for remote task: Move to project is disabled with clear English reason.
    const remoteTrigger = doc().querySelector<HTMLElement>('[data-testid="remote-trigger"]')!;
    await act(async () => {
      remoteTrigger.dispatchEvent(new testDom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    });
    const remoteMoveTriggers = Array.from(doc().querySelectorAll<HTMLElement>('[data-testid="task-move-to-project"]'));
    const remoteMove = remoteMoveTriggers[remoteMoveTriggers.length - 1];
    assert.equal(remoteMove?.getAttribute("aria-disabled"), "true", "remote task Move to project is disabled");
    assert.match(
      remoteMove?.parentElement?.getAttribute("title") ?? "",
      /Remote and cross-environment tasks cannot be moved to another project\./u,
    );
  } finally {
    await act(async () => root.unmount());
    appActionHistory.clear();
  }
});
