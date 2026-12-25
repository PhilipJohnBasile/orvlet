// Refuses Edit calls that would delete most of a file (specs/patch-and-structural-edit-tools.md, row 2364).

/** Files shorter than this many lines are never guarded: small files are cheap to restore. */
export const MASS_DELETION_MIN_LINES = 20;
/** An edit that removes at least this share of the file's lines is refused. */
export const MASS_DELETION_SHARE = 0.5;

function lineCount(text: string): number {
  if (text.length === 0) return 0;
  const lines = text.split("\n").length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

/** Returns a model-facing refusal message when `next` drops most of `original`'s lines, else undefined. */
export function massDeletionRefusal(original: string, next: string): string | undefined {
  const before = lineCount(original);
  if (before < MASS_DELETION_MIN_LINES) return undefined;
  const removed = before - lineCount(next);
  if (removed < before * MASS_DELETION_SHARE) return undefined;
  return (
    `This edit would remove ${removed} of ${before} lines (${Math.round((removed / before) * 100)}%) of the file, so it was not applied. ` +
    "If the whole file really should shrink, rewrite it with the Write tool or split the change into smaller edits."
  );
}
