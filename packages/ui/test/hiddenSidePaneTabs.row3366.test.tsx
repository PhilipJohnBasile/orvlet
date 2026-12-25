import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { useAppPanels } from "../src/hooks/useAppPanels.js";
import { useSettings } from "../src/hooks/useSettingService.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { saveTaskSidePaneMemoryState } from "../src/lib/taskSidePaneMemory.js";
import { activateWorkChatSidePane } from "../src/lib/workspaceSidePane.js";
import { useWhiteboardStore } from "../src/store/whiteboardStore.js";
import { createTestSettingsServices, TestProviders } from "./providerTestHarness.js";

const workspacePath = "/same/path";

async function mountPanels(
  identity: string,
  services = createTestSettingsServices({ experimentalWorkspaceTools: true }),
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let panels!: ReturnType<typeof useAppPanels>;
  let settings!: ReturnType<typeof useSettings>;
  function Probe({
    workspace,
    task,
    session,
  }: {
    workspace: string;
    task: string;
    session: string;
  }) {
    settings = useSettings();
    panels = useAppPanels({
      workspaceAbsPath: workspacePath,
      workspaceIdentity: workspace,
      workspaceRemoteSessionId: session,
      activeTaskId: task,
      sidePaneOwnerId: task,
      isDesktop: true,
      defaultWhiteboardNamePrefix: "Board",
    });
    return null;
  }
  const render = async (workspace: string, task = "task", session = "remote-a") =>
    act(async () =>
      root.render(
        <OrvletIntlProvider>
          <TestProviders services={services}>
            <Probe workspace={workspace} task={task} session={session} />
          </TestProviders>
        </OrvletIntlProvider>,
      ),
    );
  await render(identity);
  return {
    render,
    get panels() {
      return panels;
    },
    tabs: () => panels.sidePaneState?.tabs ?? [],
    async setTools(enabled: boolean) {
      await act(async () => settings.update({ experimentalWorkspaceTools: enabled }));
      assert.equal(settings.settings?.experimentalWorkspaceTools, enabled);
    },
    async openFile(name: string) {
      await act(async () =>
        panels.handleOpenCodeViewer({
          type: "file",
          path: workspacePath + "/" + name,
          title: name,
          openMode: "edit",
        }),
      );
      return panels.sidePaneState!.tabs.at(-1)!;
    },
    async dispose() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

for (const action of ["all", "others"] as const) {
  test(
    "Close " + action + " preserves hidden tabs, their owners and the original board",
    async (t) => {
      const workspaceIdentity = "ssh:hidden-" + action;
      const view = await mountPanels(workspaceIdentity);
      t.after(() => view.dispose());
      await act(async () => view.panels.handleOpenWhiteboard());
      await act(async () => view.panels.handleOpenWorkChatPane());
      await act(async () =>
        view.panels.handleOpenAgentOffice({
          workspacePath,
          workspaceIdentity,
          rootSessionId: "task",
          remoteSessionId: "remote-a",
        }),
      );
      const hidden = [...view.tabs()];
      assert.deepEqual(hidden.map((tab) => tab.type).sort(), [
        "agent-office",
        "whiteboard",
        "work-chat",
      ]);
      const board = hidden.find((tab) => tab.type === "whiteboard")!;
      const target = { workspacePath, workspaceIdentity, boardId: board.boardId };
      const readBoard = () => useWhiteboardStore.getState().getBoard(target);
      useWhiteboardStore.getState().renameBoard({ ...target, name: "Saved sketch" });
      const savedBoard = structuredClone(readBoard());
      assert.equal(savedBoard?.name, "Saved sketch");
      const keep = await view.openFile("one.ts");
      const other = await view.openFile("two.ts");
      const invoke = (target: typeof view.panels) =>
        action === "all"
          ? target.handleCloseAllSidePaneTabs()
          : target.handleCloseOtherSidePaneTabs(keep.id);
      const beforeToggle = view.panels;
      await view.setTools(false);
      await act(async () => invoke(beforeToggle));
      const removed = action === "all" ? [keep.id, other.id] : [other.id];
      assert.deepEqual(
        view.panels.recentClosedSidePaneTabs.map(({ tab }) => tab.id).sort(),
        removed.sort(),
      );
      if (action === "others") {
        await act(async () => beforeToggle.handleCloseOtherSidePaneTabs(board.id));
        assert.ok(view.tabs().includes(keep), "a hidden tab cannot anchor Close other tabs");
      }
      await view.setTools(true);
      assert.deepEqual(view.tabs(), action === "all" ? hidden : [...hidden, keep]);
      assert.deepEqual(readBoard(), savedBoard);
      await act(async () => invoke(view.panels));
      assert.deepEqual(view.tabs(), action === "all" ? [] : [keep]);
    },
  );
}

test("a stale bulk close cannot target a new task or a different identity at the same path", async (t) => {
  const view = await mountPanels("ssh:first");
  t.after(() => view.dispose());
  const first = await view.openFile("same.ts");
  const stale = view.panels;
  await view.render("ssh:first", "other-task");
  const second = await view.openFile("second.ts");
  await act(async () => stale.handleCloseAllSidePaneTabs());
  const sameWorkspace = view.tabs();
  await view.render("ssh:second");
  const third = await view.openFile("same.ts");
  const fourth = await view.openFile("fourth.ts");
  assert.equal(first.id, third.id);
  await act(async () => stale.handleCloseOtherSidePaneTabs(first.id));
  assert.deepEqual(
    [sameWorkspace, view.tabs()],
    [
      [first, second],
      [third, fourth],
    ],
  );
  await act(async () => view.panels.handleCloseAllSidePaneTabs());
  assert.deepEqual(view.tabs(), []);
  await view.render("ssh:first");
  await act(async () => view.panels.handleCloseAllSidePaneTabs());
  assert.deepEqual(view.tabs(), [second]);
});

test("restored Work chat stays hidden before the first settings read and survives a stale remote session", async (t) => {
  const identity = "ssh:restored";
  const pending = Promise.withResolvers<{ experimentalWorkspaceTools: boolean }>();
  const services = createTestSettingsServices(
    {},
    { settingService: { get: () => pending.promise } },
  );
  saveTaskSidePaneMemoryState(identity, { sidePaneState: activateWorkChatSidePane(null) });
  const view = await mountPanels(identity, services);
  t.after(() => view.dispose());
  await view.openFile("visible.ts");
  const original = view.tabs()[0]!;
  assert.equal(original.type, "work-chat");
  await act(async () => view.panels.handleCloseAllSidePaneTabs());
  assert.deepEqual(view.tabs(), [original]);
  await act(async () => pending.resolve({ experimentalWorkspaceTools: true }));
  const beforeReconnect = view.panels;
  await view.render(identity, "task", "remote-b");
  await act(async () => beforeReconnect.handleCloseAllSidePaneTabs());
  assert.deepEqual(view.tabs(), [original]);
  await act(async () => view.panels.handleCloseAllSidePaneTabs());
  assert.deepEqual(view.tabs(), []);
});
