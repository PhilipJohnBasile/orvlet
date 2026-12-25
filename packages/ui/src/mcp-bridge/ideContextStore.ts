// The window's single owner of context shared by IDE companions (specs/ide-companion.md, "Ownership
// and event order"). In memory only: keyed by workspace key, one visible context per project (the
// newest), stale publishes and clears rejected by (workspace, source) sequence. The composer reads
// it and serializes an included context only when the user sends.
import { useSyncExternalStore } from "react";
import type { IdeContext } from "@orvlet/shared";

export interface IdeContextEntry {
  workspace: string;
  source: string;
  sequence: number;
  context: IdeContext;
  /** The user chose Include for this project. */
  included: boolean;
}

interface WorkspaceState {
  entry: IdeContextEntry | null;
  /** Highest sequence applied per source, publish or clear. */
  sequences: Map<string, number>;
}

const workspaces = new Map<string, WorkspaceState>();
const listeners = new Set<() => void>();
let version = 0;

function emit(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function stateOf(workspace: string): WorkspaceState {
  let state = workspaces.get(workspace);
  if (!state) {
    state = { entry: null, sequences: new Map() };
    workspaces.set(workspace, state);
  }
  return state;
}

/** False when the sequence is not newer than one already applied for this source. */
function advance(state: WorkspaceState, source: string, sequence: number): boolean {
  const last = state.sequences.get(source);
  if (last !== undefined && sequence <= last) return false;
  state.sequences.set(source, sequence);
  return true;
}

export function applyIdeContextPublish(input: {
  workspace: string;
  source: string;
  sequence: number;
  context: IdeContext;
}): boolean {
  const state = stateOf(input.workspace);
  if (!advance(state, input.source, input.sequence)) return false;
  // Include stays chosen while the editor moves; the chip always shows what would be sent.
  state.entry = {
    workspace: input.workspace,
    source: input.source,
    sequence: input.sequence,
    context: input.context,
    included: state.entry?.included ?? false,
  };
  emit();
  return true;
}

/** Drops the context of that source only; true when something was removed. */
export function applyIdeContextClear(input: { workspace: string; source: string; sequence: number }): boolean {
  const state = stateOf(input.workspace);
  if (!advance(state, input.source, input.sequence)) return false;
  if (state.entry?.source !== input.source) return false;
  state.entry = null;
  emit();
  return true;
}

export function setIdeContextIncluded(workspace: string, included: boolean): void {
  const state = workspaces.get(workspace);
  const entry = state?.entry;
  if (!state || !entry || entry.included === included) return;
  state.entry = { ...entry, included };
  emit();
}

/** Removes the visible context; a newer publish shows it again (not included). */
export function removeIdeContext(workspace: string): void {
  const state = workspaces.get(workspace);
  if (!state?.entry) return;
  state.entry = null;
  emit();
}

/**
 * After a message carried the context with this sequence: that context is removed; a newer one
 * that arrived meanwhile stays, not included, so nothing is attached twice without asking.
 */
export function consumeIdeContext(workspace: string, sequence: number): void {
  const state = workspaces.get(workspace);
  if (!state?.entry) return;
  state.entry = state.entry.sequence === sequence ? null : { ...state.entry, included: false };
  emit();
}

/** Forgets everything (the bridge stopped). */
export function resetIdeContexts(): void {
  if (workspaces.size === 0) return;
  workspaces.clear();
  emit();
}

export function getIdeContext(workspace: string): IdeContextEntry | null {
  return workspaces.get(workspace)?.entry ?? null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The visible context of a project, or null. Pass null for a project that cannot have one (remote). */
export function useIdeContext(workspace: string | null): IdeContextEntry | null {
  useSyncExternalStore(subscribe, () => version);
  return workspace ? getIdeContext(workspace) : null;
}
