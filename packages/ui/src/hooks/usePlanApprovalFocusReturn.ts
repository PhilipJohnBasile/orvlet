import { useLayoutEffect, type RefObject } from "react";
import { TID_V4_COMPOSER_INPUT, TID_V4_SESSION_PANE } from "@orvlet/shared";

const PANE = `[data-session-id][data-testid^="${TID_V4_SESSION_PANE}-"]`;
const COMPOSER = `[data-testid="${TID_V4_COMPOSER_INPUT}"]`;

/** An inline plan can disappear from the transcript before the docked composer becomes visible. */
export function usePlanApprovalFocusReturn(ref: RefObject<HTMLElement | null>, isPlan: boolean) {
  useLayoutEffect(() => {
    const card = ref.current;
    const pane = card?.closest<HTMLElement>(PANE);
    const session = pane?.dataset.sessionId;
    const view = card?.ownerDocument.defaultView;
    if (!isPlan || !card || !pane || !session || !view) return;
    const doc = card.ownerDocument;
    return () => {
      // Layout cleanup runs while we can still identify the focused control.
      if (!card.contains(doc.activeElement)) return;
      view.requestAnimationFrame(() => {
        if (card.isConnected || !pane.isConnected || pane.dataset.sessionId !== session) return;
        if (doc.activeElement && doc.activeElement !== doc.body) return;
        if (pane.querySelector('[data-elicitation-dialog-card], [data-testid="permission-panel"]')) return;
        const input = pane.querySelector<HTMLElement>(COMPOSER);
        if (input?.closest(PANE) === pane) input.focus({ preventScroll: true });
      });
    };
  }, [ref, isPlan]);
}
