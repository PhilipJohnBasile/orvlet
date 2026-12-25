// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// This window's view of the LAN member relay (specs/lan-member-relay.md). Main owns the listeners;
// this store mirrors the last state Main sent and counts relayed requests per feature, so an open
// dialog re-reads its Local Host owner after a member acted.
import { create } from "zustand";
import type { LanRelayFeature, LanRelayState } from "@orvlet/shared";

interface LanRelayStore {
  state: LanRelayState | null;
  activity: Record<LanRelayFeature, number>;
  setState(state: LanRelayState): void;
  bump(feature: LanRelayFeature): void;
}

export const useLanRelayStore = create<LanRelayStore>((set) => ({
  state: null,
  activity: { guardian: 0, lesson: 0 },
  setState: (state) => set({ state }),
  bump: (feature) => set((current) => ({ activity: { ...current.activity, [feature]: current.activity[feature] + 1 } })),
}));
