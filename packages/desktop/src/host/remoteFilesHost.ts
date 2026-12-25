/**
 * Remote Files on this window's Local Host (specs/remote-files.md). The implementation (ssh2,
 * WebDAV) loads on first use so Host startup does not load the SSH stack.
 */
import { join } from "node:path";
import type { IDisposable } from "@orvlet/rpc";
import type { IRemoteFilesService } from "@orvlet/services/remote-files/remoteFiles";
import {
  REMOTE_FILES_RPC_DYNAMIC_EVENTS,
  REMOTE_FILES_RPC_EVENTS,
  REMOTE_FILES_RPC_METHODS,
  isRemoteFilesShellId,
  parseRemoteFilesRpcArguments,
} from "@orvlet/shared/remoteFilesRpc";

type Implementation = import("@orvlet/server/remote/files/remoteFilesService.js").RemoteFilesService;

export interface RemoteFilesHostHandle {
  service: IRemoteFilesService;
  dispose(): void;
}

export function createRemoteFilesHost(options: {
  dataRoot: string;
  logger: { info(...args: unknown[]): void; warn(...args: unknown[]): void };
}): RemoteFilesHostHandle {
  let loading: Promise<Implementation> | null = null;
  let loaded: Implementation | null = null;
  let disposed = false;
  const load = (): Promise<Implementation> => {
    if (disposed) return Promise.reject(new Error("Remote Files is shutting down."));
    loading ??= import("@orvlet/server/remote/files/remoteFilesService.js").then(({ RemoteFilesService }) => {
      loaded = new RemoteFilesService({
        storageDir: join(options.dataRoot, "remote-files"),
        scheduleJobs: true,
        logger: { info: (message, details) => options.logger.info(message, details), warn: (message, details) => options.logger.warn(message, details) },
      });
      return loaded;
    });
    return loading;
  };
  // Scheduled sync jobs run only while the app runs; load once so the scheduler starts.
  setTimeout(() => {
    if (!disposed) void load().catch((error: unknown) => options.logger.warn("[remote-files] failed to start", error));
  }, 5_000).unref?.();

  const lazyEvent =
    (name: "onDidChangeTransfers" | "onDidChangeSyncJobs" | "onDidChangePortForwards" | "onDidChangeSessions") =>
    (listener: (value: never) => void): IDisposable => {
      let subscription: IDisposable | undefined;
      let stopped = false;
      void load().then((service) => {
        if (!stopped) subscription = (service[name] as (l: (value: never) => void) => IDisposable)(listener);
      });
      return {
        dispose() {
          stopped = true;
          subscription?.dispose();
        },
      };
    };

  // Only the public methods, with runtime-validated arguments (specs/remote-files.md,
  // "Untrusted servers"); internal methods such as dispose or runDueJobs are never reachable.
  const events = new Set<string>(REMOTE_FILES_RPC_EVENTS);
  const dynamicEvents = new Set<string>(REMOTE_FILES_RPC_DYNAMIC_EVENTS);
  const service = new Proxy({} as IRemoteFilesService, {
    get(_target, key) {
      if (typeof key !== "string") return undefined;
      if (events.has(key)) return lazyEvent(key as Parameters<typeof lazyEvent>[0]);
      if (dynamicEvents.has(key)) {
        // Dynamic events (per-shell output, exit, folder, status) are requested after openShell,
        // so the implementation is loaded by then.
        return (id: unknown) => {
          if (!loaded) throw new Error("Remote Files is not loaded.");
          if (!isRemoteFilesShellId(id)) throw new Error(`Invalid arguments for ${key}`);
          return (loaded as unknown as Record<string, (value: string) => unknown>)[key]!(id);
        };
      }
      if (!Object.hasOwn(REMOTE_FILES_RPC_METHODS, key)) return undefined;
      return async (...args: unknown[]) => {
        const validated = parseRemoteFilesRpcArguments(key, args);
        const implementation = await load();
        const method = (implementation as unknown as Record<string, (...values: unknown[]) => unknown>)[key]!;
        return method.apply(implementation, validated);
      };
    },
  });

  return {
    service,
    dispose() {
      disposed = true;
      void loaded?.dispose();
    },
  };
}
