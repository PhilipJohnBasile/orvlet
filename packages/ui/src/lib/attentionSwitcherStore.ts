// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Open state of the attention switcher (specs/attention-switcher.md). Window-local, never persisted.
import { create } from "zustand";

interface AttentionSwitcherStoreState {
  open: boolean;
  setOpen: (open: boolean) => void;
  toggle: () => void;
}

export const useAttentionSwitcherStore = create<AttentionSwitcherStoreState>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
  toggle: () => set((state) => ({ open: !state.open })),
}));
