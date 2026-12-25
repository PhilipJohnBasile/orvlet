// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Request to save a past prompt as a template (specs/prompt-template-editor.md). Window-local; the
// dialog host answers it and nothing is persisted here.
import { create } from "zustand";

export interface SaveAsTemplateRequest {
  /** The past prompt, used as the template body. */
  text: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

interface SaveAsTemplateStoreState {
  request: SaveAsTemplateRequest | null;
  open: (request: SaveAsTemplateRequest) => void;
  close: () => void;
}

export const useSaveAsTemplateStore = create<SaveAsTemplateStoreState>((set) => ({
  request: null,
  open: (request) => set({ request }),
  close: () => set({ request: null }),
}));
