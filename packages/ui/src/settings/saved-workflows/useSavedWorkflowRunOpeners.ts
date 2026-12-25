import { useCallback } from "react";
import type { OrvletSavedWorkflowRun } from "@orvlet/shared";
import type {
  SavedWorkflowsOpenArtifactParams,
  SavedWorkflowsOpenRunParams,
} from "@/settings/saved-workflows/savedWorkflowContract.js";

/** Assigns a run record to a project (project archive is permanent; the global archive is resolved from `run.cwd`). */
interface SavedWorkflowRunOpenTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

/**
 * The center handles two "open" entry points and actual structures in run history.
 *
 * ⚠ Terminology: here artifact is the user-visible output published by a script `artifact.*`, not the script's upper-layer return value.
 *
 * Extracted into one hook instead of writing one in each of the two groups: the only difference between the project archive and the global archive is **What is the target project?**
 * (the former is fixed, the latter is `run.cwd` of an opened project), and the two entries must be judged consistently — and when writing again,
 * "Artifacts don't need toolCallId" will naturally be written in one of them as "see instances".
 *
 * ```
 *                       parentSessionId?   toolCallId?   Project can be opened?
 * "See instance":              Needed             Needed             Needed
 * Artifact chip:               Necessary             —                  Necessary
 * ```
 *
 * `toolCallId` only serves the static cause map on the run detail page (it is mounted on that page) for the CreateWorkflow tool line
 * Display: the artifact (artifact) tab is not rendered, so even when `toolCallId` is missing, the artifact can still be opened.
 */
export function useSavedWorkflowRunOpeners(options: {
  /** The project the run belongs to; returns null when both entries are closed or the project corresponding to `cwd` is not open. */
  resolveTarget: (run: OrvletSavedWorkflowRun) => SavedWorkflowRunOpenTarget | null;
  onOpenWorkflowRun?: (params: SavedWorkflowsOpenRunParams) => void;
  onOpenWorkflowArtifact?: (params: SavedWorkflowsOpenArtifactParams) => void;
}): {
  handleOpenRun: (run: OrvletSavedWorkflowRun, workflowName: string) => void;
  handleOpenArtifact: (run: OrvletSavedWorkflowRun, artifactId: string) => void;
} {
  const { onOpenWorkflowArtifact, onOpenWorkflowRun, resolveTarget } = options;

  const handleOpenRun = useCallback(
    (run: OrvletSavedWorkflowRun, workflowName: string) => {
      if (!run.parentSessionId || !run.toolCallId) return;
      const target = resolveTarget(run);
      if (!target) return;
      onOpenWorkflowRun?.({
        sessionId: run.parentSessionId,
        runId: run.runId,
        toolCallId: run.toolCallId,
        workflowName,
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      });
    },
    [onOpenWorkflowRun, resolveTarget],
  );

  const handleOpenArtifact = useCallback(
    (run: OrvletSavedWorkflowRun, artifactId: string) => {
      if (!run.parentSessionId) return;
      const target = resolveTarget(run);
      if (!target) return;
      // Load the artifact chip (`OrvletSavedWorkflowRun.artifacts`) together with its latest `contentType`:
      // If the end artifact is HTML, it is opened directly in a browser tab. When the old `artifacts` are entirely missing, a missing key degrades gracefully and is not an error.
      const artifact = run.artifacts?.find((candidate) => candidate.id === artifactId);
      onOpenWorkflowArtifact?.({
        sessionId: run.parentSessionId,
        runId: run.runId,
        artifactId,
        ...(artifact?.title === undefined ? {} : { title: artifact.title }),
        ...(artifact?.contentType === undefined ? {} : { contentType: artifact.contentType }),
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      });
    },
    [onOpenWorkflowArtifact, resolveTarget],
  );

  return { handleOpenArtifact, handleOpenRun };
}
