/**
 * Temporary chat lifecycle in the renderer (specs/temporary-chat.md):
 * - leaving a temporary chat (another task, New Task, the Discard button) asks for confirmation first;
 * - once no workspace shows it any more it is discarded: the agent purges it;
 * - Main learns how many temporary chats this window holds, for the quit confirmation.
 */
import { useEffect } from "react";
import type { IPlatformService } from "@orvlet/shared";
import { logger } from "@/logger.js";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import { reconcileTemporaryChats, useTemporaryChatStore } from "@/store/temporaryChatStore.js";
import { clearV4ComposerDraft } from "@/v4/composer/composerDraftStore.js";

type Intl = { formatMessage: (descriptor: { id: string }) => string };

function activeTaskIdFor(workspacePath: string, workspaceIdentity?: string): string | null {
  return useOrvletSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
    .activeTaskId;
}

/** The temporary chat shown as the active task of a workspace, if any. */
export function activeTemporaryChatId(workspacePath: string, workspaceIdentity?: string): string | null {
  const activeTaskId = activeTaskIdFor(workspacePath, workspaceIdentity);
  return activeTaskId && useTemporaryChatStore.getState().sessions[activeTaskId] ? activeTaskId : null;
}

/**
 * Runs `proceed` right away unless it would leave the workspace's open temporary chat; then asks first.
 * Returns whether `proceed` ran (or will run after confirmation).
 */
export function confirmLeavingTemporaryChat(
  intl: Intl,
  target: { workspacePath: string; workspaceIdentity?: string; taskId?: string | null },
  proceed: () => void,
): void {
  const temporaryId = activeTemporaryChatId(target.workspacePath, target.workspaceIdentity);
  if (!temporaryId || target.taskId === temporaryId) {
    proceed();
    return;
  }
  void useConfirmDialogStore
    .getState()
    .requestConfirmation({
      title: intl.formatMessage({ id: "temporaryChat.leaveTitle" }),
      description: intl.formatMessage({ id: "temporaryChat.leaveDescription" }),
      confirmLabel: intl.formatMessage({ id: "temporaryChat.discard" }),
      cancelLabel: intl.formatMessage({ id: "temporaryChat.keep" }),
      confirmVariant: "destructive",
      testId: "temporary-chat-leave-confirm",
    })
    .then((confirmed) => {
      if (confirmed) proceed();
    });
}

/** Discards temporary chats no workspace shows any more; reports the count to Main. */
export function useTemporaryChatLifecycle(
  platform: Pick<IPlatformService, "setTemporaryChatCount" | "setTemporaryChatSessions"> | null | undefined,
): void {
  useEffect(() => {
    const reconcile = () => {
      const { sessions, removeSession, markShown } = useTemporaryChatStore.getState();
      const { show, discard } = reconcileTemporaryChats(sessions, (session) =>
        activeTaskIdFor(session.workspacePath, session.workspaceIdentity),
      );
      for (const sessionId of show) markShown(sessionId);
      for (const session of discard) {
        removeSession(session.sessionId);
        // The composer keeps unsent text per session in local storage; a temporary chat leaves none.
        clearV4ComposerDraft(session.workspacePath, session.workspaceIdentity, session.sessionId);
        void session.discard().catch((error: unknown) => {
          // The agent also purges its temporary chats when it shuts down and on its next start.
          logger.warn("[temporary-chat] discard failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    };
    const unsubscribeSessions = useOrvletSessionStore.subscribe(reconcile);
    const unsubscribeTemporary = useTemporaryChatStore.subscribe((state, previous) => {
      if (state.sessions === previous.sessions) return;
      platform?.setTemporaryChatCount?.(Object.keys(state.sessions).length);
      // Their browser tabs are private: browser memory never records them (specs/browser-memory.md).
      platform?.setTemporaryChatSessions?.(Object.keys(state.sessions));
      reconcile();
    });
    return () => {
      unsubscribeSessions();
      unsubscribeTemporary();
    };
  }, [platform]);
}
