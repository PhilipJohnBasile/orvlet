// This window's co-edited file (specs/collab-coediting.md): at most one, owned by the sharing window.
// The store holds the host session object (its Y.Doc is the single owner of the shared text while
// co-editing), the last message for the editor's status row, and which files hold guest-typed text
// that no save has recorded yet ("Who wrote what").
import { create } from "zustand";
import type { HostCoeditSession } from "./hostCoeditSession.js";

export interface ActiveCoedit {
  /** Absolute path of the co-edited file. */
  path: string;
  workspaceKey: string;
  session: HostCoeditSession;
}

/** Window-memory provenance identity; paths alone never identify a workspace. */
export function guestTouchedFileKey(workspaceKey: string, path: string): string {
  return JSON.stringify([workspaceKey, path]);
}

interface CollabCoeditState {
  active: ActiveCoedit | null;
  /** A session that is starting: guest messages already go to it (before the editor binds it). */
  starting: HostCoeditSession | null;
  /** Why co-editing ended last, for the file editor. */
  endedReason: string | null;
  /** A notice while co-editing (the answer budget). */
  notice: string | null;
  /** Workspace/file tuple → token for guest edits not yet acknowledged by a save. */
  guestTouched: ReadonlyMap<string, symbol>;
  setActive(active: ActiveCoedit | null): void;
  setStarting(session: HostCoeditSession | null): void;
  ended(session: HostCoeditSession, reason: string): void;
  setNotice(notice: string | null): void;
  markGuestTouched(workspaceKey: string, path: string): void;
  /** After a save was recorded: the mark stays only while the file is still co-edited. */
  savedRecorded(workspaceKey: string, path: string, token: symbol | undefined, recorded: boolean): void;
}

export const useCollabCoeditStore = create<CollabCoeditState>((set, get) => ({
  active: null,
  starting: null,
  endedReason: null,
  notice: null,
  guestTouched: new Map(),
  setActive: (active) => set({ active, starting: null, endedReason: null, notice: null }),
  setStarting: (starting) => set({ starting }),
  ended: (session, reason) => {
    const state = get();
    if (state.active?.session !== session && state.starting !== session) return;
    set({
      active: state.active?.session === session ? null : state.active,
      starting: state.starting === session ? null : state.starting,
      endedReason: reason,
      notice: null,
    });
  },
  setNotice: (notice) => set({ notice }),
  markGuestTouched: (workspaceKey, path) => {
    const key = guestTouchedFileKey(workspaceKey, path);
    set((state) => ({ guestTouched: new Map([...state.guestTouched, [key, Symbol()]]) }));
  },
  savedRecorded: (workspaceKey, path, token, recorded) => {
    const state = get();
    const key = guestTouchedFileKey(workspaceKey, path);
    if (!recorded || !token || state.guestTouched.get(key) !== token ||
      (state.active?.path === path && state.active.workspaceKey === workspaceKey)) return;
    set((current) => {
      const guestTouched = new Map(current.guestTouched);
      guestTouched.delete(key);
      return { guestTouched };
    });
  },
}));
