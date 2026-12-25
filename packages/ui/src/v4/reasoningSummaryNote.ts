// Reasoning summary note flag for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only compares
// the transcript view; no pane state is written.
export interface ReasoningSummaryNoteInput {
  transcriptView: string;
}

export function resolveReasoningSummaryNote({ transcriptView }: ReasoningSummaryNoteInput) {
  const reasoningSummaryNote = transcriptView === "thinking";
  return { reasoningSummaryNote };
}
