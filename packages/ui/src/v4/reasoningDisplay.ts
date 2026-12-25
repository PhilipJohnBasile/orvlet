// Reasoning display (specs/transcript-views.md, "Reasoning display"): expanded, collapsed or hidden,
// a setting plus a per-task override. Pure helpers plus the per-task localStorage entry; rendering
// only, never what is stored or sent to the model.
import type { TranscriptView } from "@/v4/transcriptViews.js";
import type { TranscriptViewStorage } from "@/v4/transcriptViews.js";

export type ReasoningDisplay = "expanded" | "collapsed" | "hidden";

export const REASONING_DISPLAYS: readonly ReasoningDisplay[] = ["expanded", "collapsed", "hidden"];
export const REASONING_DISPLAY_STORAGE_KEY = "orvlet.reasoningDisplay.v1";
export const REASONING_DISPLAY_STORAGE_MAX_ENTRIES = 200;

export function isReasoningDisplay(value: unknown): value is ReasoningDisplay {
  return value === "expanded" || value === "collapsed" || value === "hidden";
}

/**
 * The setting: `reasoningDisplay` when valid; otherwise the former "Show reasoning" switch decides
 * (on or absent → collapsed, off → hidden).
 */
export function resolveReasoningDisplaySetting(settings: {
  reasoningDisplay?: unknown;
  messageStreamShowReasoning?: boolean;
} | null | undefined): ReasoningDisplay {
  if (isReasoningDisplay(settings?.reasoningDisplay)) return settings.reasoningDisplay;
  return settings?.messageStreamShowReasoning === false ? "hidden" : "collapsed";
}

/** The settings patch for a new display; the legacy switch follows so older builds agree. */
export function reasoningDisplaySettingsPatch(display: ReasoningDisplay): {
  reasoningDisplay: ReasoningDisplay;
  messageStreamShowReasoning: boolean;
} {
  return { reasoningDisplay: display, messageStreamShowReasoning: display !== "hidden" };
}

/**
 * What a transcript view shows: Thinking always expands every block; Verbose shows every block
 * (open only when the display is Expanded); Normal and Summary follow the display (Summary filters
 * reasoning rows out anyway).
 */
export function effectiveReasoningDisplay(
  view: TranscriptView,
  display: ReasoningDisplay,
): ReasoningDisplay {
  if (view === "thinking") return "expanded";
  if (view === "verbose") return display === "expanded" ? "expanded" : "collapsed";
  return display;
}

type StoredDisplays = Array<[string, ReasoningDisplay]>;

function entryKey(workspaceKey: string, taskId: string): string {
  return `${workspaceKey}\u0000${taskId}`;
}

function readEntries(storage: TranscriptViewStorage | undefined): StoredDisplays {
  if (!storage) return [];
  try {
    const parsed = JSON.parse(storage.getItem(REASONING_DISPLAY_STORAGE_KEY) ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is [string, ReasoningDisplay] =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        isReasoningDisplay(entry[1]),
    );
  } catch {
    return [];
  }
}

export function readStoredReasoningDisplay(
  storage: TranscriptViewStorage | undefined,
  workspaceKey: string,
  taskId: string,
): ReasoningDisplay | undefined {
  const key = entryKey(workspaceKey, taskId);
  return readEntries(storage).find(([candidate]) => candidate === key)?.[1];
}

/**
 * Stores a task's display; null ("Use default") removes the entry. Newest entries are kept last and
 * the oldest dropped past the cap. Returns false when storage refused the write.
 */
export function writeStoredReasoningDisplay(
  storage: TranscriptViewStorage | undefined,
  workspaceKey: string,
  taskId: string,
  display: ReasoningDisplay | null,
): boolean {
  if (!storage) return false;
  const key = entryKey(workspaceKey, taskId);
  const entries = readEntries(storage).filter(([candidate]) => candidate !== key);
  if (display) entries.push([key, display]);
  try {
    storage.setItem(
      REASONING_DISPLAY_STORAGE_KEY,
      JSON.stringify(entries.slice(-REASONING_DISPLAY_STORAGE_MAX_ENTRIES)),
    );
    return true;
  } catch {
    return false;
  }
}
