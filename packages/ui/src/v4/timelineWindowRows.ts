// Timeline window rows for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only unwraps
// the timeline snapshot window; no pane state is written.
export interface TimelineWindowRowsInput<TWindow> {
  timelineSnapshot: { rows: { window: TWindow } } | null | undefined;
}

export function resolveTimelineWindowRows<TWindow>({ timelineSnapshot }: TimelineWindowRowsInput<TWindow>) {
  const timelineWindowRows = timelineSnapshot?.rows.window;
  return { timelineWindowRows };
}
