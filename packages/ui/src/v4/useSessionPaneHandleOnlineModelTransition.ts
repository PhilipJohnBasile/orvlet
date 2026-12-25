// Online model-transition handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The handler only forwards a focused
// session's model transition to the model-change notice; no pane state
// is written.
import { useCallback } from "react";
import type { SessionModelTransition } from "@orvlet/shared/orvlet-protocol-v4";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import type { ModelSelectionSource } from "@/v4/composer/V4ComposerToolbar.js";

export interface SessionPaneHandleOnlineModelTransitionInput {
  effectiveSessionId: string | null;
  focused: boolean;
  provider: unknown;
  sessionId: string | null;
  showModelChangeNotice: (sourceModel: ModelSelectionSource | null, targetModel: ModelSelectionSource) => void;
  workspaceIdentity?: string;
  workspaceKey: string;
  workspacePath: string;
}

export function useSessionPaneHandleOnlineModelTransition({
  effectiveSessionId,
  focused,
  provider,
  sessionId,
  showModelChangeNotice,
  workspaceIdentity,
  workspaceKey,
  workspacePath,
}: SessionPaneHandleOnlineModelTransitionInput) {
  const handleOnlineModelTransition = useCallback(
    (
      subscribedSessionId: string,
      _store: SessionLease["store"],
      transition: SessionModelTransition,
    ) => {
      if (!focused || subscribedSessionId !== effectiveSessionId) return;
      // Bug Cause: Automatic fallback The suggestions and preferences to promote past by online Events and arbitration
      // snapshot Differences are driven, recovery/History projections may silently change the next draft. now both are only
      // consumption store has been deliveryKind The same afterward realtime online The incident.
      showModelChangeNotice(transition.from, transition.to);
    },
    [
      effectiveSessionId,
      focused,
      provider,
      sessionId,
      showModelChangeNotice,
      workspaceIdentity,
      workspaceKey,
      workspacePath,
    ],
  );
  return { handleOnlineModelTransition };
}
