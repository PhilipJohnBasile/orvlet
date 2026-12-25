/**
 * Temporary chats in this window (specs/temporary-chat.md). Renderer memory only: a temporary chat never
 * survives the window, so nothing here is persisted.
 *
 * - A draft is temporary only for the exact draft that "New Temporary Chat" opened: the flag stores the
 *   workspace's `draftFocusVersion` at that moment, and any later New Task draft bumps the version, so
 *   an ordinary task can never become temporary by accident.
 * - After the first message the agent's session id is recorded with the workspace it belongs to and a
 *   discard callback bound to that workspace's connection.
 */
import { create } from "zustand";

export interface TemporaryChatSession {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  /** Sends the agent's deleteSession for this chat, which purges it. */
  discard: () => Promise<void>;
  /** Set once the chat was the open task; a chat is discarded only after it was shown and left. */
  shown?: boolean;
}

interface TemporaryChatState {
  /** workspace key → draftFocusVersion of the temporary draft. */
  draftVersionByWorkspaceKey: Record<string, number>;
  sessions: Record<string, TemporaryChatSession>;
  markTemporaryDraft: (workspaceKey: string, draftFocusVersion: number) => void;
  clearTemporaryDraft: (workspaceKey: string) => void;
  addSession: (session: TemporaryChatSession) => void;
  removeSession: (sessionId: string) => TemporaryChatSession | null;
  markShown: (sessionId: string) => void;
}

export function temporaryChatWorkspaceKey(workspacePath: string, workspaceIdentity?: string | null): string {
  return workspaceIdentity?.trim() || workspacePath;
}

export const useTemporaryChatStore = create<TemporaryChatState>((set, get) => ({
  draftVersionByWorkspaceKey: {},
  sessions: {},
  markTemporaryDraft: (workspaceKey, draftFocusVersion) =>
    set((state) => ({
      draftVersionByWorkspaceKey: { ...state.draftVersionByWorkspaceKey, [workspaceKey]: draftFocusVersion },
    })),
  clearTemporaryDraft: (workspaceKey) =>
    set((state) => {
      if (!(workspaceKey in state.draftVersionByWorkspaceKey)) return state;
      const { [workspaceKey]: _removed, ...rest } = state.draftVersionByWorkspaceKey;
      return { draftVersionByWorkspaceKey: rest };
    }),
  addSession: (session) =>
    set((state) => ({ sessions: { ...state.sessions, [session.sessionId]: session } })),
  markShown: (sessionId) =>
    set((state) => {
      const session = state.sessions[sessionId];
      if (!session || session.shown) return state;
      return { sessions: { ...state.sessions, [sessionId]: { ...session, shown: true } } };
    }),
  removeSession: (sessionId) => {
    const existing = get().sessions[sessionId] ?? null;
    if (!existing) return null;
    set((state) => {
      const { [sessionId]: _removed, ...rest } = state.sessions;
      return { sessions: rest };
    });
    return existing;
  },
}));

/** Whether the current draft of a workspace is the temporary draft "New Temporary Chat" opened. */
export function isTemporaryDraft(
  draftVersionByWorkspaceKey: Readonly<Record<string, number>>,
  workspaceKey: string,
  draftFocusVersion: number,
): boolean {
  return draftVersionByWorkspaceKey[workspaceKey] === draftFocusVersion;
}

/**
 * Splits temporary chats into those just shown (to mark) and those shown before but no longer the open
 * task of their workspace (to discard). A chat that was never shown yet is left alone: its creation
 * reply can arrive before the workspace switches to it.
 */
export function reconcileTemporaryChats(
  sessions: Readonly<Record<string, TemporaryChatSession>>,
  activeTaskIdFor: (session: TemporaryChatSession) => string | null,
): { show: string[]; discard: TemporaryChatSession[] } {
  const show: string[] = [];
  const discard: TemporaryChatSession[] = [];
  for (const session of Object.values(sessions)) {
    const active = activeTaskIdFor(session) === session.sessionId;
    if (active && !session.shown) show.push(session.sessionId);
    else if (!active && session.shown) discard.push(session);
  }
  return { show, discard };
}
