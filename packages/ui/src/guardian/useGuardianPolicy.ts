// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The learner policy as this window sees it (specs/guardian-learner-profiles.md, "Enforcement"). Voice
// input and read aloud are window features, so the window hides them while a linked guardian turned
// voice off. The Local Host owns the policy; this hook reads it once per change and shares the answer.
import { useEffect } from "react";
import { create } from "zustand";
import type { GuardianPolicy } from "@orvlet/shared/guardian-policy";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useLanRelayStore } from "@/lan-relay/lanRelayStore.js";

interface GuardianPolicyStore {
  active: GuardianPolicy | null;
  readFor: number;
  set(active: GuardianPolicy | null, readFor: number): void;
}

const useGuardianPolicyStore = create<GuardianPolicyStore>((set) => ({
  active: null,
  readFor: -1,
  set: (active, readFor) => set({ active, readFor }),
}));

let inFlight: { activity: number; promise: Promise<void> } | null = null;

/** Re-read the policy (after the guardian dialog changed it, or a guardian acted). */
export function invalidateGuardianPolicy(): void {
  useGuardianPolicyStore.setState({ readFor: -1 });
}

export function useActiveGuardianPolicy(): GuardianPolicy | null {
  const service = useOptionalBaseWorkspaceServices()?.guardianService;
  const activity = useLanRelayStore((store) => store.activity.guardian);
  const readFor = useGuardianPolicyStore((store) => store.readFor);
  const active = useGuardianPolicyStore((store) => store.active);
  useEffect(() => {
    if (!service || readFor === activity) return;
    if (inFlight?.activity === activity) return;
    const promise = service
      .getState()
      .then((state) => useGuardianPolicyStore.getState().set(state.active, activity))
      .catch(() => useGuardianPolicyStore.getState().set(null, activity))
      .finally(() => {
        if (inFlight?.promise === promise) inFlight = null;
      });
    inFlight = { activity, promise };
  }, [service, activity, readFor]);
  return active;
}

/** True while a linked guardian turned voice off on this Mac. */
export function useGuardianVoiceOff(): boolean {
  return useActiveGuardianPolicy()?.controls.voice === "off";
}
