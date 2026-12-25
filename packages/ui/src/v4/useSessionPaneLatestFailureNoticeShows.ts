// Latest-failure-notice projection for SessionPane (extracted
// from SessionPane.tsx, row 3494). The memo only reports whether
// the latest turn shows a failure notice; no pane state is
// written.
import { useMemo } from "react";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { latestTurnShowsFailureNotice } from "@/v4/StoppedRunContinueBanner.js";

export interface SessionPaneLatestFailureNoticeShowsInput {
  snapshot: { rows: { window: readonly ConversationRow[] | undefined } } | null | undefined;
}

export function useSessionPaneLatestFailureNoticeShows({
  snapshot,
}: SessionPaneLatestFailureNoticeShowsInput) {
  const latestFailureNoticeShows = useMemo(
    () => latestTurnShowsFailureNotice(snapshot?.rows.window),
    [snapshot?.rows.window],
  );
  return { latestFailureNoticeShows };
}
