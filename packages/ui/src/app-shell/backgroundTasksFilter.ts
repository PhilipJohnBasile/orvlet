// Filter and Restart rules of the Background tasks pane (row 2769, specs/background-sessions-manager.md).
import { filterBackgroundSessions, type EnvironmentRunSnapshot, type EnvironmentWorkspaceRef } from "@orvlet/shared";
import type { IEnvironmentService } from "@orvlet/services";
import type { BackgroundTaskItem } from "@/app-shell/backgroundTasksModel.js";

/** Sessions filter (row 2769): name, task text or command, through the shared pure filter. */
export function filterBackgroundTaskItems(items: readonly BackgroundTaskItem[], query: string): BackgroundTaskItem[] {
  const matching = new Set(
    filterBackgroundSessions(
      items.map((item) => ({
        id: item.key,
        name: item.title,
        ...(item.command ? { task: item.command } : {}),
        state: item.status === "running" ? ("running" as const) : ("finished" as const),
      })),
      query,
    ).map((entry) => entry.id),
  );
  return items.filter((item) => matching.has(item.key));
}

/** Rows whose agent session matched a meaning search; null means no meaning search is active. */
export function filterBackgroundTaskItemsBySession(
  items: readonly BackgroundTaskItem[],
  sessionIds: ReadonlySet<string> | null,
): BackgroundTaskItem[] {
  if (!sessionIds) return [...items];
  return items.filter((item) => item.kind === "agent" && item.agent && sessionIds.has(item.agent.childSessionId));
}

/** Restart is offered for finished or running environment actions and dev servers only (they have a start path). */
export function backgroundTaskRestartable(item: BackgroundTaskItem): boolean {
  return item.kind === "environment" && (item.environment?.runKind === "action" || item.environment?.runKind === "server");
}

/**
 * Shell commands, agents and workflows have no Host start path of their own (the runtime starts them
 * only from the agent's tool calls, under tool approval). Restart for them asks the task's agent in a
 * normal follow-up message, so approvals, mode and admission stay exactly as for any user message.
 */
export function backgroundTaskAskRestartable(item: BackgroundTaskItem): boolean {
  if (item.status === "running" || item.status === "watching") return false;
  if (item.kind === "command") return Boolean(item.command);
  if (item.kind === "agent") return Boolean(item.agent);
  return item.kind === "workflow" && Boolean(item.workflow);
}

/** The follow-up text for `backgroundTaskAskRestartable` rows; null when the row cannot be asked about. */
export function backgroundTaskRestartRequestText(item: BackgroundTaskItem): string | null {
  if (!backgroundTaskAskRestartable(item)) return null;
  if (item.kind === "command") return `Restart the background command that ended earlier, using the same command line:\n${item.command}`;
  if (item.kind === "agent") {
    return `Start the background agent "${item.title}" (${item.agent?.subagentType ?? "agent"}) again with the same task it had before.`;
  }
  return `Run the workflow "${item.workflow?.workflowName ?? item.title}" again with the same inputs as the earlier run ${item.workflow?.runId ?? ""}.`.replace(" .", ".");
}

/** The environment calls Restart needs; the pane passes its `IEnvironmentService`. */
export type BackgroundTaskEnvironmentActions = Pick<
  IEnvironmentService,
  "cancelRun" | "waitForRun" | "runAction" | "restartDevServer"
>;

/** How long Restart waits for a stopped action to leave the active-run map before starting it again. */
export const ENVIRONMENT_RESTART_STOP_TIMEOUT_MS = 15_000;

/**
 * Restart one environment row: a dev server restarts through the service, and an action that is still
 * running is stopped by the Host only after target and task admission. The UI never submits
 * runtime turn or settlement facts. The existing owner retains output and resolves current attribution.
 */
export async function restartBackgroundEnvironmentRun(
  service: BackgroundTaskEnvironmentActions,
  item: BackgroundTaskItem,
  ref: EnvironmentWorkspaceRef,
): Promise<EnvironmentRunSnapshot | null> {
  const target = item.environment;
  if (!target) return null;
  if (target.runKind === "server") return service.restartDevServer({ ...ref, candidateId: target.targetId });
  return service.runAction({ ...ref, actionId: target.targetId, restartRunId: target.runId,
    ...(target.actionOwner ? { taskId: target.actionOwner.taskId,
      ...(target.actionOwner.remoteSessionId ? { remoteSessionId: target.actionOwner.remoteSessionId } : {}) } : {}) });
}
