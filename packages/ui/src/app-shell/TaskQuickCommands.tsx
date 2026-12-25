/* eslint-disable max-lines -- the task quick commands share one set of workspace and task lookups */
// Window commands of specs/task-quick-actions.md §4, §5 and §8: mark all as read, the recent-task
// switcher (Ctrl+Tab), prompt jumps, fork session and open session pull request. Every action goes
// through an existing owner (task services, the task selection path, the session pane, the
// platform's openExternal); this component keeps only the switcher's transient selection.
import { buildTaskLink } from "@orvlet/shared/shortcuts-spotlight";
import { installTaskChipClick } from "@/lib/taskLinkChip.js";
import { cycleFocusArea, trackFocusAreas } from "@/lib/focusAreas.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/components/lib/utils.js";
import { toast } from "@/components/ui/toast.js";
import { useAppKeyboard } from "@/hooks/useAppKeyboard.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { SaveAsTemplateDialogHost } from "@/prompt-templates/SaveAsTemplateDialog.js";
import { AttentionSwitcher } from "@/app-shell/AttentionSwitcher.js";
import { AutoModeSetupDialog } from "@/settings/AutoModeSetupDialog.js";
import { useAttentionSwitcherStore } from "@/lib/attentionSwitcherStore.js";
import { announce } from "@/lib/liveAnnouncer.js";
import {
  initialRecentTaskSelection,
  isSwitcherModifierReleased,
  stepRecentTaskSelection,
  useRecentTaskStore,
  type RecentTaskEntry,
} from "@/lib/recentTaskSwitcher.js";
import { useOpenTaskTabsStore } from "@/lib/openTaskTabs.js";
import { isWorkspaceTaskListSettled, selectPassiveReopen, type PassiveReopenCandidate } from "@/lib/passiveTaskReopen.js";
import { readTaskOpenTodos } from "@/lib/taskOpenTodos.js";
import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { isTaskListRowActive } from "@/v4/taskListRowActivity.js";
import { collectUnreadTasks } from "@/lib/taskAttentionNavigation.js";
import { subscribeTaskLifecycle } from "@/lib/taskLifecycleEvents.js";
import { requestForkSession, requestPromptJump, requestRegenerateTaskTitle } from "@/lib/taskQuickActionEvents.js";
import { resolveWorkspaceServices } from "@/lib/workspaceServiceResolver.js";
import { logger } from "@/logger.js";
import { findTaskWatch, usePullRequestWatchStore } from "@/pull-request-watch/pullRequestWatchStore.js";
import { runBulkTaskAction } from "@/sidebar-tasks/bulkTaskActions.js";
import { showSidebarUndoToast } from "@/sidebar-tasks/sidebarUndo.js";
import { setTaskTargetUnread } from "@/sidebar-tasks/taskMutations.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { stopReadAloud } from "@/v4/readAloud.js";

/** Delay before the switcher is drawn, so a quick Ctrl+Tab does not flash it. */
const SWITCHER_REVEAL_DELAY_MS = 150;

function projectLabel(
  entry: { workspacePath: string; workspaceIdentity?: string },
  conversationPaths: ReadonlySet<string>,
  noProjectLabel: string,
): string {
  // Tasks of the default conversation workspace are the "No project" pseudo-project.
  if (!entry.workspaceIdentity?.trim() && conversationPaths.has(entry.workspacePath)) return noProjectLabel;
  const path = entry.workspacePath.replace(/[\\/]+$/u, "");
  return path.split(/[\\/]/u).at(-1) || entry.workspaceIdentity || path;
}

interface SwitcherState {
  entries: RecentTaskEntry[];
  index: number;
  visible: boolean;
}

export function TaskQuickCommands({
  activeTaskId,
  activeTaskTitle,
  workspacePath,
  workspaceIdentity,
  onSelectTask,
}: {
  activeTaskId: string | null;
  activeTaskTitle?: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  onSelectTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const baseServices = useBaseWorkspaceServices();
  const platform = useOptionalPlatform();
  const recordRecent = useRecentTaskStore((state) => state.record);
  const taskMetaByEntityKey = useTaskQueryCacheStore((state) => state.taskMetaByEntityKey);
  const taskListResults = useTaskQueryCacheStore((state) => state.resultsByQueryKey);
  const conversationPathsKey = useOptionalTabStore((state) =>
    state.tabs
      .filter((tab) => isWorkspaceTab(tab) && tab.workspacePurpose === "conversation")
      .map((tab) => (isWorkspaceTab(tab) ? tab.workspacePath : ""))
      .join("\u0000"),
  );
  const conversationPaths = useMemo(
    () => new Set((conversationPathsKey ?? "").split("\u0000").filter(Boolean)),
    [conversationPathsKey],
  );

  // Session tabs (specs/session-tab-strip.md): every task that becomes the open task has a tab.
  useEffect(() => {
    if (!activeTaskId || !workspacePath) {
      // A draft has no tab; no tab is selected while it is open.
      useOpenTaskTabsStore.setState({ selectedKey: null });
      return;
    }
    useOpenTaskTabsStore.getState().open({
      taskId: activeTaskId,
      workspacePath,
      ...(workspaceIdentity?.trim() ? { workspaceIdentity } : {}),
    });
  }, [activeTaskId, workspaceIdentity, workspacePath]);

  // Passive reopen (specs/session-tab-strip.md): once per workspace per window, when its task list is
  // known, up to four live tasks (else the newest one) get tabs without moving focus or selection.
  const passiveReopenedRef = useRef(new Set<string>());
  useEffect(() => {
    if (!workspacePath) return;
    const workspaceKey = buildTaskWorkspaceKey(workspacePath, workspaceIdentity);
    if (passiveReopenedRef.current.has(workspaceKey)) return;
    if (!isWorkspaceTaskListSettled(taskListResults, workspaceKey)) return;
    const openTodosOf = readTaskOpenTodos();
    const candidates: PassiveReopenCandidate[] = Object.values(taskMetaByEntityKey)
      .filter((task) => buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity) === workspaceKey)
      .map((task) => ({
        taskId: task.taskId,
        workspacePath: task.workspacePath,
        ...(task.workspaceIdentity?.trim() ? { workspaceIdentity: task.workspaceIdentity } : {}),
        updatedAt: task.updatedAt,
        live: isTaskListRowActive(task),
        openTodos: openTodosOf(workspaceKey, task.taskId),
        archived: (task as { archived?: boolean }).archived === true,
      }));
    if (candidates.length === 0) return;
    passiveReopenedRef.current.add(workspaceKey);
    useOpenTaskTabsStore.getState().addPassive(selectPassiveReopen(candidates));
  }, [taskListResults, taskMetaByEntityKey, workspaceIdentity, workspacePath]);

  // Most recently used tasks: every task that becomes the open task.
  useEffect(() => {
    if (!activeTaskId || !workspacePath) return;
    recordRecent({
      taskId: activeTaskId,
      workspacePath,
      ...(workspaceIdentity?.trim() ? { workspaceIdentity } : {}),
      ...(activeTaskTitle?.trim() ? { title: activeTaskTitle.trim() } : {}),
    });
  }, [activeTaskId, activeTaskTitle, recordRecent, workspaceIdentity, workspacePath]);

  // Read aloud never continues into another task (specs/task-quick-actions.md §7).
  useEffect(() => stopReadAloud, [activeTaskId]);

  // Archived and deleted tasks leave the recent list (specs/task-quick-actions.md §4).
  useEffect(
    () =>
      subscribeTaskLifecycle((event) => {
        useRecentTaskStore.getState().forget(`${event.workspaceKey}::${event.taskId}`);
        useOpenTaskTabsStore.getState().forget(`${event.workspaceKey}::${event.taskId}`);
      }),
    [],
  );

  // ── Mark all as read ──
  const handleClearAllUnread = useCallback(() => {
    const unread = collectUnreadTasks(Object.values(useTaskQueryCacheStore.getState().taskMetaByEntityKey));
    if (unread.length === 0) {
      toast(intl.formatMessage({ id: "taskQuickActions.noUnread" }));
      return;
    }
    const targets = unread.map((task) => ({ task }));
    void runBulkTaskAction(
      targets,
      (target) => setTaskTargetUnread(target, false, baseServices),
      (target, error) => logger.warn("[TaskQuickCommands] Mark as read failed", { taskId: target.task.taskId, error }),
    ).then((result) => {
      if (result.failed.length > 0) toast(intl.formatMessage({ id: "taskQuickActions.markAllReadFailed" }));
      if (result.succeeded.length === 0) return;
      showSidebarUndoToast({
        kind: "mark-all-read",
        message:
          result.succeeded.length === 1
            ? intl.formatMessage({ id: "taskQuickActions.markedOneRead" })
            : intl.formatMessage(
                { id: "taskQuickActions.markedAllRead" },
                { count: String(result.succeeded.length) },
              ),
        undoLabel: intl.formatMessage({ id: "taskList.undo" }),
        undoFailedMessage: intl.formatMessage({ id: "taskList.undoFailed" }),
        inverse: async () => {
          const undo = await runBulkTaskAction(result.succeeded, (target) =>
            setTaskTargetUnread(target, true, baseServices),
          );
          if (undo.failed.length > 0) throw new Error("Some tasks could not be marked unread again");
        },
      });
    });
  }, [baseServices, intl]);

  // ── Recent-task switcher ──
  const [switcher, setSwitcher] = useState<SwitcherState | null>(null);
  const switcherRef = useRef<SwitcherState | null>(null);
  const revealTimerRef = useRef<number | null>(null);
  const updateSwitcher = useCallback((next: SwitcherState | null) => {
    switcherRef.current = next;
    setSwitcher(next);
    if (!next && revealTimerRef.current !== null) {
      window.clearTimeout(revealTimerRef.current);
      revealTimerRef.current = null;
    }
  }, []);
  const titleOf = useCallback(
    (entry: RecentTaskEntry) =>
      taskMetaByEntityKey[entry.key]?.title || entry.title || intl.formatMessage({ id: "taskList.untitled" }),
    [intl, taskMetaByEntityKey],
  );
  const stepSwitcher = useCallback(
    (direction: "next" | "previous") => {
      const current = switcherRef.current;
      if (current) {
        const index = stepRecentTaskSelection(current.index, current.entries.length, direction);
        updateSwitcher({ ...current, index });
        const entry = current.entries[index];
        if (entry) announce(titleOf(entry));
        return;
      }
      // Archived and deleted tasks already left the list (subscribeTaskLifecycle below).
      const entries = useRecentTaskStore.getState().entries;
      const index = initialRecentTaskSelection(entries.length, direction);
      if (index === null) {
        toast(intl.formatMessage({ id: "taskQuickActions.noRecentTasks" }));
        return;
      }
      updateSwitcher({ entries, index, visible: false });
      revealTimerRef.current = window.setTimeout(() => {
        revealTimerRef.current = null;
        const open = switcherRef.current;
        if (open) updateSwitcher({ ...open, visible: true });
      }, SWITCHER_REVEAL_DELAY_MS);
      const entry = entries[index];
      if (entry) announce(titleOf(entry));
    },
    [intl, titleOf, updateSwitcher],
  );
  useEffect(() => {
    const commit = () => {
      const current = switcherRef.current;
      updateSwitcher(null);
      const entry = current?.entries[current.index];
      if (entry) onSelectTask(entry.workspacePath, entry.taskId, entry.workspaceIdentity);
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      if (switcherRef.current && isSwitcherModifierReleased(event)) commit();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!switcherRef.current || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      updateSwitcher(null);
    };
    const handleBlur = () => {
      if (switcherRef.current) updateSwitcher(null);
    };
    window.addEventListener("keyup", handleKeyUp, true);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("keyup", handleKeyUp, true);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("blur", handleBlur);
    };
  }, [onSelectTask, updateSwitcher]);

  // ── Fork session / open session pull request ──
  const handleForkSession = useCallback(() => {
    if (!activeTaskId) {
      toast(intl.formatMessage({ id: "taskQuickActions.openTaskFirst" }));
      return;
    }
    if (!requestForkSession({ taskId: activeTaskId })) {
      toast(intl.formatMessage({ id: "taskQuickActions.nothingToFork" }));
    }
  }, [activeTaskId, intl]);
  const handleOpenPullRequest = useCallback(() => {
    if (!activeTaskId) {
      toast(intl.formatMessage({ id: "taskQuickActions.openTaskFirst" }));
      return;
    }
    const openUrl = (url: string) => {
      if (platform?.openExternal) void platform.openExternal(url);
      else window.open(url, "_blank", "noopener,noreferrer");
    };
    const watch = findTaskWatch(usePullRequestWatchStore.getState().watches, {
      workspacePath,
      workspaceIdentity: workspaceIdentity ?? null,
      taskId: activeTaskId,
    });
    if (watch?.url) {
      openUrl(watch.url);
      return;
    }
    const resolved = resolveWorkspaceServices(
      { workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity } : {}) },
      baseServices,
      useRemoteWorkspaceSessionStore.getState(),
    );
    if (!resolved) {
      toast(intl.formatMessage({ id: "taskQuickActions.noPullRequest" }));
      return;
    }
    const request = { workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity } : {}) };
    void resolved.services.gitService
      .getPullRequest(request)
      .then((result) => {
        if (!result.ok) {
          toast(
            intl.formatMessage(
              { id: "taskQuickActions.pullRequestLookupFailed" },
              { message: result.error.message },
            ),
          );
          return;
        }
        if (!result.value?.url) {
          toast(intl.formatMessage({ id: "taskQuickActions.noPullRequest" }));
          return;
        }
        openUrl(result.value.url);
      })
      .catch((error: unknown) => {
        logger.warn("[TaskQuickCommands] Pull request lookup failed", error);
        toast(
          intl.formatMessage(
            { id: "taskQuickActions.pullRequestLookupFailed" },
            { message: error instanceof Error ? error.message : String(error) },
          ),
        );
      });
  }, [activeTaskId, baseServices, intl, platform, workspaceIdentity, workspacePath]);

  // Row 3147: copy the open task's link, its pull request's link, or its #number.
  const copyToClipboard = useCallback(
    (text: string, label: string) => {
      void navigator.clipboard
        .writeText(text)
        .then(() => toast(`${label} copied`))
        .catch((error: unknown) => {
          logger.warn("[TaskQuickCommands] Copy failed", error);
          toast(`Could not copy the ${label.toLowerCase()}`);
        });
    },
    [],
  );
  const handleCopyTaskLink = useCallback(() => {
    if (!activeTaskId) {
      toast(intl.formatMessage({ id: "taskQuickActions.openTaskFirst" }));
      return;
    }
    copyToClipboard(buildTaskLink({ taskId: activeTaskId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }), "Task link");
  }, [activeTaskId, copyToClipboard, intl, workspaceIdentity, workspacePath]);
  const handleCopyPullRequest = useCallback(
    (kind: "link" | "number") => {
      if (!activeTaskId) {
        toast(intl.formatMessage({ id: "taskQuickActions.openTaskFirst" }));
        return;
      }
      const finish = (pr: { url: string; number?: number | undefined } | null) => {
        if (!pr?.url) {
          toast(intl.formatMessage({ id: "taskQuickActions.noPullRequest" }));
          return;
        }
        const number = pr.number ?? Number(/\/pull\/(\d+)/u.exec(pr.url)?.[1] ?? "0");
        if (kind === "number") {
          if (number > 0) copyToClipboard(`#${number}`, "Pull request number");
          else toast(intl.formatMessage({ id: "taskQuickActions.noPullRequest" }));
        } else {
          copyToClipboard(pr.url, "Pull request link");
        }
      };
      const watch = findTaskWatch(usePullRequestWatchStore.getState().watches, {
        workspacePath,
        workspaceIdentity: workspaceIdentity ?? null,
        taskId: activeTaskId,
      });
      if (watch?.url) {
        finish({ url: watch.url, number: (watch as { number?: number }).number });
        return;
      }
      const resolved = resolveWorkspaceServices(
        { workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity } : {}) },
        baseServices,
        useRemoteWorkspaceSessionStore.getState(),
      );
      if (!resolved) {
        finish(null);
        return;
      }
      void resolved.services.gitService
        .getPullRequest({ workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity } : {}) })
        .then((result) => finish(result.ok && result.value ? { url: result.value.url, number: result.value.number } : null))
        .catch(() => finish(null));
    },
    [activeTaskId, baseServices, copyToClipboard, intl, workspaceIdentity, workspacePath],
  );
  useEffect(() => {
    installTaskChipClick();
    trackFocusAreas();
  }, []);

  useAppKeyboard({
    copyTaskLink: handleCopyTaskLink,
    copyPullRequestLink: () => handleCopyPullRequest("link"),
    copyPullRequestNumber: () => handleCopyPullRequest("number"),
    clearAllUnread: handleClearAllUnread,
    nextRecentTask: () => stepSwitcher("next"),
    previousRecentTask: () => stepSwitcher("previous"),
    jumpToPreviousPrompt: activeTaskId
      ? () => void requestPromptJump({ taskId: activeTaskId, direction: "previous" })
      : null,
    jumpToNextPrompt: activeTaskId
      ? () => void requestPromptJump({ taskId: activeTaskId, direction: "next" })
      : null,
    forkSession: handleForkSession,
    openSessionPullRequest: handleOpenPullRequest,
    "task.regenerateTitle": () => {
      if (!activeTaskId) {
        toast(intl.formatMessage({ id: "taskQuickActions.openTaskFirst" }));
        return;
      }
      requestRegenerateTaskTitle({ taskId: activeTaskId });
      announce(intl.formatMessage({ id: "taskQuickActions.titleRegenerateRequested" }));
    },
    openAttentionSwitcher: () => useAttentionSwitcherStore.getState().toggle(),
    focusNextArea: () => void cycleFocusArea(1),
    focusPreviousArea: () => void cycleFocusArea(-1),
  });

  const optionIdPrefix = useMemo(() => `recent-task-${Math.random().toString(36).slice(2)}`, []);
  if (!switcher?.visible) {
    return (
      <>
        <AttentionSwitcher onSelectTask={onSelectTask} />
        <AutoModeSetupDialog />
        <SaveAsTemplateDialogHost />
      </>
    );
  }
  return (
    <>
    <AttentionSwitcher onSelectTask={onSelectTask} />
    <AutoModeSetupDialog />
    <SaveAsTemplateDialogHost />
    <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center" data-testid="recent-task-switcher">
      <div className="w-96 max-w-[calc(100vw-32px)] rounded-lg border border-popover-border bg-popover p-1 shadow-xl">
        <div className="px-2 py-1 text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "taskQuickActions.recentTasks" })}
        </div>
        <ul
          role="listbox"
          aria-label={intl.formatMessage({ id: "taskQuickActions.recentTasks" })}
          aria-activedescendant={`${optionIdPrefix}-${switcher.index}`}
          className="flex flex-col"
        >
          {switcher.entries.map((entry, index) => (
            <li
              key={entry.key}
              id={`${optionIdPrefix}-${index}`}
              role="option"
              aria-selected={index === switcher.index}
              className={cn(
                "flex min-w-0 items-baseline gap-2 rounded-md px-2 py-1.5",
                index === switcher.index ? "bg-selected" : "",
              )}
            >
              <span className="min-w-0 flex-1 truncate text-ui-base text-foreground">{titleOf(entry)}</span>
              <span className="shrink-0 truncate text-ui-sm text-foreground-subtle">{projectLabel(entry, conversationPaths, intl.formatMessage({ id: "workspaceSidebar.conversationsSection" }))}</span>
            </li>
          ))}
        </ul>
        <div className="px-2 py-1 text-ui-xs text-foreground-subtlest">
          {intl.formatMessage({ id: "taskQuickActions.recentTasksHint" })}
        </div>
      </div>
    </div>
    </>
  );
}
