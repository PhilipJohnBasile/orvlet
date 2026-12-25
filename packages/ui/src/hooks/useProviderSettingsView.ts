import { useCallback, useEffect, useReducer, useRef, useState, useSyncExternalStore } from "react";
import type { IProviderSettingsService, ProviderSettingsView } from "@orvlet/services";
import { logger } from "@/logger.js";
import {
  getProviderSettingsSnapshot,
  reloadProviderSettingsSnapshot,
  subscribeProviderSettingsSnapshot,
  type ProviderSettingsState,
} from "@/lib/providerSettingsSnapshot.js";
import {
  SETTINGS_FIRST_LOAD_DEADLINE_MS,
  SettingsLoadTimeoutError,
  startSettingsLoadDeadline,
} from "@/lib/settingsLoadDeadline.js";

interface ProviderSettingsRead {
  state: ProviderSettingsState;
  reload(): void;
}

interface ProviderSettingsServiceRead extends ProviderSettingsRead {
  /** The submitted mutation returns the authoritative view; it does not rely on the onDidChange event expression to override the UI. */
  commit(view: ProviderSettingsView): void;
}

export function useProviderSettingsView(): ProviderSettingsRead {
  const state = useSyncExternalStore(
    subscribeProviderSettingsSnapshot,
    getProviderSettingsSnapshot,
    getProviderSettingsSnapshot,
  );
  return {
    state,
    reload: useCallback(() => {
      void reloadProviderSettingsSnapshot().catch((error) => {
        logger.warn("[ProviderSettings] Repeat the root Environment failed", { error });
      });
    }, []),
  };
}

interface OwnedProviderSettingsState {
  service: IProviderSettingsService;
  state: ProviderSettingsState;
}

/** The settings editor reads the target Environment from the current ServiceProvider, and explicitly surfaces failures and retries. */
export function useProviderSettingsServiceView(
  service: IProviderSettingsService,
): ProviderSettingsServiceRead {
  const [reloadVersion, reload] = useReducer((value: number) => value + 1, 0);
  const [owned, setOwned] = useState<OwnedProviderSettingsState>({
    service,
    state: { status: "loading" },
  });
  const ownedRef = useRef(owned);
  ownedRef.current = owned;
  const serviceRef = useRef(service);
  serviceRef.current = service;
  const generationRef = useRef(0);
  const latestRevisionRef = useRef(-1);
  const visibleState = owned.service === service ? owned.state : ({ status: "loading" } as const);

  const commitView = useCallback(
    (view: ProviderSettingsView): boolean => {
      // When the remote workspace is attached, the old mutation may return later than the new Service.
      // Only the latest revision of the current Service is accepted, preventing an old Environment from overwriting the new page.
      if (serviceRef.current !== service || ownedRef.current.service !== service) {
        return false;
      }
      const current = ownedRef.current.state;
      const currentRevision = current.status === "ready" ? current.view.revision : -1;
      const latestRevision = Math.max(currentRevision, latestRevisionRef.current);
      if (view.revision < latestRevision) {
        return false;
      }
      // When an event and a mutation response show the same revision, record it in the registry to avoid repeated rendering.
      if (view.revision === latestRevision && current.status === "ready") {
        return false;
      }
      latestRevisionRef.current = view.revision;
      setOwned({ service, state: { status: "ready", view } });
      return true;
    },
    [service],
  );

  useEffect(() => {
    generationRef.current += 1;
    const generation = generationRef.current;
    const previous = ownedRef.current;
    const retainedReady =
      previous.service === service && previous.state.status === "ready" ? previous.state : null;
    setOwned({ service, state: retainedReady ?? { status: "loading" } });
    latestRevisionRef.current = retainedReady?.view.revision ?? -1;
    let hasReadyView = retainedReady !== null;
    const commit = (view: ProviderSettingsView): void => {
      if (generation !== generationRef.current) return;
      if (commitView(view)) {
        hasReadyView = true;
      }
    };
    const subscription = service.onDidChange(commit);
    let readSettled = false;
    void service.getView().then(
      (view) => {
        readSettled = true;
        commit(view);
      },
      (cause) => {
        readSettled = true;
        if (generation !== generationRef.current) return;
        const error = cause instanceof Error ? cause : new Error(String(cause));
        logger.warn("[ProviderSettings] Loading provider settings failed", { error });
        if (!hasReadyView) setOwned({ service, state: { status: "error", error } });
      },
    );
    // Never leave the page on "Loading" indefinitely: after the deadline show Retry. A late view still
    // replaces the error through commit().
    const disposeDeadline = startSettingsLoadDeadline(
      () => readSettled || hasReadyView,
      () => {
        if (generation !== generationRef.current || hasReadyView) return;
        const error = new SettingsLoadTimeoutError("Provider settings", SETTINGS_FIRST_LOAD_DEADLINE_MS);
        logger.warn("[ProviderSettings] Loading provider settings timed out");
        setOwned({ service, state: { status: "error", error } });
      },
    );
    return () => {
      generationRef.current += 1;
      disposeDeadline();
      subscription.dispose();
    };
  }, [commitView, reloadVersion, service]);

  return {
    state: visibleState,
    reload: useCallback(() => reload(), []),
    commit: useCallback(
      (view: ProviderSettingsView) => {
        commitView(view);
      },
      [commitView],
    ),
  };
}
