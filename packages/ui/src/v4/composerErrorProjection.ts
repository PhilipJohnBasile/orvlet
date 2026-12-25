// Composer-error projection for SessionPane (extracted from
// SessionPane.tsx, row 3494). Pure: only reshapes the snapshot's
// last error; no pane state is written.
import type { SessionErrorInfo } from "@orvlet/shared/orvlet-protocol-v4";
import { createSessionErrorKey, toComposerUiError } from "@/v4/sessionPaneHelpers.js";

export interface ComposerErrorProjectionInput {
  snapshot: {
    sessionId?: string | null;
    control: { lastError?: SessionErrorInfo | null };
  } | null | undefined;
  sessionId: string | null;
  dismissedErrorKeys: readonly string[];
}

export function resolveComposerErrorProjection({
  snapshot,
  sessionId,
  dismissedErrorKeys,
}: ComposerErrorProjectionInput) {
  const controlLastError = snapshot?.control.lastError ?? null;
  const controlLastErrorKey = controlLastError
    ? createSessionErrorKey(snapshot?.sessionId ?? sessionId, controlLastError)
    : null;
  const projectedComposerError =
    controlLastError && controlLastErrorKey && !dismissedErrorKeys.includes(controlLastErrorKey)
      ? toComposerUiError(snapshot?.sessionId ?? sessionId, controlLastError)
      : null;
  return { controlLastError, controlLastErrorKey, projectedComposerError };
}
