// Isolated in-memory store for bottom-composer editScope sessions and drafts.
// Edit drafts never write to localStorage so editing an earlier turn or queued item never clobbers
// or leaks into the user's normal unsent composer draft.
import { create } from "zustand";
import {
  COMPOSER_EDIT_SCOPE_MARKER,
  type ComposerEditDraftConfig,
  type ComposerEditSession,
  type IsolatedEditScopeDraft,
} from "./contract.js";
import type { AttachmentRef } from "@orvlet/shared/orvlet-protocol-v4";

let nextEditScopeNonce = 1;

/** Allocates a fresh editScope per edit entry so switching targets always loads clean state. */
export function createComposerEditScopeId(sessionId: string): string {
  return `${sessionId}${COMPOSER_EDIT_SCOPE_MARKER}${nextEditScopeNonce++}`;
}

interface ComposerEditStoreState {
  sessions: Record<string, ComposerEditSession>;
  drafts: Record<string, IsolatedEditScopeDraft>;
  begin: (
    key: string,
    session: Omit<ComposerEditSession, "focusRequest">,
    initialDraft?: {
      text: string;
      attachments: readonly AttachmentRef[];
      config: ComposerEditDraftConfig;
    },
  ) => void;
  update: (key: string, patch: Partial<ComposerEditSession>) => void;
  updateDraft: (scopeId: string, patch: Partial<Omit<IsolatedEditScopeDraft, "scopeId">>) => void;
  end: (key: string) => void;
  requestFocus: (key: string) => void;
  resetAll: () => void;
}

export const useComposerEditStore = create<ComposerEditStoreState>((set) => ({
  sessions: {},
  drafts: {},
  begin: (key, session, initialDraft) =>
    set((state) => {
      const previousScopeId = state.sessions[key]?.scopeId;
      const nextDrafts = { ...state.drafts };
      if (previousScopeId && previousScopeId !== session.scopeId) {
        delete nextDrafts[previousScopeId];
      }
      if (initialDraft) {
        nextDrafts[session.scopeId] = {
          scopeId: session.scopeId,
          text: initialDraft.text,
          attachments: [...initialDraft.attachments],
          config: { ...initialDraft.config },
          updatedAt: Date.now(),
        };
      }
      return {
        sessions: {
          ...state.sessions,
          [key]: { ...session, focusRequest: (state.sessions[key]?.focusRequest ?? 0) + 1 },
        },
        drafts: nextDrafts,
      };
    }),
  update: (key, patch) =>
    set((state) => {
      const current = state.sessions[key];
      if (!current) return state;
      return {
        sessions: {
          ...state.sessions,
          [key]: { ...current, ...patch },
        },
      };
    }),
  updateDraft: (scopeId, patch) =>
    set((state) => {
      const current = state.drafts[scopeId];
      if (!current) return state;
      return {
        drafts: {
          ...state.drafts,
          [scopeId]: {
            ...current,
            ...patch,
            ...(patch.config ? { config: { ...current.config, ...patch.config } } : {}),
            updatedAt: Date.now(),
          },
        },
      };
    }),
  end: (key) =>
    set((state) => {
      const ended = state.sessions[key];
      if (!ended) return state;
      const { [key]: _removedSession, ...sessions } = state.sessions;
      const { [ended.scopeId]: _removedDraft, ...drafts } = state.drafts;
      return { sessions, drafts };
    }),
  requestFocus: (key) =>
    set((state) => {
      const current = state.sessions[key];
      if (!current) return state;
      return {
        sessions: {
          ...state.sessions,
          [key]: { ...current, focusRequest: current.focusRequest + 1 },
        },
      };
    }),
  resetAll: () => set({ sessions: {}, drafts: {} }),
}));

export function getComposerEditSession(key: string): ComposerEditSession | undefined {
  return useComposerEditStore.getState().sessions[key];
}

export function readIsolatedEditDraft(scopeId: string): IsolatedEditScopeDraft | undefined {
  return useComposerEditStore.getState().drafts[scopeId];
}

export function updateIsolatedEditDraft(
  scopeId: string,
  patch: Partial<Omit<IsolatedEditScopeDraft, "scopeId">>,
): void {
  useComposerEditStore.getState().updateDraft(scopeId, patch);
}
