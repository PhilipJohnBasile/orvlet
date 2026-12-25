import type { IProviderSettingsService, ProviderSettingsView } from "@orvlet/services";

type ProviderSettingsSnapshotListener = () => void;

export type ProviderSettingsState =
  | { status: "loading" }
  | { status: "ready"; view: ProviderSettingsView }
  | { status: "error"; error: Error };

let snapshot: ProviderSettingsState = { status: "loading" };
let connectionGeneration = 0;
let activeReload: (() => Promise<void>) | null = null;
const listeners = new Set<ProviderSettingsSnapshotListener>();

interface ProviderSettingsSnapshotConnection {
  readonly ready: Promise<void>;
  reload(): Promise<void>;
  dispose(): void;
}

export function getProviderSettingsSnapshot(): ProviderSettingsState {
  return snapshot;
}

export function subscribeProviderSettingsSnapshot(
  listener: ProviderSettingsSnapshotListener,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function reloadProviderSettingsSnapshot(): Promise<void> {
  return activeReload?.() ?? Promise.reject(new Error("Provider settings are not connected yet."));
}

export function connectProviderSettingsSnapshot(
  service: IProviderSettingsService,
): ProviderSettingsSnapshotConnection {
  connectionGeneration += 1;
  const generation = connectionGeneration;
  snapshot = { status: "loading" };
  publish();

  const commit = (view: ProviderSettingsView): void => {
    if (generation !== connectionGeneration) return;
    if (snapshot.status === "ready" && view.revision < snapshot.view.revision) return;
    if (snapshot.status === "ready" && snapshot.view.revision === view.revision) return;
    snapshot = { status: "ready", view };
    publish();
  };

  const read = async (): Promise<void> => {
    try {
      commit(await service.getView());
    } catch (cause) {
      if (generation !== connectionGeneration) throw cause;
      const error = cause instanceof Error ? cause : new Error(String(cause));
      // On success, keep Last Known Good; the first failure is an error to be re-tested.
      if (snapshot.status !== "ready") {
        snapshot = { status: "error", error };
        publish();
      }
      throw error;
    }
  };

  // Read first, then update, to avoid missing getView and Registry events between updates.
  const subscription = service.onDidChange(commit);
  const ready = read();
  activeReload = read;

  return {
    ready,
    reload: read,
    dispose() {
      subscription.dispose();
      if (generation === connectionGeneration) activeReload = null;
    },
  };
}

function publish(): void {
  for (const listener of listeners) listener();
}
