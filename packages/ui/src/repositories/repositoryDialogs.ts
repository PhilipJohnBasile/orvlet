/**
 * Pure helpers of the Clone repository and Find repositories dialogs
 * (specs/repository-clone-and-discovery.md).
 */
import { validateCloneUrl, type ClonePhase } from "@orvlet/shared";

const LAST_CLONE_PARENT_KEY = "orvlet-clone-parent";
const LAST_SEARCH_FOLDERS_KEY = "orvlet-repository-search-folders";

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readLastCloneParent(): string | null {
  try {
    return storage()?.getItem(LAST_CLONE_PARENT_KEY) || null;
  } catch {
    return null;
  }
}

export function rememberCloneParent(path: string): void {
  try {
    storage()?.setItem(LAST_CLONE_PARENT_KEY, path);
  } catch {
    // A convenience only.
  }
}

export function readLastSearchFolders(): string[] {
  try {
    const raw = storage()?.getItem(LAST_SEARCH_FOLDERS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string").slice(0, 20) : [];
  } catch {
    return [];
  }
}

export function rememberSearchFolders(folders: readonly string[]): void {
  try {
    storage()?.setItem(LAST_SEARCH_FOLDERS_KEY, JSON.stringify(folders.slice(0, 20)));
  } catch {
    // A convenience only.
  }
}

export function joinDestination(parent: string, name: string): string {
  const trimmedParent = parent.replace(/\/+$/, "");
  return `${trimmedParent || ""}/${name.trim()}`;
}

export type CloneFormCheck =
  | { canClone: true; hint: string | null; suggestedName: string | null }
  | { canClone: false; hint: string | null; suggestedName: string | null };

/**
 * The dialog's own check. The Host validates again and is authoritative; an absolute local path is
 * passed through so the Host can explain (or, in the test-only mode, accept) it.
 */
export function checkCloneForm(url: string, parent: string | null, name: string): CloneFormCheck {
  const trimmed = url.trim();
  if (!trimmed) return { canClone: false, hint: null, suggestedName: null };
  const validation = validateCloneUrl(trimmed);
  const suggestedName = validation.ok
    ? validation.repositoryName
    : trimmed.startsWith("/")
      ? (trimmed.replace(/\/+$/, "").split("/").pop() ?? "").replace(/\.git$/i, "") || null
      : null;
  if (!validation.ok && !trimmed.startsWith("/")) return { canClone: false, hint: validation.reason, suggestedName };
  if (!parent) return { canClone: false, hint: "Choose where to put the repository.", suggestedName };
  const folderName = name.trim();
  if (!folderName || folderName === "." || folderName === ".." || folderName.includes("/") || folderName.startsWith("-")) {
    return { canClone: false, hint: "Enter a folder name without “/”.", suggestedName };
  }
  return { canClone: true, hint: null, suggestedName };
}

const PHASE_LABELS: Record<ClonePhase, string> = {
  starting: "Starting",
  counting: "Counting objects",
  compressing: "Compressing objects",
  receiving: "Receiving objects",
  resolving: "Resolving deltas",
  "checking-out": "Checking out files",
  done: "Done",
};

export function formatClonePhase(phase: ClonePhase, percent: number | null): string {
  const label = PHASE_LABELS[phase];
  return percent === null || phase === "done" ? label : `${label} ${percent}%`;
}

/** Overall progress for the bar: receiving dominates, then resolving and checkout. */
export function overallCloneProgress(phase: ClonePhase, percent: number | null): number {
  const within = (percent ?? 0) / 100;
  switch (phase) {
    case "starting":
      return 0;
    case "counting":
    case "compressing":
      return 5 * within;
    case "receiving":
      return 5 + 70 * within;
    case "resolving":
      return 75 + 15 * within;
    case "checking-out":
      return 90 + 10 * within;
    case "done":
      return 100;
  }
}

export function formatRelativeTime(timeMs: number, nowMs: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((nowMs - timeMs) / 1000));
  if (seconds < 60) return "just now";
  const units: Array<[number, string]> = [
    [60 * 60 * 24 * 365, "year"],
    [60 * 60 * 24 * 30, "month"],
    [60 * 60 * 24 * 7, "week"],
    [60 * 60 * 24, "day"],
    [60 * 60, "hour"],
    [60, "minute"],
  ];
  for (const [size, unit] of units) {
    if (seconds >= size) {
      const count = Math.floor(seconds / size);
      return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
    }
  }
  return "just now";
}
