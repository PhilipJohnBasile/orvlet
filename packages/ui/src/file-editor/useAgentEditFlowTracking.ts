// Records the edits running agents make to project files into the edit-flow store, whether or not the
// file is open (specs/editor-edit-flow-agent-edits.md). The edit-flow store stays the single owner of
// tracked edits; this hook only observes tool-call rows and rereads each changed file once.
import { useEffect } from "react";
import type { IEditorCompletionService, IFileService } from "@orvlet/services";
import { isSecretFilePath } from "@orvlet/shared";
import type { SessionsIndexAgentService } from "@/v4/sessionsIndexRegistry.js";
import { acquireSessionsIndex, releaseSessionsIndex } from "@/v4/sessionsIndexRegistry.js";
import { acquireWorkspaceConnection, type WorkspaceConnectionAgentService } from "@/v4/workspaceConnectionRegistry.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { getFileEditorDraftKey, toEditorText, useFileEditorDraftStore } from "@/lib/fileEditor.js";
import { collectAgentFileDiffs, reverseApplyAgentDiffs, type AgentFileDiff } from "./agentEditBase.js";
import { recordCheckedEdit, useEditFlowStore } from "./editFlowStore.js";
import { useAgentHunkReviewStore } from "./agentHunkReview.js";
import { useAgentWorkingSetStore } from "./agentWorkingSet.js";
import { runningActors } from "./useAgentPresence.js";

const RECOMPUTE_MS = 250;
const MAX_DIFFS_PER_FILE = 20;

/** The path relative to the project folder, or null when the file is outside it. */
function workspaceRelativePath(workspaceRoot: string, path: string): string | null {
  const base = workspaceRoot.replace(/\/+$/u, "");
  if (!path.startsWith(`${base}/`)) return null;
  return path.slice(base.length + 1);
}
/** Accumulated diffs older than the tracker's start are not this window's to track. */
const START_SLACK_MS = 2_000;

/**
 * Calls already claimed per workspace, so two mounted editors of one project observe each call once.
 * A call is released again when its claimant stops before the call was recorded.
 */
const claimedCalls = new Map<string, Set<string>>();

export interface AgentEditFlowTrackingOptions {
  /** Null for remote workspaces and while no Host is ready: nothing is tracked. */
  agentService: (WorkspaceConnectionAgentService & SessionsIndexAgentService) | null;
  fileService: Pick<IFileService, "readWorkspaceTextFile"> | null;
  completionService: Pick<IEditorCompletionService, "checkEditFlowPaths"> | null;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export function useAgentEditFlowTracking(options: AgentEditFlowTrackingOptions): void {
  const { agentService, fileService, completionService, workspaceKey, workspacePath, workspaceIdentity } = options;
  useEffect(() => {
    if (!agentService || !fileService || !completionService) return;
    const startedAt = Date.now() - START_SLACK_MS;
    let disposed = false;
    const scope = { workspaceKey, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
    const index = acquireSessionsIndex(scope, agentService);
    const connection = acquireWorkspaceConnection({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }, agentService);
    const leases = new Map<string, SessionLease>();
    const unsubscribes = new Map<string, () => void>();
    const accumulated = new Map<string, AgentFileDiff[]>();
    const claimed = claimedCalls.get(workspaceKey) ?? new Set<string>();
    claimedCalls.set(workspaceKey, claimed);
    const mine = new Set<string>();
    const finished = new Set<string>();
    const generations = new Map<string, number>();
    /** Calls already handed to an open file's agent change review. */
    const reviewed = new Set<string>();
    let chain: Promise<void> = Promise.resolve();
    let pending: ReturnType<typeof setTimeout> | null = null;

    const processFile = async (filePath: string, diffs: AgentFileDiff[], generation: number): Promise<void> => {
      if (disposed || generations.get(filePath) !== generation || isSecretFilePath(filePath)) return;
      // An open file's own watcher owns its observations (specs/editor-edit-flow-external-file-changes-v153.md).
      const draftKey = getFileEditorDraftKey({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), path: filePath });
      if (useFileEditorDraftStore.getState().drafts[draftKey]) {
        // An open file's agent edits go to its per-change review (specs/editor-agent-hunk-review.md).
        const opened = await fileService.readWorkspaceTextFile({ workspaceRoot: workspacePath, path: filePath }).catch(() => null);
        if (disposed || generations.get(filePath) !== generation || opened?.status !== "ok") return;
        const text = toEditorText(opened.content);
        // Only calls not handed to the review yet: a finished review never comes back.
        const fresh = diffs.filter((diff) => !reviewed.has(`${diff.toolCallId}\0${diff.filePath}`));
        for (const diff of fresh) reviewed.add(`${diff.toolCallId}\0${diff.filePath}`);
        if (fresh.length > 0) {
          const before = reverseApplyAgentDiffs(text, fresh);
          useAgentHunkReviewStore.getState().agentEdited(draftKey, before, text);
          const relativePath = workspaceRelativePath(workspacePath, filePath);
          if (relativePath && before !== null) {
            useAgentWorkingSetStore.getState().record({ workspaceKey, path: filePath, relativePath, before, after: text });
          }
        }
        return;
      }
      const result = await fileService.readWorkspaceTextFile({ workspaceRoot: workspacePath, path: filePath }).catch(() => null);
      if (disposed || generations.get(filePath) !== generation || result?.status !== "ok") return;
      const saved = toEditorText(result.content);
      const tracked = useEditFlowStore.getState().workspaces[workspaceKey]?.files.find((file) => file.path === filePath);
      if (tracked?.latest === saved) return;
      const previous = tracked ? tracked.base : reverseApplyAgentDiffs(saved, diffs);
      if (previous === null) return;
      const recorded = await recordCheckedEdit({
        service: completionService,
        workspaceKey,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        path: filePath,
        previous,
        saved,
        isCurrent: () => !disposed && generations.get(filePath) === generation,
      });
      const relativePath = workspaceRelativePath(workspacePath, filePath);
      if (recorded && relativePath) {
        useAgentWorkingSetStore.getState().record({ workspaceKey, path: filePath, relativePath, before: previous, after: saved });
      }
    };

    const recompute = (): void => {
      if (disposed) return;
      for (const lease of leases.values()) {
        const rows = lease.store.getState().snapshot?.rows.window ?? [];
        for (const diff of collectAgentFileDiffs(rows, workspacePath, startedAt)) {
          const id = `${diff.toolCallId}\0${diff.filePath}`;
          if (claimed.has(id)) continue;
          claimed.add(id);
          mine.add(id);
          const list = [...(accumulated.get(diff.filePath) ?? []), diff].slice(-MAX_DIFFS_PER_FILE);
          accumulated.set(diff.filePath, list);
          const generation = (generations.get(diff.filePath) ?? 0) + 1;
          generations.set(diff.filePath, generation);
          const snapshot = list;
          const filePath = diff.filePath;
          chain = chain
            .then(() => processFile(filePath, snapshot, generation))
            .then(() => {
              if (!disposed) finished.add(id);
            })
            .catch(() => undefined);
        }
      }
    };
    const schedule = (): void => {
      if (pending !== null) return;
      pending = setTimeout(() => {
        pending = null;
        recompute();
      }, RECOMPUTE_MS);
    };
    const syncActors = (): void => {
      if (disposed) return;
      for (const actor of runningActors(index.getSessions())) {
        if (leases.has(actor.sessionId)) continue;
        const lease = connection.layer.acquire(actor.sessionId);
        leases.set(actor.sessionId, lease);
        unsubscribes.set(actor.sessionId, lease.store.subscribe(schedule));
      }
      schedule();
    };
    connection.activateRemoteService();
    syncActors();
    const unsubscribeIndex = index.subscribe(syncActors);
    return () => {
      disposed = true;
      for (const id of mine) if (!finished.has(id)) claimed.delete(id);
      if (pending !== null) clearTimeout(pending);
      unsubscribeIndex();
      for (const unsubscribe of unsubscribes.values()) unsubscribe();
      for (const lease of leases.values()) lease.release();
      connection.release();
      releaseSessionsIndex(scope, index);
    };
  }, [agentService, fileService, completionService, workspaceKey, workspacePath, workspaceIdentity]);
}
