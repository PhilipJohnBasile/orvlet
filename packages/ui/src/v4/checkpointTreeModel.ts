// Pure helpers of the checkpoint tree dialog (specs/checkpoints.md): labels, keyboard navigation and
// mode choice. No React, so they are unit-tested directly.
import type {
  CheckpointExternalEditChoice,
  CheckpointRestoreMode,
  CheckpointRestorePreview,
  CheckpointTreeFile,
  CheckpointTreeItem,
} from "@orvlet/shared/orvlet-protocol-v4";

export type FormatMessage = (id: string, values?: Record<string, string | number>) => string;

export interface CheckpointRestoreRequest {
  checkpointId: string;
  mode: CheckpointRestoreMode;
  externalEdits?: CheckpointExternalEditChoice;
}

export type LoadState<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; value: T }
  | { status: "error"; message: string };

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Unified-diff lines (hunk headers included) of one preview file. */
export function hunkLines(file: CheckpointRestorePreview["files"][number]): string[] {
  return file.hunks.flatMap((hunk) => [
    `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
    ...hunk.lines,
  ]);
}

export const CHECKPOINT_RESTORE_MODE_ORDER: readonly CheckpointRestoreMode[] = [
  "both",
  "files",
  "conversation",
];

export function fileCountLabel(files: readonly CheckpointTreeFile[], format: FormatMessage): string {
  if (files.length === 0) return format("checkpoints.files.none");
  return files.length === 1
    ? format("checkpoints.files.one")
    : format("checkpoints.files.other", { count: files.length });
}

export function branchSummary(
  item: Extract<CheckpointTreeItem, { kind: "branch" }>,
  format: FormatMessage,
): string {
  if (item.redoOf) return format("checkpoints.branch.beforeRedo");
  const indexes = item.undoneTurns.map((turn) => turn.turnIndex);
  if (indexes.length === 0) return format("checkpoints.branch.filesOnly");
  const from = Math.min(...indexes);
  const to = Math.max(...indexes);
  return from === to
    ? format("checkpoints.branch.turn", { from })
    : format("checkpoints.branch.turns", { from, to });
}

export function formatCheckpointTime(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** Visible title of a list entry. */
export function checkpointItemTitle(item: CheckpointTreeItem, format: FormatMessage): string {
  switch (item.kind) {
    case "start":
      return format("checkpoints.item.start");
    case "turn":
      return format(item.latest ? "checkpoints.item.turnCurrent" : "checkpoints.item.turn", {
        index: item.turnIndex,
      });
    case "step":
      return format("checkpoints.item.step", { index: item.stepIndex });
    case "branch":
      return format("checkpoints.item.branch");
    case "fork":
      return format("checkpoints.item.fork");
    case "compaction":
      return format("checkpoints.item.compaction");
  }
}

/** "Automatic, 42,000 → 6,000 tokens" for a compaction entry. */
export function compactionSummary(
  item: Extract<CheckpointTreeItem, { kind: "compaction" }>,
  format: FormatMessage,
): string {
  const origin = format(item.automatic ? "checkpoints.compaction.automatic" : "checkpoints.compaction.manual");
  if (item.tokensBefore === undefined) return origin;
  const before = item.tokensBefore.toLocaleString("en-US");
  return item.tokensAfter === undefined
    ? format("checkpoints.compaction.sizeBefore", { origin, before })
    : format("checkpoints.compaction.size", { origin, before, after: item.tokensAfter.toLocaleString("en-US") });
}

/** Secondary line of a list entry. */
export function checkpointItemSubtitle(item: CheckpointTreeItem, format: FormatMessage): string {
  switch (item.kind) {
    case "start":
      return format("checkpoints.detail.start");
    case "turn":
      return item.preview || format("checkpoints.item.noPrompt");
    case "step":
      return item.toolNames.join(", ");
    case "branch":
      return `${branchSummary(item, format)} · ${format("checkpoints.branch.restoredAt", {
        time: formatCheckpointTime(item.restoredAt),
      })}`;
    case "fork":
      return item.title;
    case "compaction":
      return `${compactionSummary(item, format)} · ${formatCheckpointTime(item.createdAt)}`;
  }
}

/** Accessible name of a list entry (VoiceOver reads it as the option label). */
export function checkpointItemAccessibleLabel(
  item: CheckpointTreeItem,
  format: FormatMessage,
): string {
  switch (item.kind) {
    case "start":
      return format("checkpoints.a11y.start");
    case "turn":
      return format("checkpoints.a11y.turn", {
        index: item.turnIndex,
        preview: item.preview || format("checkpoints.item.noPrompt"),
        files: fileCountLabel(item.files, format),
      });
    case "step":
      return format("checkpoints.a11y.step", {
        turn: item.turnIndex,
        index: item.stepIndex,
        tools: item.toolNames.join(", "),
        files: fileCountLabel(item.files, format),
      });
    case "branch":
      return format("checkpoints.a11y.branch", {
        summary: branchSummary(item, format),
        time: formatCheckpointTime(item.restoredAt),
      });
    case "fork":
      return format("checkpoints.a11y.fork", {
        title: item.title,
        time: formatCheckpointTime(item.createdAt),
      });
    case "compaction":
      return format("checkpoints.a11y.compaction", {
        summary: compactionSummary(item, format),
        time: formatCheckpointTime(item.createdAt),
      });
  }
}

/** Keyboard navigation inside the listbox; `null` when the key is not a navigation key. */
export function nextCheckpointIndex(current: number, key: string, length: number): number | null {
  if (length === 0) return null;
  switch (key) {
    case "ArrowDown":
      return Math.min(length - 1, current + 1);
    case "ArrowUp":
      return Math.max(0, current - 1);
    case "Home":
      return 0;
    case "End":
      return length - 1;
    case "PageDown":
      return Math.min(length - 1, current + 10);
    case "PageUp":
      return Math.max(0, current - 10);
    default:
      return null;
  }
}

export function isRestorableItem(item: CheckpointTreeItem): boolean {
  return item.kind !== "fork";
}

/** Keeps the chosen mode when it is still available, otherwise the first available one. */
export function chooseRestoreMode(
  preview: Pick<CheckpointRestorePreview, "modes">,
  preferred: CheckpointRestoreMode | null,
): CheckpointRestoreMode | null {
  if (preferred && preview.modes[preferred].available) return preferred;
  return CHECKPOINT_RESTORE_MODE_ORDER.find((mode) => preview.modes[mode].available) ?? null;
}

/** Index to focus when the list opens: the current turn, or the newest entry. */
export function initialCheckpointIndex(items: readonly CheckpointTreeItem[]): number {
  const current = items.findIndex((item) => item.kind === "turn" && item.latest);
  return current >= 0 ? current : Math.max(0, items.length - 1);
}
