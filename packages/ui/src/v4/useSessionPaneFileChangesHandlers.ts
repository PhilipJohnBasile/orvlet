// File-changes, file-rewind and checkpoint handlers for SessionPane (extracted from
// SessionPane.tsx, row 3494). Each handler only forwards one request through the
// conversation transport or dispatchCommand; no pane state is written.
import { useCallback } from "react";
import type {
  CommandAck,
  CommandType,
  ConversationRowTarget,
  ConversationSnapshot,
  V4ConversationFileChangesResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { ConversationFileChangesRequestOptions } from "@/v4/conversationRowContext.js";
import { MAX_CONVERSATION_FILE_CHANGES_CACHE_ENTRIES } from "./sessionPaneHelpers.js";
import { shouldResyncForStaleAuthority } from "@/v4/staleAuthorityRecovery.js";
import type { V4ConversationContextValue } from "@/v4/V4ConversationContext.js";
import type { CheckpointRestoreRequest } from "@/v4/useCheckpointTree.js";

export interface SessionPaneFileChangesHandlersInput {
  sessionId: string | null;
  snapshotRef: { current: ConversationSnapshot | null };
  fileChanges: V4ConversationContextValue["fileChanges"];
  fileRewindPreview: V4ConversationContextValue["fileRewindPreview"];
  fileChangesRequestCache: Map<string, Promise<V4ConversationFileChangesResult>>;
  lease: { store?: { recoverFromStaleAuthority: () => void } | null } | null;
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string | null,
    baseRevision?: number,
    baseLogEpoch?: string,
  ) => Promise<CommandAck>;
}

export function useSessionPaneFileChangesHandlers({
  sessionId,
  snapshotRef,
  fileChanges,
  fileRewindPreview,
  fileChangesRequestCache,
  lease,
  dispatchCommand,
}: SessionPaneFileChangesHandlersInput) {
  const handleFetchFileChanges = useCallback(
    (target: ConversationRowTarget, options: ConversationFileChangesRequestOptions) => {
      const current = snapshotRef.current;
      if (!sessionId || !current) {
        return Promise.resolve({
          files: 0,
          additions: 0,
          deletions: 0,
          items: [],
        });
      }
      const cacheKey = JSON.stringify([
        options.cachePolicy,
        sessionId,
        current.logEpoch,
        // rewind will be the same logEpoch, row/entity to down active Cut to reverted;
        // The terminal cache must bring this verbal version, and cannot continue to reuse the full before cancellation diff.
        options.cachePolicy === "in-flight"
          ? current.revision
          : (options.fileChangesState ?? "unknown"),
        target.rowId,
        target.entityId,
      ]);
      const cachedRequest = fileChangesRequestCache.get(cacheKey);
      if (cachedRequest) {
        fileChangesRequestCache.delete(cacheKey);
        fileChangesRequestCache.set(cacheKey, cachedRequest);
        return cachedRequest;
      }

      // Virtual line removal will be lost in the line state, After recharge, the preview card will be repeated with the full
      // patch of fileChanges; Cache must be placed SessionPane, You can share the same request with the file change panel.
      let request: Promise<V4ConversationFileChangesResult>;
      request = fileChanges({
        sessionId,
        target,
        baseRevision: current.revision,
        baseLogEpoch: current.logEpoch,
      }).then(
        (result) => {
          // The successful outcome in operation may still be only current revision The local diff; Only shared
          // in-flight Promise, settled After deleting, avoid the final card re-replay early results.
          if (
            options.cachePolicy === "in-flight" &&
            fileChangesRequestCache.get(cacheKey) === request
          ) {
            fileChangesRequestCache.delete(cacheKey);
          }
          return result;
        },
        (error: unknown) => {
          // Failure cannot contaminate the subsequent re-examination; only remove the current Promise, Avoid old requests key The new request.
          if (fileChangesRequestCache.get(cacheKey) === request) {
            fileChangesRequestCache.delete(cacheKey);
          }
          if (shouldResyncForStaleAuthority(error)) {
            lease?.store?.recoverFromStaleAuthority();
          }
          throw error;
        },
      );
      fileChangesRequestCache.set(cacheKey, request);
      while (fileChangesRequestCache.size > MAX_CONVERSATION_FILE_CHANGES_CACHE_ENTRIES) {
        const oldestKey = fileChangesRequestCache.keys().next().value;
        if (oldestKey === undefined) break;
        fileChangesRequestCache.delete(oldestKey);
      }
      return request;
    },
    [fileChanges, fileChangesRequestCache, lease, sessionId],
  );

  const handlePreviewFileRewind = useCallback(
    (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      if (!sessionId || !current) {
        return Promise.resolve({
          canApply: false,
          safeFiles: [],
          unsafeFiles: [],
          ignoredFiles: [],
        });
      }
      return fileRewindPreview({
        sessionId,
        target,
        baseRevision: current.revision,
        baseLogEpoch: current.logEpoch,
      }).catch((error: unknown) => {
        if (shouldResyncForStaleAuthority(error)) {
          lease?.store?.recoverFromStaleAuthority();
        }
        throw error;
      });
    },
    [fileRewindPreview, lease, sessionId],
  );

  const handleApplyFileRewind = useCallback(
    (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      if (!sessionId || !current) {
        throw new Error("Cannot apply file rewind without an active session revision");
      }
      return dispatchCommand(
        "applyFileRewind",
        { target },
        sessionId,
        current.revision,
        current.logEpoch,
      );
    },
    [dispatchCommand, sessionId],
  );

  // Checkpoint tree (specs/checkpoints.md): CAS on the revision the user is looking at.
  const handleRestoreCheckpoint = useCallback(
    (request: CheckpointRestoreRequest) => {
      const current = snapshotRef.current;
      if (!sessionId || !current) {
        throw new Error("Cannot restore a checkpoint without an active session revision");
      }
      return dispatchCommand("restoreCheckpoint", { ...request }, sessionId, current.revision);
    },
    [dispatchCommand, sessionId],
  );
  // Compare branches (specs/conversation-branch-diff.md): this task and a fork or its origin.
  return {
    handleFetchFileChanges,
    handlePreviewFileRewind,
    handleApplyFileRewind,
    handleRestoreCheckpoint,
  };
}
