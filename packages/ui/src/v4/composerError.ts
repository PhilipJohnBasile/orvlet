// Composer error for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only picks
// the first present error; no pane state is written.
import type { OrvletUiError } from "@/lib/orvletUiError.js";

export interface ComposerErrorInput {
  draftModelReadinessError: OrvletUiError | null | undefined;
  sendSubmissionError: OrvletUiError | null | undefined;
  projectedComposerError: OrvletUiError | null | undefined;
}

export function resolveComposerError({ draftModelReadinessError, sendSubmissionError, projectedComposerError }: ComposerErrorInput) {
  const composerError = draftModelReadinessError ?? sendSubmissionError ?? projectedComposerError;
  return { composerError };
}
