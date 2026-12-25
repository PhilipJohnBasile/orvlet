/**
 * composer autofocus decision logic (pure function, decoupled from React/DOM so it is easy to test).
 *
 * New work (startDraft increments draftFocusVersion) / session toggle (sessionId→scope change) / mount
 * Each requests returning the cursor to the input box, but whether focus actually happens depends on the three cases:
 * - `skip`: not the active (switched-away) pane, autoFocusEnabled=false) or moving viewport
 *   (autofocus will pop up the soft keyboard, which is more disruptive)—do not focus, nor retain the intent.
 * - `defer`: active but composer temporarily read-only (briefly, when switching to a connecting session disabled) — retain the focus intent
 *   stay; once disabled→false it can be edited.
 * - `focus-now`: active and editable — focus immediately.
 */
type ComposerAutoFocusDecision = "focus-now" | "defer" | "skip";

export interface ComposerAutoFocusOptions {
  /** The host (SessionPane.focused): only the focused pane autofocuses. */
  autoFocusEnabled: boolean;
  /** Whether composer is not editable (v4: sessionId is connecting). */
  disabled: boolean;
  /** Moving the text entry viewport. */
  isMobileViewport: boolean;
}

export function resolveComposerAutoFocus({
  autoFocusEnabled,
  disabled,
  isMobileViewport,
}: ComposerAutoFocusOptions): ComposerAutoFocusDecision {
  if (!autoFocusEnabled || isMobileViewport) return "skip";
  if (disabled) return "defer";
  return "focus-now";
}
