// Queue current-model derivation for SessionPane (extracted from
// SessionPane.tsx, row 3494). The memo only normalizes the session's
// current provider/model ids for queue rows; no pane state is written.
import { useMemo } from "react";

export interface SessionPaneQueueCurrentModelInput {
  queueCurrentProviderId: string | undefined;
  queueCurrentModelId: string | undefined;
}

export function useSessionPaneQueueCurrentModel({
  queueCurrentProviderId,
  queueCurrentModelId,
}: SessionPaneQueueCurrentModelInput) {
  const queueCurrentModel = useMemo(
    () => ({ providerId: queueCurrentProviderId || undefined, modelId: queueCurrentModelId || undefined }),
    [queueCurrentModelId, queueCurrentProviderId],
  );
  return { queueCurrentModel };
}
