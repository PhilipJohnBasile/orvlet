// Shared provider health results and the visible connection log (row 3200). Memory only: nothing is persisted.
import { create } from "zustand";
import type { ConnectionLogEntry, ProviderHealthEntry } from "@/lib/providerHealth.js";

export const CONNECTION_LOG_LIMIT = 100;

export interface AgentUpdateNotice {
  agentId: string;
  title: string;
  installed: string;
  latest: string;
  command: string;
}

interface ProviderHealthState {
  entries: Record<string, ProviderHealthEntry>;
  log: ConnectionLogEntry[];
  checking: boolean;
  updates: AgentUpdateNotice[];
  record: (entry: ProviderHealthEntry) => void;
  setChecking: (checking: boolean) => void;
  setUpdates: (updates: AgentUpdateNotice[]) => void;
  clear: () => void;
}

export const useProviderHealthStore = create<ProviderHealthState>((set) => ({
  entries: {},
  log: [],
  checking: false,
  updates: [],
  record: (entry) =>
    set((state) => ({
      entries: { ...state.entries, [entry.providerId]: entry },
      log: [
        { at: entry.checkedAt, providerId: entry.providerId, name: entry.name, origin: entry.origin, local: entry.local, outcome: entry.state === "ok" ? entry.reason : `${entry.state}: ${entry.reason}` },
        ...state.log,
      ].slice(0, CONNECTION_LOG_LIMIT),
    })),
  setChecking: (checking) => set({ checking }),
  setUpdates: (updates) => set({ updates }),
  clear: () => set({ entries: {}, log: [], checking: false, updates: [] }),
}));
