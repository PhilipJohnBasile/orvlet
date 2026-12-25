// Align-transcript file binding for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only binds the
// platform method; no pane state is written.
export interface AlignTranscriptFileInput<TFn> {
  platform: { alignTranscriptFile?: TFn } | null | undefined;
}

export function resolveAlignTranscriptFile<TFn extends Function>({ platform }: AlignTranscriptFileInput<TFn>) {
  const alignTranscriptFile = platform?.alignTranscriptFile?.bind(platform);
  return { alignTranscriptFile };
}
