// Size limits of ApplyPatch (specs/patch-and-structural-edit-tools.md, "Limits"). They are checked
// before hooks, permission checks and approvals (the tool's validateInput) and again by the handler
// (for input a PreToolUse hook rewrote), so an oversized patch is refused before any file is read.
import { parsePatch, type PatchOperation } from "./parse.js";

/** Most bytes of `patch_text` (UTF-8). */
export const APPLY_PATCH_MAX_TEXT_BYTES = 2 * 1024 * 1024;
/** Most files a patch may name (added, updated, moved or deleted). */
export const APPLY_PATCH_MAX_FILES = 200;
/** Most hunks in the whole patch. */
export const APPLY_PATCH_MAX_HUNKS = 2_000;

const NARROW = "Split the change into several smaller patches.";

/** Why the patch text is too large, or undefined. */
export function patchTextLimitError(text: string): string | undefined {
  // A string's UTF-8 size is at most three bytes per UTF-16 unit; measure only when it may exceed.
  if (text.length * 3 <= APPLY_PATCH_MAX_TEXT_BYTES) return undefined;
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= APPLY_PATCH_MAX_TEXT_BYTES) return undefined;
  return `The patch is too large (${(bytes / (1024 * 1024)).toFixed(1)} MiB; at most 2 MiB). ${NARROW}`;
}

/** Why the parsed patch names too many files or hunks, or undefined. */
export function patchOperationsLimitError(operations: readonly PatchOperation[]): string | undefined {
  if (operations.length > APPLY_PATCH_MAX_FILES) {
    return `The patch changes ${operations.length} files; at most ${APPLY_PATCH_MAX_FILES} files are allowed in one patch. ${NARROW}`;
  }
  const hunks = operations.reduce((total, operation) => total + (operation.type === "update" ? operation.hunks.length : 0), 0);
  if (hunks > APPLY_PATCH_MAX_HUNKS) {
    return `The patch has ${hunks} hunks; at most ${APPLY_PATCH_MAX_HUNKS} hunks are allowed in one patch. ${NARROW}`;
  }
  return undefined;
}

/**
 * The early check of the tool input: the size, then (when the patch parses) the file and hunk
 * counts. A patch that does not parse is left to the handler, which reports the syntax error.
 */
export function applyPatchInputLimitError(input: unknown): string | undefined {
  const text =
    typeof input === "object" && input !== null && typeof (input as { patch_text?: unknown }).patch_text === "string"
      ? (input as { patch_text: string }).patch_text
      : undefined;
  if (text === undefined) return undefined;
  const size = patchTextLimitError(text);
  if (size) return size;
  let operations: PatchOperation[];
  try {
    operations = parsePatch(text);
  } catch {
    return undefined;
  }
  return patchOperationsLimitError(operations);
}
