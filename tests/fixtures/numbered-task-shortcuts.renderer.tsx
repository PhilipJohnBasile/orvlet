import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { DndContext } from "@dnd-kit/core";
import type { IServiceAccessor } from "@orvlet/services";
import type { AppSettings, IPlatformService, OrvletTaskMeta } from "@orvlet/shared";
import { GO_TO_TASK_SHORTCUT_COMMAND_IDS } from "../../packages/shared/src/shortcutCommands.js";
import { MemoTaskItem as TaskListItem } from "../../packages/ui/src/TaskListItem.js";
import { GroupedTaskRow } from "../../packages/ui/src/workspace-grouped-tasks/task-row.js";
import { ShortcutSettingsSection } from "../../packages/ui/src/settings/ShortcutSettingsSection.js";
import { ServiceProvider } from "../../packages/ui/src/hooks/useServices.js";
import { PlatformProvider } from "../../packages/ui/src/hooks/usePlatform.js";
import { useAppKeyboard } from "../../packages/ui/src/hooks/useAppKeyboard.js";
import { useSettings } from "../../packages/ui/src/hooks/useSettingService.js";
import { OrvletIntlProvider, useOrvletIntl } from "../../packages/ui/src/i18n/IntlProvider.js";
import { TabStoreProvider } from "../../packages/ui/src/store/TabStoreProvider.js";
import { TooltipProvider } from "../../packages/ui/src/components/ui/tooltip.js";
import { activateSidebarTaskRow } from "../../packages/ui/src/lib/taskAttentionNavigation.js";
import { isPlainPermissionDigitEvent } from "../../packages/ui/src/lib/permissionRequest.js";

declare global {
  interface Window {
    shortcutFixture: {
      getSettings(): Promise<AppSettings>;
      updateSettings(patch: Partial<AppSettings>): Promise<void>;
    };
  }
}
const noop = () => {};
const services = {
  settingService: {
    get: () => window.shortcutFixture.getSettings(),
    update: (patch: Partial<AppSettings>) => window.shortcutFixture.updateSettings(patch),
  },
} as unknown as IServiceAccessor;
const platform = {
  openExternal: async () => {
    throw new Error("Unexpected external action");
  },
} as unknown as IPlatformService;
function task(taskId: string, title: string, workspaceIdentity?: string): OrvletTaskMeta {
  return {
    taskId,
    title,
    workspacePath: "/fixture/shared-path",
    workspaceIdentity,
    traceId: "shortcut-fixture",
    mode: "edit",
    createdAt: 1,
    updatedAt: 1,
    status: "completed",
  };
}
const pinned = task("pinned", "Pinned local task");
const hidden = task("hidden", "Collapsed task");
const remoteA = task("shared-id", "Remote Alpha", "ssh:alpha");
const remoteB = task("shared-id", "Remote Beta", "ssh:beta");
const remaining = Array.from({ length: 6 }, (_, i) => task(`task-${i + 4}`, `Task ${i + 4}`));

function Fixture() {
  const { intl } = useOrvletIntl();
  const { settings, loading } = useSettings();
  const [selected, setSelected] = useState<string[]>([]);
  const [plainDigits, setPlainDigits] = useState(0);
  const [collapsed, setCollapsed] = useState(true);
  const [shortList, setShortList] = useState(false);
  const select = (path: string, id: string, identity?: string) =>
    setSelected((items) => [...items, `${identity?.trim() || path}:${id}`]);
  useAppKeyboard(
    Object.fromEntries(
      GO_TO_TASK_SHORTCUT_COMMAND_IDS.map((id, index) => [
        id,
        () => activateSidebarTaskRow(document, index + 1),
      ]),
    ),
  );
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (isPlainPermissionDigitEvent(event)) setPlainDigits((count) => count + 1);
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);
  const listRow = (entry: OrvletTaskMeta, isPinned = false) => (
    <TaskListItem
      key={entry.taskId}
      task={entry}
      workspacePath={entry.workspacePath}
      isPinned={isPinned}
      isActive={selected.at(-1) === `${entry.workspacePath}:${entry.taskId}`}
      onSelectTask={(id) => select(entry.workspacePath, id, entry.workspaceIdentity)}
      onArchiveTaskInline={noop}
      onCancelArchiveConfirm={noop}
      isArchiveConfirming={false}
      onTogglePinTask={noop}
      onStartRenameTask={noop}
      onArchiveTask={noop}
      onMarkTaskAsUnread={noop}
      intl={intl}
    />
  );
  const groupedRow = (entry: OrvletTaskMeta, dragOverlay = false) => (
    <GroupedTaskRow
      task={entry}
      groups={[]}
      currentGroupId="collection"
      workspaceLabel={entry.workspaceIdentity!}
      activeWorkspacePath="/fixture/shared-path"
      activeTaskId={null}
      onSelectTask={select}
      onCloseTask={noop}
      onMoveTaskToGroup={noop}
      onMoveTaskToTop={noop}
      onStartRenameTask={noop}
      onArchiveTask={noop}
      onMarkTaskAsUnread={noop}
      dragOverlay={dragOverlay}
      dragId={`${entry.workspaceIdentity}:${entry.taskId}`}
    />
  );
  return (
    <main data-ready={String(!loading && Boolean(settings))}>
      <h1>Orvlet numbered task shortcut acceptance</h1>
      <p>
        Real row components, window keyboard dispatcher and saved shortcut controls. Synthetic
        tasks.
      </p>
      <div className="columns">
        <aside aria-label="Fixture task sidebar">
          <h2>Pinned</h2>
          <ul>{listRow(pinned, true)}</ul>
          <button id="collapse" onClick={() => setCollapsed((value) => !value)}>
            Toggle collapsed section
          </button>
          <ul style={{ display: collapsed ? "none" : undefined }}>{listRow(hidden)}</ul>
          <h2>Collection · same path, separate hosts</h2>
          {groupedRow(remoteA)}
          {groupedRow(remoteB)}
          <h2>Remaining tasks</h2>
          <ul style={{ display: shortList ? "none" : undefined }}>
            {remaining.map((entry) => listRow(entry))}
          </ul>
          <button id="short-list" onClick={() => setShortList((value) => !value)}>
            Toggle short list
          </button>
          <div hidden>{groupedRow(remoteA, true)}</div>
        </aside>
        <section aria-label="Shortcut settings">
          <ShortcutSettingsSection isDesktop />
        </section>
      </div>
      <label>
        Editable focus target <textarea id="composer" />
      </label>
      <output id="selection" data-selected={JSON.stringify(selected)}>
        {selected.at(-1) ?? "No selection"}
      </output>
      <output id="plain-digits">{plainDigits}</output>
      <output id="settings" hidden>
        {JSON.stringify(settings?.shortcutBindings ?? {})}
      </output>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <OrvletIntlProvider>
    <ServiceProvider services={services}>
      <PlatformProvider platform={platform}>
        <TabStoreProvider>
          <TooltipProvider>
            <DndContext>
              <Fixture />
            </DndContext>
          </TooltipProvider>
        </TabStoreProvider>
      </PlatformProvider>
    </ServiceProvider>
  </OrvletIntlProvider>,
);
