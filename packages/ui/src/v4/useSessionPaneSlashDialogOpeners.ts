// Slash-command dialog openers for SessionPane (extracted from SessionPane.tsx, row 3494).
// Each opener only forwards one request to a dialog store; no pane state is written.
import { useCallback } from "react";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { toast } from "@/components/ui/toast.js";
import { useLastModelRequestStore } from "@/store/lastModelRequestStore.js";
import { useProviderRateLimitsStore } from "@/store/providerRateLimitsStore.js";

export interface SessionPaneSlashDialogOpenersInput {
  sessionId: string | null;
  intl: IntlInstance;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
}

export function useSessionPaneSlashDialogOpeners({
  sessionId,
  intl,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
}: SessionPaneSlashDialogOpenersInput) {
  const openLastModelRequest = useCallback(() => {
    if (!sessionId) {
      toast(intl.formatMessage({ id: "chat.slash.app.request.noTask" }));
      return;
    }
    useLastModelRequestStore.getState().open({
      taskId: sessionId,
      workspacePath,
      ...(remoteSessionId ? { remoteSessionId } : {}),
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    });
  }, [intl, sessionId, remoteSessionId, workspaceIdentity, workspacePath]);
  // `/limits` (specs/rate-limits-and-reset.md): the window's dialog host shows the provider rate
  // limits the task's agent saw.
  const openProviderRateLimits = useCallback(() => {
    if (!sessionId) {
      toast(intl.formatMessage({ id: "chat.slash.app.limits.noTask" }));
      return;
    }
    useProviderRateLimitsStore.getState().open({
      taskId: sessionId,
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    });
  }, [intl, sessionId, workspaceIdentity, workspacePath]);
  return {
    openLastModelRequest,
    openProviderRateLimits,
  };
}
