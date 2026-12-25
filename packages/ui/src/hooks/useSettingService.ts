/**
 * useSettingService — service hook setup
 */
import { normalizeIdleCacheCompaction } from "@orvlet/shared/prompt-cache-idle";
import { useState, useEffect, useRef, useCallback, useSyncExternalStore } from "react";
import {
  APP_RUNTIME_PREFERENCES_CHANGED_BROADCAST_CHANNEL,
  normalizeAutoCompactStrategy,
  normalizeAutoCompactThresholdPercent,
  resolveAskUserQuestionAutoResolutionEnabled,
  type AppSettings,
  type AppSettingsPatch,
} from "@orvlet/shared";
import type { ISettingService } from "@orvlet/services";
import { useOptionalServices, useServices } from "./useServices.js";
import { useOptionalPlatform, usePlatform } from "./usePlatform.js";

type SettingsSnapshot = {
  settings: AppSettings | null;
  loading: boolean;
  error: unknown | null;
};

interface SettingsStore {
  snapshot: SettingsSnapshot;
  inflightRefresh: Promise<void> | null;
  readToken?: symbol;
  listeners: Set<(snapshot: SettingsSnapshot) => void>;
  /**
   * One platform "settings changed" subscription per platform bridge, shared by every hook of this
   * store (reference-counted). A subscription per hook instance added one IPC listener each and
   * exceeded the emitter's listener limit (MaxListenersExceededWarning at startup).
   */
  platformSubscriptions?: Map<object, { count: number; dispose: () => void }>;
}

// The SettingsPage outer layer and the model configuration page can each be linked to a separate Local/Remote Service;
// Sharing one snapshot/inflight would let one environment's update results overwrite another source of truth.
// Isolate the store per Service instance: components in the same environment share it, and writes from another environment are blocked.
const stores = new WeakMap<object, SettingsStore>();
let latestSettingsSnapshot: AppSettings | null = null;

/** Synchronous read of the most recently refreshed AppSettings snapshot in this window. */
export function getLatestSettingsSnapshot(): AppSettings | null {
  return latestSettingsSnapshot;
}
const unavailableSettingsStore: SettingsStore = {
  snapshot: {
    settings: null,
    loading: true,
    error: null,
  },
  inflightRefresh: null,
  listeners: new Set(),
};

function getSettingsStore(settingService: ISettingService | undefined): SettingsStore {
  if (
    !settingService ||
    (typeof settingService !== "object" && typeof settingService !== "function")
  ) {
    return unavailableSettingsStore;
  }
  const existing = stores.get(settingService);
  if (existing) {
    return existing;
  }
  const created: SettingsStore = {
    snapshot: {
      settings: null,
      loading: true,
      error: null,
    },
    inflightRefresh: null,
    listeners: new Set(),
  };
  stores.set(settingService, created);
  return created;
}

function emitSettingsSnapshot(store: SettingsStore) {
  if (store.snapshot.settings) {
    latestSettingsSnapshot = store.snapshot.settings;
  }
  for (const listener of store.listeners) {
    listener(store.snapshot);
  }
}

/** Shares one platform settings-changed listener among all hooks of a store; returns the release. */
function subscribeSettingsChanged(
  store: SettingsStore,
  platform: { onSettingsChanged?: (callback: () => void) => () => void },
  settingService: ISettingService | undefined,
): () => void {
  if (!platform.onSettingsChanged) return () => {};
  const subscriptions = (store.platformSubscriptions ??= new Map());
  let entry = subscriptions.get(platform);
  if (!entry) {
    const dispose = platform.onSettingsChanged(() => {
      void refreshSettingsStore(settingService);
    });
    entry = { count: 0, dispose };
    subscriptions.set(platform, entry);
  }
  entry.count += 1;
  const current = entry;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    current.count -= 1;
    if (current.count === 0 && subscriptions.get(platform) === current) {
      subscriptions.delete(platform);
      current.dispose();
    }
  };
}

async function refreshSettingsStore(settingService: ISettingService | undefined, afterWrite = false) {
  const store = getSettingsStore(settingService);
  if (!settingService) {
    return;
  }
  if (!afterWrite && store.inflightRefresh) {
    return store.inflightRefresh;
  }
  // A save must never join a read that started before the write or let it publish last.
  const token = Symbol();
  store.readToken = token;

  store.snapshot = {
    ...store.snapshot,
    loading: true,
    error: null,
  };
  emitSettingsSnapshot(store);

  store.inflightRefresh = (async () => {
    try {
      const result = await settingService.get();
      if (store.readToken !== token) return;
      store.snapshot = {
        settings: result,
        loading: false,
        error: null,
      };
      emitSettingsSnapshot(store);
    } catch (error) {
      if (store.readToken !== token) return;
      store.snapshot = {
        // Keep the old snapshot when reading settings fails, avoiding an update error that lowers the usable settings page to empty.
        settings: store.snapshot.settings,
        loading: false,
        error,
      };
      emitSettingsSnapshot(store);
    }
  })().finally(() => {
    if (store.readToken === token) store.inflightRefresh = null;
  });

  return store.inflightRefresh;
}

/** The Host owns directory migration. Only publish its new location once the move succeeds. */
export function useDataBaseDirUpdate() {
  const { settingService } = useServices();
  return useCallback(async (dir: string) => {
    await settingService.updateDataBaseDir(dir || undefined);
    await refreshSettingsStore(settingService, true);
  }, [settingService]);
}

/** Host-only preferences, including network fields, stay out of Main IPC. */
export function useLocalSettingsUpdate() {
  const { settingService } = useServices();
  return useCallback(async (patch: AppSettingsPatch) => {
    await settingService.update(patch);
    await refreshSettingsStore(settingService, true);
  }, [settingService]);
}

/** Accept and update the application settings */
export function useSettings() {
  const { broadcastService, settingService, orvletAgentService } = useServices();
  const platform = usePlatform();
  const settingsStore = getSettingsStore(settingService);
  const [snapshot, setSnapshot] = useState<SettingsSnapshot>(settingsStore.snapshot);

  const refresh = useCallback(async () => {
    await refreshSettingsStore(settingService);
  }, [settingService]);

  useEffect(() => {
    const listener = (nextSnapshot: SettingsSnapshot) => {
      setSnapshot(nextSnapshot);
    };

    settingsStore.listeners.add(listener);
    setSnapshot(settingsStore.snapshot);
    void refresh();

    return () => {
      settingsStore.listeners.delete(listener);
    };
  }, [refresh, settingsStore]);

  useEffect(
    () => subscribeSettingsChanged(settingsStore, platform, settingService),
    [platform, settingService, settingsStore],
  );

  const update = useCallback(
    async (patch: AppSettingsPatch) => {
      await settingService.update(patch);
      platform.syncAppSettings?.(patch);
      await refreshSettingsStore(settingService, true);
      if (
        typeof patch.askUserQuestionAutoResolutionEnabled === "boolean" ||
        typeof patch.modelIoFullRetentionEnabled === "boolean" ||
        typeof patch.autoCompactThresholdPercent === "number" ||
        typeof patch.autoCompactStrategy === "string" ||
        "attachmentTokenBudget" in patch ||
        "contextHandoffMaxChars" in patch ||
        "idleCacheCompaction" in patch
      ) {
        const preferences = {
          askUserQuestionAutoResolutionEnabled:
            patch.askUserQuestionAutoResolutionEnabled ??
            resolveAskUserQuestionAutoResolutionEnabled(settingsStore.snapshot.settings?.askUserQuestionAutoResolutionEnabled),
          modelIoFullRetentionEnabled:
            patch.modelIoFullRetentionEnabled ??
            settingsStore.snapshot.settings?.modelIoFullRetentionEnabled === true,
          autoCompactThresholdPercent: normalizeAutoCompactThresholdPercent(
            patch.autoCompactThresholdPercent ?? settingsStore.snapshot.settings?.autoCompactThresholdPercent,
          ),
          autoCompactStrategy: normalizeAutoCompactStrategy(
            patch.autoCompactStrategy ?? settingsStore.snapshot.settings?.autoCompactStrategy,
          ),
          attachmentTokenBudget:
            "attachmentTokenBudget" in patch
              ? (patch.attachmentTokenBudget ?? null)
              : (settingsStore.snapshot.settings?.attachmentTokenBudget ?? null),
          contextHandoffMaxChars:
            "contextHandoffMaxChars" in patch
              ? (patch.contextHandoffMaxChars ?? null)
              : (settingsStore.snapshot.settings?.contextHandoffMaxChars ?? null),
          idleCacheCompaction: normalizeIdleCacheCompaction(
            "idleCacheCompaction" in patch ? patch.idleCacheCompaction : settingsStore.snapshot.settings?.idleCacheCompaction,
          ),
        };
        const syncResults = await Promise.allSettled([
          orvletAgentService.syncAppRuntimePreferences(preferences),
        ]);
        const syncError = syncResults.find(
          (result): result is PromiseRejectedResult => result.status === "rejected",
        )?.reason;
        await broadcastService.send({
          channel: APP_RUNTIME_PREFERENCES_CHANGED_BROADCAST_CHANNEL,
          payload: preferences,
        });
        if (syncError) {
          throw syncError;
        }
      }
    },
    [broadcastService, settingService, settingsStore, orvletAgentService, platform],
  );

  return {
    settings: snapshot.settings,
    loading: snapshot.loading,
    error: snapshot.error,
    update,
    refresh,
  };
}

/**
 * Read-only settings for components that may render outside a ServiceProvider (for example in
 * isolated tests); returns null there and until the first snapshot.
 */
export function useOptionalSettingsSnapshot(): AppSettings | null {
  const settingService = useOptionalServices()?.settingService;
  const store = getSettingsStore(settingService);
  const platform = useOptionalPlatform();
  const subscribe = useCallback((onChange: () => void) => {
    if (!settingService) return () => {};
    store.listeners.add(onChange);
    const unsubscribe = platform ? subscribeSettingsChanged(store, platform, settingService) : undefined;
    if (!store.snapshot.settings) void refreshSettingsStore(settingService);
    return () => {
      store.listeners.delete(onChange);
      unsubscribe?.();
    };
  }, [platform, settingService, store]);
  return useSyncExternalStore(subscribe, () => store.snapshot.settings, () => null);
}

/** Visibility is a projection of the saved setting, including while settings load. */
export function useExperimentalWorkspaceTools(): boolean {
  return useOptionalSettingsSnapshot()?.experimentalWorkspaceTools === true;
}

/**
 * Writes a settings patch for components that may render outside a ServiceProvider (the patch is
 * dropped there): saves it, tells Main (`syncAppSettings`) and refreshes the shared snapshot.
 */
export function useOptionalSettingsUpdate(): (patch: AppSettingsPatch) => Promise<void> {
  const settingService = useOptionalServices()?.settingService;
  const platform = useOptionalPlatform();
  return useCallback(
    async (patch: AppSettingsPatch) => {
      if (!settingService) return;
      await settingService.update(patch);
      platform?.syncAppSettings?.(patch);
      await refreshSettingsStore(settingService, true);
    },
    [platform, settingService],
  );
}

/** Hook that syncs the latest project list */
export function useRecentProjects() {
  const { settings, loading, update } = useSettings();
  return {
    recentProjects: settings?.recentProjects ?? [],
    loading,
    addProject: async (path: string) => {
      const current = settings?.recentProjects ?? [];
      const updated = [path, ...current.filter((p) => p !== path)].slice(0, 10);
      await update({ recentProjects: updated });
    },
  };
}

/** The settings file state the Local Host reports (specs/settings-structure.md, "Settings file could not be read"). */
export type SettingsFileStatusView = Awaited<ReturnType<NonNullable<ISettingService["getSettingsFileStatus"]>>>;

export interface SettingsFileStatusState {
  /** Null until known, and when the Host cannot report it (no banner then). */
  status: SettingsFileStatusView | null;
  retrying: boolean;
  /** True until a retry can confirm both file status and a fresh settings read. */
  retryFailed: boolean;
  /** Reads the status again and refreshes the shared settings snapshot; never writes the file. */
  retry: () => Promise<void>;
}

/** Reads the settings file status when mounted and on Retry. */
export function useSettingsFileStatus(): SettingsFileStatusState {
  const settingService = useOptionalServices()?.settingService;
  const [status, setStatus] = useState<SettingsFileStatusView | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [retryFailed, setRetryFailed] = useState(false);
  const readStatus = useCallback(async (): Promise<SettingsFileStatusView | null> => {
    if (typeof settingService?.getSettingsFileStatus !== "function") return null;
    try {
      return await settingService.getSettingsFileStatus();
    } catch {
      return null;
    }
  }, [settingService]);
  const request = useRef(0);
  useEffect(() => {
    const id = ++request.current;
    setStatus(null);
    setRetryFailed(false);
    setRetrying(false);
    void readStatus().then((next) => {
      if (id === request.current) setStatus(next);
    });
    return () => { request.current++; };
  }, [readStatus]);
  const retry = useCallback(async () => {
    const id = ++request.current;
    setRetrying(true);
    try {
      const next = await readStatus();
      if (id !== request.current) return;
      if (!settingService || next?.unreadable !== false) {
        if (next?.unreadable) setStatus(next);
        setRetryFailed(true);
        return;
      }
      // Do not accept an earlier read that started before the user repaired the file.
      const store = getSettingsStore(settingService);
      if (store.inflightRefresh) await store.inflightRefresh;
      if (id !== request.current) return;
      await refreshSettingsStore(settingService, true);
      // A save can replace this read. Judge the one that actually owns the snapshot.
      while (id === request.current && store.inflightRefresh) await store.inflightRefresh;
      if (id !== request.current) return;
      if (store.snapshot.loading || store.snapshot.error !== null || !store.snapshot.settings) {
        setRetryFailed(true);
        return;
      }
      setStatus(next);
      setRetryFailed(false);
    } finally {
      if (id === request.current) setRetrying(false);
    }
  }, [readStatus, settingService]);
  return { status, retrying, retryFailed, retry };
}
