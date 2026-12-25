// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Sessions whose pending approval or question is shown inline under its tool call (specs/tool-approvals.md,
// "Inline anchored approvals"). While it is, the composer stays visible and usable instead of being hidden.
import { create } from "zustand";

interface Store {
  inlineBySession: Record<string, true>;
  setInline: (sessionId: string, inline: boolean) => void;
}

export const useInlineApprovalStore = create<Store>((set, get) => ({
  inlineBySession: {},
  setInline: (sessionId, inline) => {
    const current = Boolean(get().inlineBySession[sessionId]);
    if (current === inline) return;
    const next = { ...get().inlineBySession };
    if (inline) next[sessionId] = true;
    else delete next[sessionId];
    set({ inlineBySession: next });
  },
}));
