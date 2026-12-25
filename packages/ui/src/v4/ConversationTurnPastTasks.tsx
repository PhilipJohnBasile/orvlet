// Per-turn "Earlier tasks" footer (row 1873, specs/past-task-citations.md): when the agent drew on
// earlier tasks through search or memory, each source task is cited with a link that opens it and an
// option to delete it (with the usual confirmation).
import { taskDeleteForkNote } from "@/lib/taskDeleteForkNote.js";
import { HistoryIcon } from "lucide-react";
import { memo, useCallback, useMemo, useState } from "react";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useDeleteMode } from "@/hooks/useDeleteMode.js";
import { deleteTaskRecoverably } from "@/lib/recoverableTaskDelete.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { removeTaskFromTaskCaches } from "@/lib/taskListMetaSync.js";
import { logger } from "@/logger.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { collectPastTaskCitations, type PastTaskCitation } from "@/v4/pastTaskCitations.js";

const COLLAPSED_COUNT = 4;

export const ConversationTurnPastTasks = memo(function ConversationTurnPastTasks({
  rows,
  turnId,
  currentTaskId,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  onOpenTask,
}: {
  rows: readonly ConversationRow[];
  turnId: string;
  currentTaskId?: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  onOpenTask?: (taskId: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const confirm = useConfirmDialog();
  const platform = useOptionalPlatform();
  const deleteMode = useDeleteMode();
  const services = useWorkspaceServices(workspacePath, remoteSessionId, workspaceIdentity);
  const [expanded, setExpanded] = useState(false);
  const [deleted, setDeleted] = useState<ReadonlySet<string>>(new Set());
  const citations = useMemo(() => collectPastTaskCitations(rows, currentTaskId), [rows, currentTaskId]);

  const label = useCallback(
    (citation: PastTaskCitation) => citation.title ?? intl.formatMessage({ id: "chat.pastTasks.untitled" }, { id: citation.taskId.replace(/^sess_/u, "").slice(0, 8) }),
    [intl],
  );
  const remove = useCallback(
    async (citation: PastTaskCitation) => {
      const confirmed = await confirm({
        title: intl.formatMessage({ id: "confirmDialog.taskDeleteTitle" }, { title: label(citation) }),
        description: `${intl.formatMessage({
          id: deleteMode === "trash" ? "confirmDialog.taskDeleteDescriptionTrash" : "confirmDialog.taskDeleteDescription",
        })} ${taskDeleteForkNote(intl, { taskId: citation.taskId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })}`,
        confirmLabel: intl.formatMessage({ id: "taskList.delete" }),
        confirmVariant: "destructive",
      });
      if (!confirmed) return;
      try {
        const result = await deleteTaskRecoverably({
          target: {
            taskId: citation.taskId,
            workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            ...(remoteSessionId ? { remoteSessionId } : {}),
          },
          title: label(citation),
          mode: deleteMode,
          platform,
          agentService: services.orvletAgentService,
          deleteTask: () =>
            services.orvletTaskService.deleteTask({
              taskId: citation.taskId,
              workspacePath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
            }),
        });
        if (!result.ok) {
          toast(result.message, { variant: "warning" });
          return;
        }
        removeTaskFromTaskCaches({ workspacePath, workspaceIdentity, taskId: citation.taskId }, platform);
        setDeleted((previous) => new Set(previous).add(citation.taskId));
      } catch (error) {
        logger.error("[ConversationTurnPastTasks] Failed to delete a cited task", error);
        toast(intl.formatMessage({ id: "taskList.deleteFailed" }));
      }
    },
    [confirm, deleteMode, intl, label, platform, remoteSessionId, services.orvletAgentService, services.orvletTaskService, workspaceIdentity, workspacePath],
  );

  if (citations.length === 0) return null;
  const visible = expanded ? citations : citations.slice(0, COLLAPSED_COUNT);
  const hiddenCount = citations.length - visible.length;
  return (
    <section
      aria-label={intl.formatMessage({ id: "chat.pastTasks.title" })}
      data-testid={`v4-turn-past-tasks-${turnId}`}
      className="flex flex-col gap-1.5"
    >
      <h4 className="text-ui-sm font-medium text-foreground-subtle">{intl.formatMessage({ id: "chat.pastTasks.title" })}</h4>
      <ol className="flex flex-col gap-1">
        {visible.map((citation) => {
          const gone = deleted.has(citation.taskId);
          return (
            <li
              key={citation.taskId}
              data-testid={`v4-past-task-${citation.taskId}`}
              className="flex min-w-0 items-center gap-2 rounded-md border border-border bg-card px-2 py-1 text-ui-sm"
            >
              <HistoryIcon aria-hidden className="size-3 shrink-0 text-foreground-subtlest" />
              {gone ? (
                <span className="min-w-0 flex-1 truncate text-foreground-subtle">
                  {intl.formatMessage({ id: "chat.pastTasks.deleted" }, { title: label(citation) })}
                </span>
              ) : (
                <>
                  <button
                    type="button"
                    data-testid={`v4-past-task-open-${citation.taskId}`}
                    className="min-w-0 flex-1 truncate text-left text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
                    disabled={!onOpenTask}
                    onClick={() => onOpenTask?.(citation.taskId)}
                  >
                    {label(citation)}
                  </button>
                  <span className="shrink-0 text-ui-xs text-foreground-subtlest">
                    {citation.kinds.map((kind) => intl.formatMessage({ id: `chat.pastTasks.kind.${kind}` })).join(", ")}
                  </span>
                  <button
                    type="button"
                    data-testid={`v4-past-task-delete-${citation.taskId}`}
                    className="shrink-0 rounded-md px-1.5 py-0.5 text-foreground-subtle hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
                    onClick={() => void remove(citation)}
                  >
                    {intl.formatMessage({ id: "chat.pastTasks.delete" })}
                  </button>
                </>
              )}
            </li>
          );
        })}
        {hiddenCount > 0 ? (
          <li>
            <button
              type="button"
              className="rounded-md px-2 py-1 text-ui-sm text-foreground-subtle hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
              onClick={() => setExpanded(true)}
            >
              {intl.formatMessage({ id: "chat.pastTasks.more" }, { count: String(hiddenCount) })}
            </button>
          </li>
        ) : null}
      </ol>
    </section>
  );
});
