// The session tab strip above the conversation (specs/session-tab-strip.md). It reads the window's
// tab list and the task metadata cache and asks the window to open a task; closing a tab never
// changes the task.
import { useRef, type KeyboardEvent } from "react";
import { XIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useOpenTaskTabsStore, type OpenTaskTab } from "@/lib/openTaskTabs.js";
import { useProjectDisplayNames } from "@/hooks/useProjectDisplayNames.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";

function projectFolderName(tab: OpenTaskTab): string {
  const source = tab.workspaceIdentity?.trim() || tab.workspacePath;
  const parts = source.split(/[/\\]/u).filter(Boolean);
  return parts.at(-1) ?? source;
}

export function OpenTaskTabStrip({
  onOpenTask,
}: {
  onOpenTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const { resolve: resolveProjectName } = useProjectDisplayNames();
  const projectName = (tab: OpenTaskTab) => resolveProjectName(tab, projectFolderName(tab));
  const tabs = useOpenTaskTabsStore((state) => state.tabs);
  const selectedKey = useOpenTaskTabsStore((state) => state.selectedKey);
  const close = useOpenTaskTabsStore((state) => state.close);
  const cancelPendingClose = useOpenTaskTabsStore((state) => state.cancelPendingClose);
  const pendingCloseKey = useOpenTaskTabsStore((state) => state.pendingCloseKey);
  const metaByKey = useTaskQueryCacheStore((state) => state.taskMetaByEntityKey);
  const listRef = useRef<HTMLDivElement>(null);
  if (tabs.length < 2) return null;
  const projectKey = (tab: OpenTaskTab) => tab.workspaceIdentity?.trim() || tab.workspacePath;
  const multipleProjects = new Set(tabs.map(projectKey)).size > 1;
  const tabTitle = (tab: OpenTaskTab) =>
    metaByKey[tab.key]?.title?.trim() || intl.formatMessage({ id: "taskList.untitled" });
  // The sidebar already groups tasks by project, so a tab names its project only when another
  // project has a tab with the same title; the tooltip always names it.
  const projectsByTitle = new Map<string, Set<string>>();
  for (const tab of tabs) {
    const title = tabTitle(tab);
    const projects = projectsByTitle.get(title) ?? new Set<string>();
    projects.add(projectKey(tab));
    projectsByTitle.set(title, projects);
  }

  const openTab = (tab: OpenTaskTab) => {
    // Selecting a tab that is waiting to close keeps it.
    if (tab.key === pendingCloseKey) cancelPendingClose(tab.key);
    onOpenTask(tab.workspacePath, tab.taskId, tab.workspaceIdentity);
  };
  const closeTab = (tab: OpenTaskTab) => {
    const next = close(tab.key);
    if (!next) return;
    // The closed tab goes when the window shows the neighbour, however long that takes; if it never
    // does (a remote project that is not connected), the tab stays selected.
    openTab(next);
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    const buttons = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("[role=tab]") ?? []);
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (current < 0) return;
    event.preventDefault();
    const next = event.key === "ArrowRight" ? (current + 1) % buttons.length : (current - 1 + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={intl.formatMessage({ id: "sessionTabs.label" })}
      data-testid="open-task-tab-strip"
      className="flex shrink-0 items-end gap-0.5 overflow-x-auto border-b border-border px-2 pt-0.5"
      onKeyDown={handleKeyDown}
    >
      {tabs.map((tab) => {
        const meta = metaByKey[tab.key];
        const title = tabTitle(tab);
        const showProject = (projectsByTitle.get(title)?.size ?? 0) > 1;
        const selected = tab.key === selectedKey;
        const running = meta?.status === "running";
        return (
          <div
            key={tab.key}
            data-open-task-tab={tab.key}
            className={cn(
              "group flex max-w-56 shrink-0 items-center gap-1 rounded-t-md border border-b-0 px-2 py-0.5",
              selected ? "border-border bg-card-selected text-foreground" : "border-transparent text-foreground-subtle hover:bg-surface-hover",
            )}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.preventDefault();
                closeTab(tab);
              }
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              title={multipleProjects ? `${title} · ${projectName(tab)}` : title}
              className="flex min-w-0 items-center gap-1.5 rounded-sm text-left text-ui-sm"
              onClick={() => openTab(tab)}
            >
              {running ? (
                <span
                  aria-label={intl.formatMessage({ id: "sessionTabs.running" })}
                  data-open-task-tab-running=""
                  className="size-1.5 shrink-0 rounded-full bg-brand"
                />
              ) : null}
              <span className="truncate">{title}</span>
              {showProject ? <span className="shrink-0 text-ui-xs text-foreground-subtlest">{projectName(tab)}</span> : null}
            </button>
            <button
              type="button"
              aria-label={intl.formatMessage({ id: "sessionTabs.close" }, { title })}
              data-open-task-tab-close={tab.key}
              className="shrink-0 rounded-md p-0.5 text-foreground-subtlest opacity-60 hover:bg-surface-hover hover:opacity-100 focus-visible:opacity-100"
              onClick={() => closeTab(tab)}
            >
              <XIcon className="size-3" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
