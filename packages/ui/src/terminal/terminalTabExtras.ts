// Tab groups and per-session notes of one workspace's terminal panel (specs/terminal-workbench.md,
// "Tab groups and session notes"; row 2493). Renderer-owned UI state, kept per workspace in
// localStorage so reopening a workspace brings its groups and notes back. Pure store plus a React
// subscription; no PTY or Local Host involvement.
import { useSyncExternalStore } from "react";
import { createUuid } from "@orvlet/shared";

export interface TerminalTabGroup {
  id: string;
  name: string;
  sessionIds: string[];
  collapsed: boolean;
}

export interface TerminalTabExtras {
  groups: TerminalTabGroup[];
  notes: Record<string, string>;
}

const EMPTY: TerminalTabExtras = { groups: [], notes: {} };
const KEY_PREFIX = "orvlet-terminal-tab-extras:";
const stores = new Map<string, TerminalTabExtras>();
const listeners = new Map<string, Set<() => void>>();

function readStorage(key: string): TerminalTabExtras | null {
  try {
    const raw = globalThis.localStorage?.getItem(`${KEY_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as { groups?: unknown; notes?: unknown };
    const groups = Array.isArray(record.groups)
      ? record.groups
          .filter((group): group is Record<string, unknown> => typeof group === "object" && group !== null)
          .map((group) => ({
            id: typeof group.id === "string" ? group.id : createUuid(),
            name: typeof group.name === "string" ? group.name : "Group",
            sessionIds: Array.isArray(group.sessionIds)
              ? group.sessionIds.filter((id): id is string => typeof id === "string")
              : [],
            collapsed: group.collapsed === true,
          }))
      : [];
    const notes =
      typeof record.notes === "object" && record.notes !== null
        ? Object.fromEntries(
            Object.entries(record.notes as Record<string, unknown>).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          )
        : {};
    return { groups, notes };
  } catch {
    return null;
  }
}

function writeStorage(key: string, extras: TerminalTabExtras): void {
  try {
    globalThis.localStorage?.setItem(`${KEY_PREFIX}${key}`, JSON.stringify(extras));
  } catch {
    // A full or unavailable store keeps the in-memory groups for this run.
  }
}

function emit(key: string): void {
  for (const listener of listeners.get(key) ?? []) listener();
}

function current(key: string): TerminalTabExtras {
  let extras = stores.get(key);
  if (!extras) {
    extras = readStorage(key) ?? EMPTY;
    stores.set(key, extras);
  }
  return extras;
}

function update(key: string, next: TerminalTabExtras): TerminalTabExtras {
  stores.set(key, next);
  writeStorage(key, next);
  emit(key);
  return next;
}

export function getTerminalTabExtras(workspaceKey: string): TerminalTabExtras {
  return current(workspaceKey);
}

export function subscribeTerminalTabExtras(workspaceKey: string, listener: () => void): () => void {
  const set = listeners.get(workspaceKey) ?? new Set<() => void>();
  set.add(listener);
  listeners.set(workspaceKey, set);
  return () => {
    set.delete(listener);
  };
}

export function useTerminalTabExtras(workspaceKey: string): TerminalTabExtras {
  return useSyncExternalStore(
    (listener) => subscribeTerminalTabExtras(workspaceKey, listener),
    () => current(workspaceKey),
    () => EMPTY,
  );
}

export function createTerminalTabGroup(
  workspaceKey: string,
  name: string,
  sessionIds: readonly string[],
): TerminalTabExtras {
  const trimmed = name.trim();
  if (!trimmed || sessionIds.length === 0) return current(workspaceKey);
  const extras = current(workspaceKey);
  const ids = new Set(sessionIds);
  const groups = extras.groups.map((group) => ({
    ...group,
    sessionIds: group.sessionIds.filter((id) => !ids.has(id)),
  }));
  groups.push({ id: createUuid(), name: trimmed, sessionIds: [...ids], collapsed: false });
  return update(workspaceKey, {
    ...extras,
    groups: groups.filter((group) => group.sessionIds.length > 0),
  });
}

export function setTerminalTabGroupCollapsed(
  workspaceKey: string,
  groupId: string,
  collapsed: boolean,
): TerminalTabExtras {
  const extras = current(workspaceKey);
  return update(workspaceKey, {
    ...extras,
    groups: extras.groups.map((group) => (group.id === groupId ? { ...group, collapsed } : group)),
  });
}

export function renameTerminalTabGroup(
  workspaceKey: string,
  groupId: string,
  name: string,
): TerminalTabExtras {
  const trimmed = name.trim();
  if (!trimmed) return current(workspaceKey);
  const extras = current(workspaceKey);
  return update(workspaceKey, {
    ...extras,
    groups: extras.groups.map((group) => (group.id === groupId ? { ...group, name: trimmed } : group)),
  });
}

export function deleteTerminalTabGroup(workspaceKey: string, groupId: string): TerminalTabExtras {
  const extras = current(workspaceKey);
  return update(workspaceKey, {
    ...extras,
    groups: extras.groups.filter((group) => group.id !== groupId),
  });
}

export function setTerminalSessionNote(workspaceKey: string, sessionId: string, note: string): TerminalTabExtras {
  const extras = current(workspaceKey);
  const notes = { ...extras.notes };
  if (note.trim()) notes[sessionId] = note;
  else delete notes[sessionId];
  return update(workspaceKey, { ...extras, notes });
}

/** A closed tab leaves its groups and note behind (the archive keeps the note). */
export function forgetTerminalSessionExtras(workspaceKey: string, sessionId: string): TerminalTabExtras {
  const extras = current(workspaceKey);
  const notes = { ...extras.notes };
  delete notes[sessionId];
  return update(workspaceKey, {
    ...extras,
    notes,
    groups: extras.groups
      .map((group) => ({ ...group, sessionIds: group.sessionIds.filter((id) => id !== sessionId) }))
      .filter((group) => group.sessionIds.length > 0),
  });
}
