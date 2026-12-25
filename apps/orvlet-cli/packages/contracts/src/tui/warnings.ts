// Persisted warnings-viewer state (specs/tui-warnings-viewer.md): what "keep" protects across a TUI
// restart, and which warnings were already dismissed. Stored beside the TUI preferences, never in
// the transcript. Pure constants and types shared by the CLI (file owner) and the TUI (screen owner).

export const TUI_WARNINGS_KEPT_LIMIT = 100;
export const TUI_WARNINGS_DISMISSED_LIMIT = 500;

/** One kept warning: the display text the viewer needs, never a model request or its body. */
export interface TuiStoredWarning {
  id: string;
  severity: "info" | "warning";
  summary: string;
  detail: string;
}

export interface TuiWarningsState {
  /** Kept warnings, oldest first. */
  kept: readonly TuiStoredWarning[];
  /** Event ids the user dismissed, so replaying the same session does not re-add them. */
  dismissed: readonly string[];
}

export const EMPTY_TUI_WARNINGS_STATE: TuiWarningsState = { kept: [], dismissed: [] };
