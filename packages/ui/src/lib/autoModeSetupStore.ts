// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Open state of the guided auto mode setup (specs/approval-reviewer.md, "Guided setup"). Window-local, never persisted.
import { create } from "zustand";

interface AutoModeSetupStoreState {
  open: boolean;
  setOpen: (open: boolean) => void;
}

export const useAutoModeSetupStore = create<AutoModeSetupStoreState>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}));
