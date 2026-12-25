import { useCallback, useEffect, useSyncExternalStore } from "react";
import { restrictedProfileEmbedDecision, type RestrictedEmbedDecision } from "@orvlet/shared/restricted-profile";
import type { RestrictedProfileChangeRequest, RestrictedProfileView } from "@orvlet/shared/restricted-profile-change";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

/**
 * The restricted profile of this Mac's Host (specs/restricted-profile.md), shared by every reader
 * in this window (Settings and each remote image) so the Host is asked once, again on focus and
 * after a change. The Host and Main enforce the profile; this view only labels what they decide.
 */
type SystemServiceLike = {
  getRestrictedProfile?: () => Promise<RestrictedProfileView>;
  changeRestrictedProfile?: (request: unknown) => Promise<RestrictedProfileView>;
};

let current: RestrictedProfileView | null = null;
let currentError: string | null = null;
let inFlight: Promise<void> | null = null;
let focusListening = false;
let lastService: SystemServiceLike | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): RestrictedProfileView | null {
  return current;
}

async function load(service: SystemServiceLike): Promise<void> {
  if (typeof service.getRestrictedProfile !== "function") return;
  inFlight ??= (async () => {
    try {
      current = await service.getRestrictedProfile!();
      currentError = null;
    } catch (cause) {
      currentError = "Could not read the restricted profile.";
      logger.warn("[restricted-profile] reading the profile failed", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      inFlight = null;
      emit();
    }
  })();
  await inFlight;
}

export interface RestrictedProfileHookState {
  view: RestrictedProfileView | null;
  /** The host does not offer the profile (an older host or the web build). */
  unavailable: boolean;
  error: string | null;
  change: (request: RestrictedProfileChangeRequest) => Promise<void>;
  embedDecision: (url: string) => RestrictedEmbedDecision;
}

export function useRestrictedProfile(): RestrictedProfileHookState {
  const systemService = (useOptionalBaseWorkspaceServices()?.systemService ?? null) as SystemServiceLike | null;
  const view = useSyncExternalStore(subscribe, snapshot, snapshot);
  const unavailable = typeof systemService?.getRestrictedProfile !== "function";

  useEffect(() => {
    if (!systemService || unavailable) return;
    lastService = systemService;
    if (!current) void load(systemService);
    if (!focusListening && typeof window !== "undefined") {
      focusListening = true;
      window.addEventListener("focus", () => {
        if (lastService) void load(lastService);
      });
    }
  }, [systemService, unavailable]);

  const change = useCallback(
    async (request: RestrictedProfileChangeRequest) => {
      if (typeof systemService?.changeRestrictedProfile !== "function") return;
      current = await systemService.changeRestrictedProfile(request);
      currentError = null;
      emit();
    },
    [systemService],
  );

  const embedDecision = useCallback(
    (url: string): RestrictedEmbedDecision =>
      view ? restrictedProfileEmbedDecision(view.state, url) : { allowed: true },
    [view],
  );

  return { view, unavailable, error: currentError, change, embedDecision };
}
