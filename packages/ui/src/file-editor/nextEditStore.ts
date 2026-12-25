// The pending next-edit locations of each workspace in this window (specs/next-edit-suggestions.md,
// "Event order and ownership"): the answer of the code map for the last save, which location Tab
// opens next, and the anchor (the file and line where the hint shows and Tab is taken). Renderer
// memory only; keyed by `workspaceIdentity?.trim() || workspacePath`.
import { create } from "zustand";
import type { CodeMapNextEditLocation } from "@orvlet/shared";

export interface NextEditAnchor {
  /** Absolute path of the file whose editor shows the hint. */
  path: string;
  /** 1-based line the cursor must be on. */
  line: number;
}

export interface NextEditEntry {
  /** The save this answer belongs to; an answer for an older save is dropped. */
  token: number;
  symbols: string[];
  locations: CodeMapNextEditLocation[];
  /** Index of the location Tab opens next. */
  next: number;
  anchor: NextEditAnchor;
}

interface NextEditState {
  entries: Record<string, NextEditEntry>;
  /** The newest save token of each workspace. */
  latest: Record<string, number>;
  counter: number;
  /** Takes a token for a new save of the workspace (newer than every earlier one). */
  begin(workspaceKey: string): number;
  /** Stores the locations of save `token` unless a newer save began; empty locations keep the current entry. */
  set(workspaceKey: string, token: number, symbols: string[], locations: CodeMapNextEditLocation[], anchor: NextEditAnchor): boolean;
  /** Returns the pending location, anchors the hint there and moves to the next one (the entry ends after the last). */
  take(workspaceKey: string): CodeMapNextEditLocation | null;
  /** Moves the anchor line (edits above it in the anchor's editor). */
  moveAnchor(workspaceKey: string, path: string, line: number): void;
  clear(workspaceKey: string): void;
  /** Drops every workspace not in `openKeys` (the window's open project tabs). */
  retain(openKeys: ReadonlySet<string>): void;
  /** After `path` was saved or loaded: moves its pending locations to current lines or drops fixed ones. */
  refresh(workspaceKey: string, path: string, text: string): void;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Pure (specs/next-edit-suggestions.md, "Keeping locations current"): each pending location of `path`
 * moves to the closest line that still uses its name as a whole word (the local alias or re-exported
 * name in `usageName` when the code map recorded one, else the symbol) and is not taken by another
 * location; locations with no such line are dropped. Other files' locations are kept as they are.
 */
export function refreshLocations(locations: readonly CodeMapNextEditLocation[], path: string, text: string): CodeMapNextEditLocation[] {
  const lines = text.split(/\r\n?|\n/u);
  const taken = new Set<string>();
  const result: CodeMapNextEditLocation[] = [];
  for (const location of locations) {
    if (location.absolutePath !== path) {
      result.push(location);
      continue;
    }
    const name = location.usageName?.trim() || location.symbol;
    const pattern = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(name)}(?![A-Za-z0-9_$])`, "u");
    let best: number | null = null;
    lines.forEach((line, index) => {
      const number = index + 1;
      if (taken.has(`${name}:${number}`) || !pattern.test(line)) return;
      if (best === null || Math.abs(number - location.line) < Math.abs(best - location.line)) best = number;
    });
    if (best === null) continue;
    const line: number = best;
    taken.add(`${name}:${line}`);
    const match = pattern.exec(lines[line - 1] ?? "");
    const trimmed = (lines[line - 1] ?? "").trim();
    result.push({ ...location, line, column: (match?.index ?? 0) + 1, preview: trimmed.length > 160 ? `${trimmed.slice(0, 159)}…` : trimmed });
  }
  return result;
}

export function nextEditWorkspaceKey(workspacePath: string, workspaceIdentity?: string | null): string {
  return workspaceIdentity?.trim() || workspacePath;
}

function without(entries: Record<string, NextEditEntry>, key: string): Record<string, NextEditEntry> {
  const next = { ...entries };
  delete next[key];
  return next;
}

export const useNextEditStore = create<NextEditState>((set, get) => ({
  entries: {},
  latest: {},
  counter: 0,
  begin(workspaceKey) {
    const token = get().counter + 1;
    set((state) => ({ counter: token, latest: { ...state.latest, [workspaceKey]: token } }));
    return token;
  },
  set(workspaceKey, token, symbols, locations, anchor) {
    if (get().latest[workspaceKey] !== token || locations.length === 0) return false;
    set((state) => ({ entries: { ...state.entries, [workspaceKey]: { token, symbols, locations, next: 0, anchor } } }));
    return true;
  },
  take(workspaceKey) {
    const entry = get().entries[workspaceKey];
    const location = entry?.locations[entry.next] ?? null;
    if (!entry || !location) return null;
    set((state) => ({
      entries:
        entry.next + 1 >= entry.locations.length
          ? without(state.entries, workspaceKey)
          : { ...state.entries, [workspaceKey]: { ...entry, next: entry.next + 1, anchor: { path: location.absolutePath, line: location.line } } },
    }));
    return location;
  },
  moveAnchor(workspaceKey, path, line) {
    const entry = get().entries[workspaceKey];
    if (!entry || entry.anchor.path !== path || entry.anchor.line === line) return;
    set((state) => ({ entries: { ...state.entries, [workspaceKey]: { ...entry, anchor: { path, line } } } }));
  },
  retain(openKeys) {
    const current = get().entries;
    const kept = Object.fromEntries(Object.entries(current).filter(([key]) => openKeys.has(key)));
    if (Object.keys(kept).length !== Object.keys(current).length) set({ entries: kept });
  },
  refresh(workspaceKey, path, text) {
    const entry = get().entries[workspaceKey];
    if (!entry || !entry.locations.slice(entry.next).some((location) => location.absolutePath === path)) return;
    const pending = refreshLocations(entry.locations.slice(entry.next), path, text);
    const unchanged = JSON.stringify(pending) === JSON.stringify(entry.locations.slice(entry.next));
    if (unchanged) return;
    set((state) => ({
      entries:
        pending.length === 0
          ? without(state.entries, workspaceKey)
          : { ...state.entries, [workspaceKey]: { ...entry, locations: [...entry.locations.slice(0, entry.next), ...pending] } },
    }));
  },
  clear(workspaceKey) {
    if (!get().entries[workspaceKey]) return;
    set((state) => ({ entries: without(state.entries, workspaceKey) }));
  },
}));

/** "Next edit: profile.ts:6 (1 of 4)" for the pending location, or null. */
export function nextEditLabel(entry: NextEditEntry | undefined): string | null {
  const location = entry?.locations[entry.next];
  if (!entry || !location) return null;
  const name = location.path.split("/").pop() ?? location.path;
  return `Next edit: ${name}:${location.line} (${entry.next + 1} of ${entry.locations.length})`;
}

/** The hint for an editor of `path` whose cursor is on `line`: only at the entry's anchor. */
export function nextEditLabelAt(entry: NextEditEntry | undefined, path: string, line: number): string | null {
  if (!entry || entry.anchor.path !== path || entry.anchor.line !== line) return null;
  return nextEditLabel(entry);
}
