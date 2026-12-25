// File-changes request cache for SessionPane (extracted from
// SessionPane.tsx, row 3494). The memo only creates the request
// cache keyed by file-changes inputs; no pane state is written.
import { useMemo } from "react";
import type { V4ConversationFileChangesResult } from "@orvlet/shared/orvlet-protocol-v4";

export interface SessionPaneFileChangesRequestCacheInput {
  fileChanges: unknown;
  sessionId: string | null;
  snapshot: { logEpoch?: string } | null | undefined;
}

export function useSessionPaneFileChangesRequestCache({
  fileChanges,
  sessionId,
  snapshot,
}: SessionPaneFileChangesRequestCacheInput) {
  const fileChangesRequestCache = useMemo(
    () => new Map<string, Promise<V4ConversationFileChangesResult>>(),
    [fileChanges, sessionId, snapshot?.logEpoch],
  );
  return { fileChangesRequestCache };
}
