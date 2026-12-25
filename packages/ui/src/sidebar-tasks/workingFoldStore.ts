// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rows 3143 and 3208: this device's choice about the sidebar's Working section. The fold is on by default and
// collapsed; both choices are kept in this device's local storage.
import { create } from "zustand";

const STORAGE_KEY = "orvlet-sidebar-working-fold:v1";

interface Persisted {
  enabled: boolean;
  expanded: boolean;
}

function read(): Persisted {
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "{}");
    const record = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
    return { enabled: record.enabled !== false, expanded: record.expanded === true };
  } catch {
    return { enabled: true, expanded: false };
  }
}

function write(value: Persisted): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    // Storage blocked: the choice lasts until the window closes.
  }
}

interface WorkingFoldState extends Persisted {
  setEnabled: (enabled: boolean) => void;
  setExpanded: (expanded: boolean) => void;
}

export const useWorkingFoldStore = create<WorkingFoldState>((set, get) => ({
  ...read(),
  setEnabled: (enabled) => {
    set({ enabled });
    write({ enabled, expanded: get().expanded });
  },
  setExpanded: (expanded) => {
    set({ expanded });
    write({ enabled: get().enabled, expanded });
  },
}));
