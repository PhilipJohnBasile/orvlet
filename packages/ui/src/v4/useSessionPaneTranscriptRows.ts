// Transcript-rows projection for SessionPane (extracted from
// SessionPane.tsx, row 3494). The memo only filters the current timeline
// window rows for the transcript view; no pane state is written.
import { useMemo } from "react";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import {
  filterRowsForHideToolCalls,
  type TranscriptView,
} from "@/v4/transcriptViews.js";

export interface SessionPaneTranscriptRowsInput {
  filterTranscriptViewRows: (
    rows: readonly ConversationRow[],
    view: TranscriptView,
  ) => readonly ConversationRow[];
  hideToolCalls: boolean;
  timelineWindowRows: readonly ConversationRow[] | undefined;
  transcriptView: TranscriptView;
}

export function useSessionPaneTranscriptRows({
  filterTranscriptViewRows,
  hideToolCalls,
  timelineWindowRows,
  transcriptView,
}: SessionPaneTranscriptRowsInput) {
  const transcriptRows = useMemo(
    () =>
      filterRowsForHideToolCalls(
        filterTranscriptViewRows(timelineWindowRows ?? [], transcriptView),
        hideToolCalls,
      ),
    [filterTranscriptViewRows, hideToolCalls, timelineWindowRows, transcriptView],
  );
  return { transcriptRows };
}
