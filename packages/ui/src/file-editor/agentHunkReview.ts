// Per-change review of agent edits in the file editor (specs/editor-agent-hunk-review.md; ledger row
// 1686). Pure line diffs between the review base (the file before the unresolved agent edits, with
// accepted hunks folded in) and the agent's current text, accept/reject of one hunk, and the
// renderer store that owns each open file's review: its base, the agent's text, the undo stack and
// an external change. Nothing here reads or writes files.
import { create } from "zustand";

export interface AgentHunk {
  /** Stable for the same change at the same place; a stale click names an id that no longer exists. */
  id: string;
  /** 0-based index of the first base line the hunk replaces, and how many. */
  oldStart: number;
  oldLines: number;
  /** 0-based index of the first current line, and how many. */
  newStart: number;
  newLines: number;
  removed: string[];
  added: string[];
}

/** Above this many cells the middle of a change is one hunk (no quadratic diff of huge files). */
const MAX_DIFF_CELLS = 4_000_000;

function hashLines(lines: readonly string[]): string {
  let hash = 0x811c9dc5;
  for (const line of lines) {
    for (let index = 0; index < line.length; index += 1) {
      hash ^= line.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    hash ^= 10;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16);
}

function makeHunk(base: readonly string[], current: readonly string[], oldStart: number, oldEnd: number, newStart: number, newEnd: number): AgentHunk {
  const removed = base.slice(oldStart, oldEnd);
  const added = current.slice(newStart, newEnd);
  return {
    id: `${oldStart}:${newStart}:${hashLines(removed)}:${hashLines(added)}`,
    oldStart,
    oldLines: removed.length,
    newStart,
    newLines: added.length,
    removed,
    added,
  };
}

/** Changed regions between `base` and `current` (both split on "\n"), in order. */
export function computeAgentHunks(baseText: string, currentText: string): AgentHunk[] {
  if (baseText === currentText) return [];
  const base = baseText.split("\n");
  const current = currentText.split("\n");
  let prefix = 0;
  while (prefix < base.length && prefix < current.length && base[prefix] === current[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < base.length - prefix && suffix < current.length - prefix && base[base.length - 1 - suffix] === current[current.length - 1 - suffix]) suffix += 1;
  const oldEnd = base.length - suffix;
  const newEnd = current.length - suffix;
  const rows = oldEnd - prefix;
  const columns = newEnd - prefix;
  if (rows === 0 || columns === 0 || rows * columns > MAX_DIFF_CELLS) return [makeHunk(base, current, prefix, oldEnd, prefix, newEnd)];
  // Longest common subsequence of the middle, then the runs between matched lines are hunks.
  const table = new Uint32Array((rows + 1) * (columns + 1));
  for (let row = rows - 1; row >= 0; row -= 1) {
    for (let column = columns - 1; column >= 0; column -= 1) {
      const at = row * (columns + 1) + column;
      table[at] =
        base[prefix + row] === current[prefix + column]
          ? table[(row + 1) * (columns + 1) + column + 1]! + 1
          : Math.max(table[(row + 1) * (columns + 1) + column]!, table[row * (columns + 1) + column + 1]!);
    }
  }
  const hunks: AgentHunk[] = [];
  let row = 0;
  let column = 0;
  let startRow = 0;
  let startColumn = 0;
  const flush = () => {
    if (row > startRow || column > startColumn) hunks.push(makeHunk(base, current, prefix + startRow, prefix + row, prefix + startColumn, prefix + column));
  };
  while (row < rows && column < columns) {
    if (base[prefix + row] === current[prefix + column]) {
      flush();
      row += 1;
      column += 1;
      startRow = row;
      startColumn = column;
    } else if (table[(row + 1) * (columns + 1) + column]! >= table[row * (columns + 1) + column + 1]!) {
      row += 1;
    } else {
      column += 1;
    }
  }
  row = rows;
  column = columns;
  flush();
  return hunks;
}

/** Accept: the base takes the agent's lines for this hunk, so the hunk is no longer pending. */
export function acceptAgentHunk(baseText: string, currentText: string, hunk: AgentHunk): string {
  const base = baseText.split("\n");
  const current = currentText.split("\n");
  return [...base.slice(0, hunk.oldStart), ...current.slice(hunk.newStart, hunk.newStart + hunk.newLines), ...base.slice(hunk.oldStart + hunk.oldLines)].join("\n");
}

/** Reject: the current text takes the base's lines for this hunk only. */
export function rejectAgentHunk(baseText: string, currentText: string, hunk: AgentHunk): string {
  const base = baseText.split("\n");
  const current = currentText.split("\n");
  return [...current.slice(0, hunk.newStart), ...base.slice(hunk.oldStart, hunk.oldStart + hunk.oldLines), ...current.slice(hunk.newStart + hunk.newLines)].join("\n");
}

export type AgentHunkDecision =
  | { kind: "accept"; hunkId: string; previousBase: string }
  | { kind: "reject"; hunkId: string; previousText: string; nextText: string };

export interface AgentHunkReviewEntry {
  /** The file before the unresolved agent edits, with accepted hunks folded in (editor form). */
  base: string;
  /** The file as the agent (or a reject/undo of this review) last left it on disk (editor form). */
  agentText: string;
  history: AgentHunkDecision[];
  /** The file on disk changed outside the agent and this review; the controls are stale. */
  external: { text: string } | null;
  /** A reject or undo write is in progress. */
  busy: boolean;
}

interface AgentHunkReviewState {
  entries: Record<string, AgentHunkReviewEntry>;
  /**
   * An agent tool call changed the file: a new review starts from `prior` (the text before the
   * call); an existing one keeps its base, so unresolved hunks stay across agent turns.
   */
  agentEdited(key: string, prior: string | null, current: string): void;
  accept(key: string, hunkId: string): boolean;
  /** After the reject's write succeeded. */
  rejected(key: string, hunkId: string, previousText: string, nextText: string): void;
  /** The last decision, removed from the stack; the caller undoes a reject's write. */
  popDecision(key: string): AgentHunkDecision | undefined;
  /** After an undone reject's write succeeded (or to restore after a failed undo). */
  setAgentText(key: string, text: string): void;
  pushDecision(key: string, decision: AgentHunkDecision): void;
  markExternal(key: string, text: string): void;
  /** Reload from disk: the review continues against the file as it is now. */
  adoptDiskText(key: string, text: string): void;
  setBusy(key: string, busy: boolean): void;
  clear(key: string): void;
}

function settle(entries: Record<string, AgentHunkReviewEntry>, key: string, entry: AgentHunkReviewEntry): Record<string, AgentHunkReviewEntry> {
  const next = { ...entries };
  // Nothing left to review and nothing to undo: the review ends.
  if (entry.base === entry.agentText && entry.history.length === 0 && !entry.external) delete next[key];
  else next[key] = entry;
  return next;
}

export const useAgentHunkReviewStore = create<AgentHunkReviewState>()((set, get) => ({
  entries: {},
  agentEdited(key, prior, current) {
    const existing = get().entries[key];
    if (existing) {
      set((state) => ({ entries: settle(state.entries, key, { ...existing, agentText: current, external: null }) }));
      return;
    }
    if (prior === null || prior === current) return;
    set((state) => ({ entries: { ...state.entries, [key]: { base: prior, agentText: current, history: [], external: null, busy: false } } }));
  },
  accept(key, hunkId) {
    const entry = get().entries[key];
    if (!entry || entry.external || entry.busy) return false;
    const hunk = computeAgentHunks(entry.base, entry.agentText).find((candidate) => candidate.id === hunkId);
    if (!hunk) return false;
    const next = { ...entry, base: acceptAgentHunk(entry.base, entry.agentText, hunk), history: [...entry.history, { kind: "accept" as const, hunkId, previousBase: entry.base }] };
    set((state) => ({ entries: settle(state.entries, key, next) }));
    return true;
  },
  rejected(key, hunkId, previousText, nextText) {
    const entry = get().entries[key];
    if (!entry) return;
    const next = { ...entry, agentText: nextText, busy: false, history: [...entry.history, { kind: "reject" as const, hunkId, previousText, nextText }] };
    set((state) => ({ entries: settle(state.entries, key, next) }));
  },
  popDecision(key) {
    const entry = get().entries[key];
    const decision = entry?.history.at(-1);
    if (!entry || !decision) return undefined;
    const next = { ...entry, history: entry.history.slice(0, -1), ...(decision.kind === "accept" ? { base: decision.previousBase } : {}) };
    set((state) => ({ entries: { ...state.entries, [key]: next } }));
    return decision;
  },
  setAgentText(key, text) {
    const entry = get().entries[key];
    if (!entry) return;
    set((state) => ({ entries: settle(state.entries, key, { ...entry, agentText: text, busy: false }) }));
  },
  pushDecision(key, decision) {
    const entry = get().entries[key];
    if (!entry) return;
    set((state) => ({ entries: { ...state.entries, [key]: { ...entry, history: [...entry.history, decision], busy: false } } }));
  },
  markExternal(key, text) {
    const entry = get().entries[key];
    if (!entry || entry.agentText === text) return;
    set((state) => ({ entries: { ...state.entries, [key]: { ...entry, external: { text } } } }));
  },
  adoptDiskText(key, text) {
    const entry = get().entries[key];
    if (!entry) return;
    // Earlier decisions refer to texts that no longer exist on disk; they cannot be undone.
    set((state) => ({ entries: settle(state.entries, key, { ...entry, agentText: text, external: null, history: [] }) }));
  },
  setBusy(key, busy) {
    const entry = get().entries[key];
    if (!entry) return;
    set((state) => ({ entries: { ...state.entries, [key]: { ...entry, busy } } }));
  },
  clear(key) {
    set((state) => {
      if (!state.entries[key]) return state;
      const next = { ...state.entries };
      delete next[key];
      return { entries: next };
    });
  },
}));
