// Transcript verbose flag for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only compares
// the transcript view; no pane state is written.
export interface TranscriptVerboseInput {
  transcriptView: string;
}

export function resolveTranscriptVerbose({ transcriptView }: TranscriptVerboseInput) {
  const transcriptVerbose = transcriptView === "verbose";
  return { transcriptVerbose };
}
