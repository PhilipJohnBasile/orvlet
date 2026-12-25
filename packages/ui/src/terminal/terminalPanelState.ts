import type { IServiceAccessor } from "@orvlet/services";
import { createUuid } from "@orvlet/shared";
import type { TerminalImportedKeyAction } from "@orvlet/shared";

export interface TerminalSessionDescriptor {
  id: string;
  workspaceKey: string;
  services: IServiceAccessor;
  cwd?: string;
  index: number;
  shellLabel: string | null;
  /**
   * Tabs the panel opens by itself reattach a waiting background terminal of the workspace
   * (specs/persistent-terminals.md); tabs from the + button always start a new shell.
   */
  reattach?: boolean;
  /** A named shell profile of the app settings this tab starts (row 2486). */
  shellProfileId?: string;
  /** A reopened archive's title (row 2493). */
  label?: string;
  /** Saved scrollback written above a reopened shell (row 2493). */
  restoredScrollback?: string;
  /** A prepared agent launch the tab starts instead of a shell (row 2389). */
  handoffId?: string;
}

export interface TerminalWorkspaceState {
  sessionIds: string[];
  activeSessionId: string;
}

export interface TerminalPanelState {
  sessions: Record<string, TerminalSessionDescriptor>;
  workspaces: Record<string, TerminalWorkspaceState>;
}

export function createTerminalSession(params: {
  workspaceKey: string;
  services: IServiceAccessor;
  cwd?: string;
  index: number;
  reattach?: boolean;
  shellProfileId?: string;
  label?: string;
  restoredScrollback?: string;
  handoffId?: string;
}): TerminalSessionDescriptor {
  return {
    id: createUuid(),
    workspaceKey: params.workspaceKey,
    services: params.services,
    cwd: params.cwd,
    index: params.index,
    shellLabel: null,
    ...(params.reattach ? { reattach: true } : {}),
    ...(params.shellProfileId ? { shellProfileId: params.shellProfileId } : {}),
    ...(params.label ? { label: params.label } : {}),
    ...(params.restoredScrollback ? { restoredScrollback: params.restoredScrollback } : {}),
    ...(params.handoffId ? { handoffId: params.handoffId } : {}),
  };
}

export function createWorkspaceTerminalState(params: {
  workspaceKey: string;
  services: IServiceAccessor;
  cwd?: string;
}): {
  session: TerminalSessionDescriptor;
  workspace: TerminalWorkspaceState;
} {
  const session = createTerminalSession({
    workspaceKey: params.workspaceKey,
    services: params.services,
    cwd: params.cwd,
    index: 1,
    reattach: true,
  });

  return {
    session,
    workspace: {
      sessionIds: [session.id],
      activeSessionId: session.id,
    },
  };
}

export function getNextTerminalSessionIndex(
  state: TerminalPanelState,
  workspaceKey: string,
): number {
  const workspace = state.workspaces[workspaceKey];
  const usedIndices = new Set(
    workspace?.sessionIds
      .map((sessionId) => state.sessions[sessionId]?.index)
      .filter((index): index is number => typeof index === "number") ?? [],
  );

  // The nextIndex is stored as an append-only derived state, so closing number 2 does not erroneously rebuild 3.
  // The numeric facts exist in the session descriptor created from the current session, minimizing space and avoiding two state shifts.
  for (let index = 1; ; index += 1) {
    if (!usedIndices.has(index)) {
      return index;
    }
  }
}

export function formatTerminalTabTitle(projectName: string, index: number): string {
  return index === 1 ? projectName : `${projectName} ${index}`;
}

type TerminalSessionCloseAction = "none" | "close-panel" | "close-session";

interface TerminalSessionExitResult {
  state: TerminalPanelState;
  action: TerminalSessionCloseAction;
}

export function getTerminalSessionCloseAction(
  state: TerminalPanelState,
  sessionId: string,
): TerminalSessionCloseAction {
  const session = state.sessions[sessionId];
  const workspace = session ? state.workspaces[session.workspaceKey] : undefined;
  if (!session || !workspace?.sessionIds.includes(sessionId)) {
    return "none";
  }

  return workspace.sessionIds.length === 1 ? "close-panel" : "close-session";
}

export function closeTerminalSession(
  state: TerminalPanelState,
  sessionId: string,
): TerminalPanelState {
  if (getTerminalSessionCloseAction(state, sessionId) !== "close-session") {
    return state;
  }

  const session = state.sessions[sessionId];
  const workspace = session ? state.workspaces[session.workspaceKey] : undefined;
  if (!session || !workspace) {
    return state;
  }

  const closingIndex = workspace.sessionIds.indexOf(sessionId);
  const nextSessionIds = workspace.sessionIds.filter((id) => id !== sessionId);
  const fallbackSessionId = nextSessionIds[Math.max(0, closingIndex - 1)] ?? nextSessionIds[0];
  if (!fallbackSessionId) {
    return state;
  }

  const { [sessionId]: _closedSession, ...nextSessions } = state.sessions;
  return {
    sessions: nextSessions,
    workspaces: {
      ...state.workspaces,
      [session.workspaceKey]: {
        sessionIds: nextSessionIds,
        activeSessionId:
          workspace.activeSessionId === sessionId ? fallbackSessionId : workspace.activeSessionId,
      },
    },
  };
}

export function exitTerminalSession(
  state: TerminalPanelState,
  sessionId: string,
  activeWorkspaceKey: string,
): TerminalSessionExitResult {
  const session = state.sessions[sessionId];
  const workspace = session ? state.workspaces[session.workspaceKey] : undefined;
  if (!session || !workspace?.sessionIds.includes(sessionId)) {
    return { state, action: "none" };
  }

  if (workspace.sessionIds.length > 1) {
    return {
      state: closeTerminalSession(state, sessionId),
      action: "close-session",
    };
  }

  // PTY When I left, the last one tab You can’t just pick up the panel and keep it up as manually shut down.
  // Removed at the same time session/workspace Open the record; reopen the record workspace time again ensure Create a new PTY.
  const { [sessionId]: _exitedSession, ...nextSessions } = state.sessions;
  const { [session.workspaceKey]: _exitedWorkspace, ...nextWorkspaces } = state.workspaces;
  return {
    state: {
      sessions: nextSessions,
      workspaces: nextWorkspaces,
    },
    action: session.workspaceKey === activeWorkspaceKey ? "close-panel" : "close-session",
  };
}

export function ensureWorkspaceTerminalState(
  state: TerminalPanelState,
  params: {
    workspaceKey: string;
    services: IServiceAccessor;
    cwd?: string;
  },
): TerminalPanelState {
  const existingWorkspace = state.workspaces[params.workspaceKey];
  if (existingWorkspace?.sessionIds.some((sessionId) => state.sessions[sessionId])) {
    return state;
  }

  const { session, workspace } = createWorkspaceTerminalState(params);
  return {
    sessions: {
      ...state.sessions,
      [session.id]: session,
    },
    workspaces: {
      ...state.workspaces,
      [params.workspaceKey]: workspace,
    },
  };
}

/**
 * Rebinds an already-open workspace's terminal tabs when its connected `services` instance changes
 * (e.g. SSH keeper auto-rejoin or manual Reconnect replacing a disposed RPC client). Each rebound
 * tab marks `reattach: true` so it reclaims its live keeper PTY and scrollback cleanly.
 */
export function rebindWorkspaceTerminalServices(
  state: TerminalPanelState,
  params: {
    workspaceKey: string;
    services: IServiceAccessor;
    cwd?: string;
  },
): TerminalPanelState {
  const workspace = state.workspaces[params.workspaceKey];
  if (!workspace || workspace.sessionIds.length === 0) {
    return state;
  }

  let changed = false;
  const nextSessions = { ...state.sessions };
  for (const sessionId of workspace.sessionIds) {
    const session = nextSessions[sessionId];
    if (!session || session.services.terminalService === params.services.terminalService) {
      continue;
    }
    changed = true;
    const { handoffId: _spentHandoffId, ...rest } = session;
    nextSessions[sessionId] = {
      ...rest,
      services: params.services,
      cwd: params.cwd ?? session.cwd,
      reattach: true,
    };
  }

  if (!changed) {
    return state;
  }

  return {
    ...state,
    sessions: nextSessions,
  };
}

/** Adds `count` reattaching tabs for background terminals still waiting in this workspace. */
export function appendRestoredTerminalSessions(
  state: TerminalPanelState,
  params: { workspaceKey: string; services: IServiceAccessor; cwd?: string; count: number },
): TerminalPanelState {
  const workspace = state.workspaces[params.workspaceKey];
  if (!workspace || params.count <= 0) return state;
  let next = state;
  for (let added = 0; added < params.count; added += 1) {
    const current = next.workspaces[params.workspaceKey]!;
    const session = createTerminalSession({
      workspaceKey: params.workspaceKey,
      services: params.services,
      cwd: params.cwd,
      index: getNextTerminalSessionIndex(next, params.workspaceKey),
      reattach: true,
    });
    next = {
      sessions: { ...next.sessions, [session.id]: session },
      workspaces: {
        ...next.workspaces,
        [params.workspaceKey]: { ...current, sessionIds: [...current.sessionIds, session.id] },
      },
    };
  }
  return next;
}

/** Row 2561: move one tab to the place of another within its workspace (drag reorder). Other workspaces are untouched. */
export function reorderTerminalSessions(
  state: TerminalPanelState,
  workspaceKey: string,
  movedId: string,
  targetId: string,
): TerminalPanelState {
  const workspace = state.workspaces[workspaceKey];
  if (!workspace || movedId === targetId) return state;
  const from = workspace.sessionIds.indexOf(movedId);
  const to = workspace.sessionIds.indexOf(targetId);
  if (from < 0 || to < 0) return state;
  const sessionIds = [...workspace.sessionIds];
  sessionIds.splice(from, 1);
  sessionIds.splice(to, 0, movedId);
  return { ...state, workspaces: { ...state.workspaces, [workspaceKey]: { ...workspace, sessionIds } } };
}

/** The tab a tab shortcut selects: `next`/`previous` wrap around, `index` is 1-based and 9 means the last tab. */
export function terminalTabShortcutTarget(
  sessionIds: readonly string[],
  activeId: string,
  action: { kind: "next" } | { kind: "previous" } | { kind: "index"; index: number },
): string | null {
  if (sessionIds.length === 0) return null;
  const current = Math.max(0, sessionIds.indexOf(activeId));
  if (action.kind === "next") return sessionIds[(current + 1) % sessionIds.length] ?? null;
  if (action.kind === "previous") return sessionIds[(current - 1 + sessionIds.length) % sessionIds.length] ?? null;
  if (action.index === 9) return sessionIds[sessionIds.length - 1] ?? null;
  return sessionIds[action.index - 1] ?? null;
}

type KeybindingEvent = {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
};

/** Whether one normalised imported binding (`Cmd+Shift+T`) is this key press. */
export function terminalBindingMatches(event: KeybindingEvent, binding: string): boolean {
  const parts = binding.split("+").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  const key = parts.at(-1)!;
  const mods = new Set(parts.slice(0, -1));
  if (event.metaKey !== mods.has("Cmd")) return false;
  if (event.ctrlKey !== mods.has("Ctrl")) return false;
  if (event.altKey !== mods.has("Alt")) return false;
  if (event.shiftKey !== mods.has("Shift")) return false;
  return event.key.toLowerCase() === key.toLowerCase();
}

const IMPORTED_TAB_ACTIONS: readonly { action: TerminalImportedKeyAction; kind: "next" | "previous" | "open" | "close" }[] = [
  { action: "newTab", kind: "open" },
  { action: "closeTab", kind: "close" },
  { action: "nextTab", kind: "next" },
  { action: "previousTab", kind: "previous" },
];

/** The tab action a key press asks for (Ctrl+Tab, Ctrl+Shift+Tab, Ctrl+1..9, Ctrl+Shift+T, Ctrl+Shift+W), or null. */
export function terminalTabShortcutFor(
  event: KeybindingEvent,
  imported?: Partial<Record<TerminalImportedKeyAction, string>>,
): { kind: "next" } | { kind: "previous" } | { kind: "index"; index: number } | { kind: "open" } | { kind: "close" } | null {
  for (const { action, kind } of IMPORTED_TAB_ACTIONS) {
    const binding = imported?.[action];
    if (binding && terminalBindingMatches(event, binding)) return { kind };
  }
  if (!event.ctrlKey || event.altKey || event.metaKey) return null;
  if (event.key === "Tab") return event.shiftKey ? { kind: "previous" } : { kind: "next" };
  if (event.shiftKey) {
    const key = event.key.toLowerCase();
    if (key === "t") return { kind: "open" };
    if (key === "w") return { kind: "close" };
    return null;
  }
  return /^[1-9]$/u.test(event.key) ? { kind: "index", index: Number(event.key) } : null;
}
