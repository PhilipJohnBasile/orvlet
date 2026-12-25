// Store for inline composer clarification overlays and masked session-only secret prompts (Wave 11D #17).
import { create } from "zustand";

export interface InlineClarifyOption {
  id: string;
  label: string;
  description?: string;
}

export interface InlineClarifyPrompt {
  id: string;
  kind: "clarify";
  sessionKey: string;
  question: string;
  detail?: string;
  options: readonly InlineClarifyOption[];
  allowCustomAnswer?: boolean;
  onResolve: (answer: string) => void;
  onDismiss?: () => void;
}

export interface InlineSecretPrompt {
  id: string;
  kind: "secret";
  sessionKey: string;
  title: string;
  secretName: string;
  description?: string;
  placeholder?: string;
  onSubmit: (value: string) => void;
  onCancel?: () => void;
}

export type InlineComposerPrompt = InlineClarifyPrompt | InlineSecretPrompt;

interface InlineComposerPromptState {
  promptsBySession: Record<string, InlineComposerPrompt>;
  openPrompt: (prompt: InlineComposerPrompt) => void;
  dismissPrompt: (sessionKey: string, promptId?: string) => void;
}

export const useInlineComposerPromptStore = create<InlineComposerPromptState>((set) => ({
  promptsBySession: {},
  openPrompt: (prompt) =>
    set((state) => ({
      promptsBySession: {
        ...state.promptsBySession,
        [prompt.sessionKey]: prompt,
      },
    })),
  dismissPrompt: (sessionKey, promptId) =>
    set((state) => {
      const existing = state.promptsBySession[sessionKey];
      if (!existing) return state;
      if (promptId && existing.id !== promptId) return state;
      const next = { ...state.promptsBySession };
      delete next[sessionKey];
      return { promptsBySession: next };
    }),
}));

export function openInlineClarifyPrompt(prompt: Omit<InlineClarifyPrompt, "kind">): void {
  useInlineComposerPromptStore.getState().openPrompt({ ...prompt, kind: "clarify" });
}

export function openInlineSecretPrompt(prompt: Omit<InlineSecretPrompt, "kind">): void {
  useInlineComposerPromptStore.getState().openPrompt({ ...prompt, kind: "secret" });
}

export function dismissInlineComposerPrompt(sessionKey: string, promptId?: string): void {
  useInlineComposerPromptStore.getState().dismissPrompt(sessionKey, promptId);
}
