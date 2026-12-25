import type { TerminalPanelState, TerminalSessionDescriptor } from "./terminalPanelState.js";

export function selectWorkspaceSessions(
  panelState: TerminalPanelState,
  workspaceKey: string,
): {
  currentSessions: TerminalSessionDescriptor[];
  activeSession: TerminalSessionDescriptor | null;
} {
  const workspace = panelState.workspaces[workspaceKey];
  const currentSessions =
    workspace?.sessionIds
      .map((sessionId) => panelState.sessions[sessionId])
      .filter((session): session is TerminalSessionDescriptor => Boolean(session)) ?? [];
  const activeSession =
    currentSessions.find((session) => session.id === workspace?.activeSessionId) ??
    currentSessions[0] ??
    null;

  return { currentSessions, activeSession };
}
