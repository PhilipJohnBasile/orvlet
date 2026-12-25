// Pinned chapters and suggested tasks of one task (specs/session-chapters.md,
// specs/suggested-tasks.md). The Host task index owns them; this hook reads them through the task
// service of the pane's own workspace and re-reads when the Host announces a change for this task.
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ChapterPinRecord,
  OrvletWorkspaceEvent,
  SuggestedTaskRecord,
} from "@orvlet/shared";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";

export interface TaskAnnotationsScope {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface TaskAnnotations {
  chapterPins: readonly ChapterPinRecord[];
  suggestions: readonly SuggestedTaskRecord[];
  /** False until the first read finished (or failed). */
  loaded: boolean;
  setChapterPin(rowKey: string, title: string | null): Promise<void>;
  closeSuggestion(
    suggestionId: string,
    status: "started" | "dismissed",
  ): Promise<"closed" | "already_closed" | "not_found">;
}

const EMPTY_PINS: readonly ChapterPinRecord[] = [];
const EMPTY_SUGGESTIONS: readonly SuggestedTaskRecord[] = [];

function workspaceKeyOf(scope: { workspacePath: string; workspaceIdentity?: string }): string {
  return scope.workspaceIdentity?.trim() || scope.workspacePath;
}

export function useTaskAnnotations(scope: TaskAnnotationsScope | null): TaskAnnotations {
  const { orvletTaskService } = useServices();
  const [state, setState] = useState<{
    key: string;
    chapterPins: readonly ChapterPinRecord[];
    suggestions: readonly SuggestedTaskRecord[];
  } | null>(null);
  const taskId = scope?.taskId ?? "";
  const workspacePath = scope?.workspacePath ?? "";
  const workspaceIdentity = scope?.workspaceIdentity?.trim() || undefined;
  const scopeKey = scope ? `${workspaceKeyOf(scope)}\u0000${taskId}` : "";
  const requestSeq = useRef(0);

  const reload = useCallback(() => {
    if (!scopeKey) return;
    const seq = ++requestSeq.current;
    orvletTaskService
      .listTaskAnnotations({
        taskId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      })
      .then((result) => {
        // A slower earlier read must not overwrite a newer one.
        if (seq !== requestSeq.current) return;
        setState({ key: scopeKey, chapterPins: result.chapterPins, suggestions: result.suggestions });
      })
      .catch((error: unknown) => {
        if (seq !== requestSeq.current) return;
        logger.warn("[task-annotations] reading pinned chapters and suggestions failed", error);
        setState({ key: scopeKey, chapterPins: EMPTY_PINS, suggestions: EMPTY_SUGGESTIONS });
      });
  }, [orvletTaskService, scopeKey, taskId, workspaceIdentity, workspacePath]);

  useEffect(() => {
    if (!scopeKey) return;
    reload();
    const disposable = orvletTaskService.onDynamicWorkspaceEvent({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    })((event: OrvletWorkspaceEvent) => {
      if (event.type !== "workspace_task_annotations_changed") return;
      if (event.taskId !== taskId) return;
      if (workspaceKeyOf(event) !== workspaceKeyOf({ workspacePath, workspaceIdentity })) return;
      reload();
    });
    return () => disposable.dispose();
  }, [orvletTaskService, reload, scopeKey, taskId, workspaceIdentity, workspacePath]);

  const setChapterPin = useCallback(
    async (rowKey: string, title: string | null) => {
      if (!scopeKey) throw new Error("This conversation is not a saved task yet.");
      await orvletTaskService.setTaskChapterPin({
        taskId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        rowKey,
        title,
      });
      reload();
    },
    [orvletTaskService, reload, scopeKey, taskId, workspaceIdentity, workspacePath],
  );

  const closeSuggestion = useCallback(
    async (suggestionId: string, status: "started" | "dismissed") => {
      if (!scopeKey) throw new Error("This conversation is not a saved task yet.");
      const result = await orvletTaskService.closeTaskSuggestion({
        taskId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        suggestionId,
        status,
      });
      reload();
      return result;
    },
    [orvletTaskService, reload, scopeKey, taskId, workspaceIdentity, workspacePath],
  );

  const current = state && state.key === scopeKey ? state : null;
  return {
    chapterPins: current?.chapterPins ?? EMPTY_PINS,
    suggestions: current?.suggestions ?? EMPTY_SUGGESTIONS,
    loaded: current !== null,
    setChapterPin,
    closeSuggestion,
  };
}
