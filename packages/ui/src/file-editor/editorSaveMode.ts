// Auto save versus manual save in the file pane (specs/file-editor.md, "Auto save and manual
// save", row 1913). Pure decisions; FileEditor owns the draft and calls the Host.

/** Idle time after the last edit before Auto save writes the draft. */
export const AUTO_SAVE_DELAY_MS = 1_000;

export interface AutoSaveInput {
  autoSave: boolean;
  dirty: boolean;
  loading: boolean;
  saving: boolean;
  /** A conflict prompt is open: nothing is written until the user chooses. */
  conflict: boolean;
  /** Agent hunks are under review or the draft is being co-edited: the user decides when to save. */
  held: boolean;
}

export function shouldAutoSave(input: AutoSaveInput): boolean {
  return input.autoSave && input.dirty && !input.loading && !input.saving && !input.conflict && !input.held;
}

/** Auto save tries a given draft text (and target line ending) on a given disk version once; a failed try is not repeated. */
export function autoSaveAttemptKey(draft: { text: string; lineEnding?: string; version: { sha256: string } }): string {
  return `${draft.version.sha256}:${draft.lineEnding ?? "lf"}:${draft.text.length}:${hashText(draft.text)}`;
}

function hashText(text: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return hash >>> 0;
}

export interface SaveModeLabels {
  /** Toolbar actions shown beside the state chip. */
  toolbar: Array<"save" | "cancel">;
  /** Choices in the changed-on-disk prompt. */
  conflict: Array<"reload" | "compare" | "override" | "discard" | "keep">;
}

/**
 * Auto save on (the default): Save stays as a shortcut button and the prompt keeps its Reload,
 * Compare, Overwrite and Cancel choices. Auto save off: the pane shows Save and Cancel, and a file
 * that changed on disk offers Override or Discard (plus Compare) instead of silently overwriting.
 */
export function saveModeLabels(autoSave: boolean): SaveModeLabels {
  return autoSave
    ? { toolbar: ["save"], conflict: ["reload", "compare", "override", "keep"] }
    : { toolbar: ["save", "cancel"], conflict: ["compare", "override", "discard"] };
}
