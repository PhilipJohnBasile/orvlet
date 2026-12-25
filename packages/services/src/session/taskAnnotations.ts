// Host side of task annotations (specs/session-chapters.md, specs/suggested-tasks.md). The agent's
// SuggestTask / DismissSuggestedTask requests arrive through orvletAgentService with the runtime's
// own workspace binding; user actions arrive through IOrvletTaskService. Both write the Host task
// index (the single owner) and announce the change on the workspace event channel.
import type {
  OrvletDismissSuggestedTaskResponse,
  OrvletSuggestTaskResponse,
  OrvletWorkspaceRef,
  OrvletWorkspaceTaskAnnotationsChanged,
} from "@orvlet/shared";
import type { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";

const logger = createServiceLogger("task-annotations");

export type TaskAnnotationsChangedNotifier = (
  event: Omit<OrvletWorkspaceTaskAnnotationsChanged, "type">,
) => void;

export interface SuggestTaskHostRequest {
  workspace: OrvletWorkspaceRef;
  sessionId: string;
  toolCallId: string;
  title: string;
  prompt: string;
  reason: string;
}

export interface DismissSuggestedTaskHostRequest {
  workspace: OrvletWorkspaceRef;
  sessionId: string;
  suggestionId: string;
}

function scopeOf(workspace: OrvletWorkspaceRef, taskId: string) {
  return {
    workspacePath: workspace.workspacePath,
    ...(workspace.workspaceIdentity?.trim()
      ? { workspaceIdentity: workspace.workspaceIdentity.trim() }
      : {}),
    taskId,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createSuggestedTaskHostHandlers(
  resolveRepo: () => TaskIndexRepo,
  notify: TaskAnnotationsChangedNotifier,
): {
  suggestTask(request: SuggestTaskHostRequest): Promise<OrvletSuggestTaskResponse>;
  dismissSuggestedTask(
    request: DismissSuggestedTaskHostRequest,
  ): Promise<OrvletDismissSuggestedTaskResponse>;
} {
  return {
    async suggestTask(request) {
      const scope = scopeOf(request.workspace, request.sessionId);
      try {
        const result = await resolveRepo().addSuggestedTask({
          ...scope,
          toolCallId: request.toolCallId,
          title: request.title,
          prompt: request.prompt,
          reason: request.reason,
        });
        if (result.created) notify(scope);
        return { ok: true, suggestionId: result.suggestionId };
      } catch (error) {
        logger.warn(undefined, `SuggestTask was not stored: ${errorMessage(error)}`);
        return { ok: false, errorMessage: errorMessage(error) };
      }
    },
    async dismissSuggestedTask(request) {
      const scope = scopeOf(request.workspace, request.sessionId);
      try {
        const result = await resolveRepo().closeSuggestedTask({
          ...scope,
          suggestionId: request.suggestionId,
          status: "dismissed",
          closedBy: "agent",
        });
        if (result === "closed") notify(scope);
        return { ok: true, status: result === "closed" ? "dismissed" : result };
      } catch (error) {
        logger.warn(undefined, `DismissSuggestedTask failed: ${errorMessage(error)}`);
        return { ok: false, errorMessage: errorMessage(error) };
      }
    },
  };
}
