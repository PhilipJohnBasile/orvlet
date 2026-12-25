// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3193: which target Settings changes apply to: this device (the environment), one project, or all open projects.
import { create } from "zustand";

export type SettingsScopeTarget = { kind: "device" } | { kind: "project"; key: string; label: string } | { kind: "all" };

interface SettingsScopeState {
  target: SettingsScopeTarget;
  setTarget: (target: SettingsScopeTarget) => void;
}

export const useSettingsScopeStore = create<SettingsScopeState>((set) => ({
  target: { kind: "device" },
  setTarget: (target) => set({ target }),
}));
