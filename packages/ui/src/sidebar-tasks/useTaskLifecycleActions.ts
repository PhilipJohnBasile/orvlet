// Task menu actions "Mark as completed" and "Turn into skill…" (specs/task-quick-actions.md §1, §3).
// Both go through the owning service: the task index (setTaskCompleted, through the task's own
// workspace) and the local Host's skill suggestion service (requestReview). No state is kept here.
import { useCallback } from "react";
import type { ISkillSuggestionService } from "@orvlet/services";
import type { OrvletTaskMeta, RequestedSkillReviewResult } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl, type IntlInstance } from "@/i18n/IntlProvider.js";
import { isTaskMarkedCompleted } from "@/lib/taskAttentionNavigation.js";
import { logger } from "@/logger.js";
import { isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { setTaskTargetCompleted } from "@/sidebar-tasks/taskMutations.js";
import { isTaskListRowActive } from "@/v4/taskListRowActivity.js";

/** How long the renderer waits for a requested review's outcome (the Host deadline is 120 s). */
const REQUESTED_REVIEW_WAIT_MS = 150_000;

export interface TaskLifecycleMenuActions {
  isCompleted: boolean;
  onToggleCompleted: () => void;
  /** Absent for remote tasks and temporary chats. */
  onTurnIntoSkill?: () => void;
  turnIntoSkillDisabledReason?: string;
}

/** Shows the toast for the outcome of a review this window asked for. Pure apart from `toast`. */
export function describeRequestedSkillReviewOutcome(
  result: RequestedSkillReviewResult,
  intl: IntlInstance,
): string {
  switch (result.outcome) {
    case "suggested":
      return intl.formatMessage({ id: "taskQuickActions.skillReady" });
    case "none":
      return intl.formatMessage({ id: "taskQuickActions.skillNone" });
    case "no-model":
      return intl.formatMessage({ id: "taskQuickActions.skillNoModel" });
    case "cancelled":
      return intl.formatMessage({ id: "taskQuickActions.skillCancelled" });
    default:
      return intl.formatMessage({ id: "taskQuickActions.skillFailed" });
  }
}

/** Requests a review and toasts its outcome once it settles. */
export async function requestSkillReviewForTask(
  service: ISkillSuggestionService,
  task: Pick<OrvletTaskMeta, "taskId" | "workspacePath" | "workspaceIdentity">,
  intl: IntlInstance,
): Promise<void> {
  const requestedAt = Date.now();
  let settled = false;
  const subscription = service.onDidChangeState((state) => {
    const result = state.lastRequestedReview;
    if (settled || !result || result.taskId !== task.taskId || result.at < requestedAt) return;
    settled = true;
    subscription.dispose();
    toast(describeRequestedSkillReviewOutcome(result, intl));
  });
  const timer = setTimeout(() => {
    settled = true;
    subscription.dispose();
  }, REQUESTED_REVIEW_WAIT_MS);
  try {
    const result = await service.requestReview({
      taskId: task.taskId,
      workspacePath: task.workspacePath,
      ...(task.workspaceIdentity?.trim() ? { workspaceIdentity: task.workspaceIdentity } : {}),
    });
    if (!result.accepted) {
      settled = true;
      clearTimeout(timer);
      subscription.dispose();
      toast(
        intl.formatMessage({
          id:
            result.reason === "pending-suggestion"
              ? "taskQuickActions.skillPending"
              : result.reason === "review-running"
                ? "taskQuickActions.skillRunning"
                : "taskQuickActions.skillLocalOnly",
        }),
      );
      return;
    }
    toast(intl.formatMessage({ id: "taskQuickActions.skillStarted" }));
  } catch (error) {
    settled = true;
    clearTimeout(timer);
    subscription.dispose();
    logger.warn("[TaskLifecycle] Skill review request failed", error);
    toast(intl.formatMessage({ id: "taskQuickActions.skillFailed" }));
  }
}

export function useTaskLifecycleActions(
  task: OrvletTaskMeta | null | undefined,
  options: { remoteSessionId?: string | null; running?: boolean } = {},
): TaskLifecycleMenuActions | null {
  const { intl } = useOrvletIntl();
  const baseServices = useBaseWorkspaceServices();
  const isCompleted = task ? isTaskMarkedCompleted(task) : false;
  const onToggleCompleted = useCallback(() => {
    if (!task) return;
    void setTaskTargetCompleted(
      {
        task,
        ...(options.remoteSessionId ? { remoteSessionId: options.remoteSessionId } : {}),
      },
      !isCompleted,
      baseServices,
    ).catch((error: unknown) => {
      logger.warn("[TaskLifecycle] Mark as completed failed", error);
      toast(intl.formatMessage({ id: "taskQuickActions.completedFailed" }));
    });
  }, [baseServices, intl, isCompleted, options.remoteSessionId, task]);
  const local = task
    ? isLocalAuthoringTarget({
        workspaceIdentity: task.workspaceIdentity,
        remoteSessionId: options.remoteSessionId ?? null,
      })
    : false;
  const suggestionService = local ? (baseServices.skillSuggestionService ?? null) : null;
  const onTurnIntoSkill = useCallback(() => {
    if (!task || !suggestionService) return;
    void requestSkillReviewForTask(suggestionService, task, intl);
  }, [intl, suggestionService, task]);
  if (!task) return null;
  return {
    isCompleted,
    onToggleCompleted,
    ...(suggestionService ? { onTurnIntoSkill } : {}),
    // The row's live activity (the archive guard's "running") or the caller's own knowledge.
    ...(options.running || isTaskListRowActive(task)
      ? { turnIntoSkillDisabledReason: intl.formatMessage({ id: "taskQuickActions.waitForTask" }) }
      : {}),
  };
}
