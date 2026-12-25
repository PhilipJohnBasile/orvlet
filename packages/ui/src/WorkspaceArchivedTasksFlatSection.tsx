import { useMemo, useState } from "react";
import { ArchiveX, Cloud, CloudDownload, Folder, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useGlobalTaskList } from "@/hooks/useGlobalTaskList.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useDeleteMode } from "@/hooks/useDeleteMode.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { formatTaskRelativeTime } from "@/lib/taskListItemPresentation.js";
import { getTaskChangeSummary } from "@/lib/taskChangeSummary.js";
import { getPathLeaf } from "@/lib/path.js";
import { logger } from "@/logger.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { applyTaskQueryCacheMutation } from "@/store/taskQueryCacheStore.js";
import { removeTaskFromTaskCaches } from "@/lib/taskListMetaSync.js";
import { TaskListRemoteSyncHint } from "@/TaskListRemoteSyncHint.js";
import { TaskListLoadingHint } from "@/TaskListLoadingHint.js";
import { buildWorkspaceServiceLookup } from "@/lib/workspaceServiceResolver.js";
import { DeleteAllArchivedTasksButton } from "@/DeleteAllArchivedTasksButton.js";
import {
  ArchivedTasksBatchDeleteBar,
  deleteSingleArchivedTaskWithConfirmation,
  type SelectedArchivedTaskTarget,
} from "@/ArchivedTasksBatchDeleteBar.js";

export function WorkspaceArchivedTasksFlatSection({
  workspaceTabs,
  activeWorkspacePath,
  activeWorkspaceIdentity,
  activeTaskId,
  sortBy,
  actionsContainer,
  onSelectTask,
}: {
  workspaceTabs: WorkspaceTabState[];
  activeWorkspacePath: string;
  activeWorkspaceIdentity?: string;
  activeTaskId: string | null;
  sortBy: "created" | "updated";
  actionsContainer?: HTMLElement | null;
  onSelectTask: (
    targetWorkspacePath: string,
    taskId: string,
    targetWorkspaceIdentity?: string,
  ) => void;
}) {
  const { intl } = useOrvletIntl();
  const confirmDialog = useConfirmDialog();
  const baseServices = useBaseWorkspaceServices();
  const platform = useOptionalPlatform();
  const deleteMode = useDeleteMode();
  const sessionsById = useRemoteWorkspaceSessionStore((state) => state.sessionsById);
  const sessionIdByWorkspaceIdentity = useRemoteWorkspaceSessionStore(
    (state) => state.sessionIdByWorkspaceIdentity,
  );
  const sessionIdByWorkspacePath = useRemoteWorkspaceSessionStore(
    (state) => state.sessionIdByWorkspacePath,
  );
  const serviceResolverState = useMemo(
    () => ({
      sessionsById,
      sessionIdByWorkspaceIdentity,
      sessionIdByWorkspacePath,
    }),
    [sessionIdByWorkspaceIdentity, sessionIdByWorkspacePath, sessionsById],
  );
  const [showAllTasks, setShowAllTasks] = useState(false);
  const [deletingTaskKeys, setDeletingTaskKeys] = useState<Set<string>>(() => new Set());
  const [selectedTaskKeys, setSelectedTaskKeys] = useState<Set<string>>(() => new Set());
  const collapsedLimit = 20;
  const workspaceLabelByKey = useMemo(
    () =>
      new Map(
        workspaceTabs.map(
          (tab) =>
            [
              buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity),
              tab.label || getPathLeaf(tab.workspacePath),
            ] as const,
        ),
      ),
    [workspaceTabs],
  );

  const workspaceServiceLookup = useMemo(
    () => buildWorkspaceServiceLookup(workspaceTabs, baseServices, serviceResolverState),
    [baseServices, serviceResolverState, workspaceTabs],
  );
  const activeWorkspaceKey = buildTaskWorkspaceKey(activeWorkspacePath, activeWorkspaceIdentity);
  const { items, total, loading, syncingRemoteWorkspaces, refresh } = useGlobalTaskList({
    kind: "archived",
    workspaceTabs,
    sortBy,
    searchQuery: "",
    expanded: showAllTasks,
    collapsedLimit,
  });
  const canToggleExpanded = total > collapsedLimit;
  const selectedTargets = useMemo<SelectedArchivedTaskTarget[]>(() => {
    const out: SelectedArchivedTaskTarget[] = [];
    for (const task of items) {
      const wsKey = buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity);
      const taskKey = `${wsKey}:${task.taskId}`;
      if (!selectedTaskKeys.has(taskKey)) continue;
      const ws = workspaceServiceLookup.get(wsKey);
      if (!ws) continue;
      out.push({
        taskKey,
        taskId: task.taskId,
        title: task.title || intl.formatMessage({ id: "taskList.untitled" }),
        workspacePath: task.workspacePath,
        workspaceIdentity: task.workspaceIdentity,
        taskService: ws.services.orvletTaskService,
        agentService: ws.services.orvletAgentService,
      });
    }
    return out;
  }, [intl, items, selectedTaskKeys, workspaceServiceLookup]);

  return (
    <div>
      <DeleteAllArchivedTasksButton
        actionsContainer={actionsContainer}
        count={total}
        disabled={loading || total === 0}
        workspaces={workspaceTabs.map((tab) => ({
          workspacePath: tab.workspacePath,
          workspaceIdentity: tab.workspaceIdentity,
          label: tab.label || getPathLeaf(tab.workspacePath),
          service: workspaceServiceLookup.get(
            buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity),
          )?.services.orvletTaskService,
        }))}
        onDeleted={(target) => removeTaskFromTaskCaches(target, platform)}
        onRefresh={refresh}
      />
      <ArchivedTasksBatchDeleteBar
        selectedTasks={selectedTargets}
        onClearSelection={() => setSelectedTaskKeys(new Set())}
        onDeleted={(target) => removeTaskFromTaskCaches(target, platform)}
        onRefresh={refresh}
      />
      {items.length === 0 ? (
        loading ? (
          <TaskListLoadingHint />
        ) : (
          <div className="px-3 py-2 text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "taskList.noArchivedTasks" })}
          </div>
        )
      ) : null}
      <ul className="space-y-1 pb-4">
        {items.map((task) => {
          const workspaceServices = workspaceServiceLookup.get(
            buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity),
          );
          if (!workspaceServices) {
            return null;
          }
          const { services } = workspaceServices;
          const taskTitle = task.title || intl.formatMessage({ id: "taskList.untitled" });
          const taskTimeLabel = formatTaskRelativeTime(
            sortBy === "created" ? task.createdAt : task.updatedAt,
            intl,
          );
          const taskChangeSummary = getTaskChangeSummary(task);
          const workspaceKey = buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity);
          const workspaceLabel =
            workspaceLabelByKey.get(workspaceKey) ?? getPathLeaf(task.workspacePath);
          const isRemoteTask = Boolean(task.workspaceIdentity?.trim());
          const unarchiveLabel = intl.formatMessage({ id: "taskList.unarchive" });
          const deleteLabel = intl.formatMessage({ id: "taskList.delete" });
          // archived The list is also crossed workspace View, choose the middle mode workspaceKey The isolation.
          const isActive = workspaceKey === activeWorkspaceKey && task.taskId === activeTaskId;
          const taskKey = `${workspaceKey}:${task.taskId}`;
          const isDeleting = deletingTaskKeys.has(taskKey);

          return (
            <li
              key={taskKey}
              onClick={() => {
                onSelectTask(task.workspacePath, task.taskId, task.workspaceIdentity);
              }}
              className={cn(
                "cursor-pointer rounded-lg px-2.5 py-2 transition-[background-color,border-color,box-shadow]",
                isActive ? "bg-selected" : "hover:bg-surface-hover",
              )}
            >
              <div className="relative flex items-center gap-2">
                <input
                  type="checkbox"
                  aria-label={`Select archived task ${taskTitle}`}
                  data-testid={`archive-select-${task.taskId}`}
                  checked={selectedTaskKeys.has(taskKey)}
                  onClick={(event) => event.stopPropagation()}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setSelectedTaskKeys((current) => {
                      const next = new Set(current);
                      if (checked) next.add(taskKey);
                      else next.delete(taskKey);
                      return next;
                    });
                  }}
                  className="size-3.5 shrink-0 cursor-pointer accent-primary"
                />
                <p
                  className="min-w-0 flex-1 truncate text-ui-base text-foreground"
                  title={taskTitle}
                >
                  {taskTitle}
                </p>
                <span className="shrink-0 text-ui-base text-foreground-subtle">
                  {taskTimeLabel}
                </span>
              </div>
              <div className="mt-1 flex items-center gap-2 text-ui-base text-foreground-subtle">
                <span
                  className="flex min-w-0 flex-1 items-center gap-1.5"
                  title={task.workspacePath}
                >
                  {/* archived List of previous local and remote tasks Folder,
                    Users cannot judge which side of the cancellation of the archive will work Cloud Distinguish the remote source. */}
                  {isRemoteTask ? (
                    <Cloud className="size-3 shrink-0" />
                  ) : (
                    <Folder className="size-3 shrink-0" />
                  )}
                  <span className="min-w-0 truncate">{workspaceLabel}</span>
                </span>
                {taskChangeSummary ? (
                  <span className="shrink-0">
                    {intl.formatMessage(
                      { id: "taskList.changeStats" },
                      {
                        added: String(taskChangeSummary.added),
                        removed: String(taskChangeSummary.removed),
                      },
                    )}
                  </span>
                ) : null}
                <ControlHintTooltip title={unarchiveLabel} side="top">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="shrink-0 text-foreground-subtle hover:text-foreground"
                    aria-label={unarchiveLabel}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                    }}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      void services.orvletTaskService
                        .unarchiveTask({
                          taskId: task.taskId,
                          workspacePath: task.workspacePath,
                          ...(task.workspaceIdentity
                            ? { workspaceIdentity: task.workspaceIdentity }
                            : {}),
                        })
                        .then((meta) => {
                          applyTaskQueryCacheMutation({
                            previousTask: task,
                            nextTask: meta,
                            previousState: { pinned: false, archived: true },
                            nextState: { pinned: false, archived: false },
                          });
                        })
                        .catch((error) => {
                          logger.error(
                            "[WorkspaceArchivedTasksFlatSection] Cancel archives task failed:",
                            error,
                          );
                        });
                    }}
                  >
                    {/* Cancel the archive button previously local/Distance is used ArchiveX,
                      No operating targets are seen in the mixed archive list CloudDownload It will clearly work to the distance task. */}
                    {isRemoteTask ? (
                      <CloudDownload className="size-3.5" />
                    ) : (
                      <ArchiveX className="size-3.5" />
                    )}
                  </Button>
                </ControlHintTooltip>
                <ControlHintTooltip title={deleteLabel} side="top">
                  {/* Deleted during the request button will disabled, disabled The elements are not produced hover The incident;
                    with real span accepted tooltip trigger,The processing can still be explained action. */}
                  <span className="inline-flex shrink-0">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      disabled={isDeleting}
                      className="shrink-0 text-destructive hover:text-destructive"
                      aria-label={deleteLabel}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                      }}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        void deleteSingleArchivedTaskWithConfirmation({
                          target: {
                            taskKey,
                            taskId: task.taskId,
                            title: taskTitle,
                            workspacePath: task.workspacePath,
                            workspaceIdentity: task.workspaceIdentity,
                            taskService: services.orvletTaskService,
                            agentService: services.orvletAgentService,
                          },
                          deleteMode,
                          confirmDialog,
                          titlePrefix: intl.formatMessage({ id: "confirmDialog.archivedTaskDeleteTitle" }),
                          description: intl.formatMessage({
                            id:
                              deleteMode === "trash"
                                ? "confirmDialog.archivedTaskDeleteDescriptionTrash"
                                : "confirmDialog.archivedTaskDeleteDescription",
                          }),
                          confirmLabel: deleteLabel,
                          platform,
                          onStart: () =>
                            setDeletingTaskKeys((current) => new Set(current).add(taskKey)),
                          onFinish: () =>
                            setDeletingTaskKeys((current) => {
                              const next = new Set(current);
                              next.delete(taskKey);
                              return next;
                            }),
                          onDeleted: (target) => {
                            setSelectedTaskKeys((current) => {
                              if (!current.has(taskKey)) return current;
                              const next = new Set(current);
                              next.delete(taskKey);
                              return next;
                            });
                            removeTaskFromTaskCaches(target, platform);
                          },
                        });
                      }}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </span>
                </ControlHintTooltip>
              </div>
            </li>
          );
        })}
      </ul>
      {syncingRemoteWorkspaces ? <TaskListRemoteSyncHint /> : null}
      {canToggleExpanded ? (
        <div className="cursor-pointer pl-8.5 pb-4">
          <span
            className="text-ui-base text-foreground-subtlest hover:text-foreground-subtle"
            onClick={() => {
              setShowAllTasks((current) => !current);
            }}
          >
            {intl.formatMessage({
              id: showAllTasks ? "taskList.showLess" : "taskList.showMore",
            })}
          </span>
        </div>
      ) : null}
    </div>
  );
}
