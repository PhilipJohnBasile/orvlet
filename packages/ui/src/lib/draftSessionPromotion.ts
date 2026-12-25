// The task pane announces, inside this renderer, that the first foreground message turned the
// new-task draft into a task, so the side pane can move the draft's tabs to it
// (specs/browser-use.md, "Side pane tabs opened before the task exists").

const DRAFT_SESSION_PROMOTED_EVENT = "orvlet:draft-session-promoted";

export interface DraftSessionPromotion {
  /** `workspaceIdentity?.trim() || workspacePath` of the pane that sent the message. */
  workspaceKey: string;
  sessionId: string;
}

export function announceDraftSessionPromoted(promotion: DraftSessionPromotion): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(DRAFT_SESSION_PROMOTED_EVENT, { detail: promotion }));
}

export function addDraftSessionPromotedListener(
  listener: (promotion: DraftSessionPromotion) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as Partial<DraftSessionPromotion> | null;
    if (!detail || typeof detail.workspaceKey !== "string" || typeof detail.sessionId !== "string") return;
    if (!detail.workspaceKey || !detail.sessionId) return;
    listener({ workspaceKey: detail.workspaceKey, sessionId: detail.sessionId });
  };
  window.addEventListener(DRAFT_SESSION_PROMOTED_EVENT, handler);
  return () => window.removeEventListener(DRAFT_SESSION_PROMOTED_EVENT, handler);
}
