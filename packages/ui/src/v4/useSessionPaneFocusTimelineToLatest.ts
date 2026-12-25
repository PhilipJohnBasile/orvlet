// Focus-timeline-to-latest for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only invokes the timeline scroll-to-bottom ref;
// no pane state is written.
import { useCallback } from "react";

export interface SessionPaneFocusTimelineToLatestInput {
  timelineScrollToBottomRef: { current: (() => void) | null };
}

export function useSessionPaneFocusTimelineToLatest({
  timelineScrollToBottomRef,
}: SessionPaneFocusTimelineToLatestInput) {
  const focusTimelineToLatest = useCallback(() => {
    timelineScrollToBottomRef.current?.();
  }, []);
  return { focusTimelineToLatest };
}
