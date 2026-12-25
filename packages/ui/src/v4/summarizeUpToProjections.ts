// Summarize-up-to running / first-loaded-user-row projections for
// SessionPane (extracted from SessionPane.tsx, row 3494). Pure:
// only reshapes the snapshot; no pane state is written.
export interface SummarizeUpToProjectionsInput {
  snapshot: {
    control: { phase?: string };
    rows: {
      firstRowId?: number | null;
      window: ReadonlyArray<{ rowId: number; kind: string; origin?: string }>;
    };
  } | null | undefined;
}

export function resolveSummarizeUpToProjections({ snapshot }: SummarizeUpToProjectionsInput) {
  const summarizeUpToRunning = snapshot?.control.phase === "running";
  const firstLoadedUserRowId =
    snapshot && snapshot.rows.window[0]?.rowId === snapshot.rows.firstRowId
      ? snapshot.rows.window.find((row) => row.kind === "userInput" && row.origin === "realUser")?.rowId
      : undefined;
  return { summarizeUpToRunning, firstLoadedUserRowId };
}
