// The transcript search bar and its scroll effect (specs/tui.md, "Transcript search, copy on select
// and paste"). The TUI owns this state; nothing is persisted.
import React from "react";
import { palette } from "./app-model.js";
import { currentMatchIndex, transcriptMessageId, type TranscriptSearchController } from "./app-transcript-search.js";
import { activeTuiFrameStyle } from "./theme/index.js";

const h = React.createElement as (
  type: React.ElementType | string,
  props?: Record<string, unknown> | null,
  ...children: React.ReactNode[]
) => React.ReactElement;

type ScrollableTranscript = { scrollChildIntoView?: (childId: string) => void };

/** Scrolls the transcript to the current match whenever it changes. */
export function useScrollToSearchMatch(search: TranscriptSearchController | undefined): React.MutableRefObject<ScrollableTranscript | null> {
  const scrollRef = React.useRef<ScrollableTranscript | null>(null);
  const row = search?.currentRow;
  React.useEffect(() => {
    if (row === undefined) return;
    scrollRef.current?.scrollChildIntoView?.(transcriptMessageId(row));
  }, [row]);
  return scrollRef;
}

export function transcriptSearchSummary(search: TranscriptSearchController): string {
  const state = search.state;
  if (!state) return "";
  if (!state.query.trim()) return "Type to search the transcript";
  const count = search.matches.length;
  if (count === 0) return "No matches";
  // Matches are counted from the newest (1 = the latest row that matches).
  const index = currentMatchIndex(state, count) ?? 0;
  return `${count - index} of ${count}`;
}

export function TranscriptSearchBar({ search }: { search: TranscriptSearchController }): React.ReactElement | null {
  if (!search.state) return null;
  return h(
    "box",
    {
      title: " Search transcript ",
      style: {
        border: true,
        ...activeTuiFrameStyle(),
        borderColor: palette.accent,
        flexDirection: "column",
        flexShrink: 0,
        minHeight: 4,
        paddingLeft: 1,
        paddingRight: 1,
      },
    },
    h("text", { style: { fg: palette.text } }, `/ ${search.state.query}▏  ${transcriptSearchSummary(search)}`),
    h("text", { style: { fg: palette.muted } }, "Enter or Up: older · Shift+Enter or Down: newer · Esc closes"),
  );
}
