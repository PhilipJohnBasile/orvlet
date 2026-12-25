import { AsyncLocalStorage } from "node:async_hooks";

export type RemoteConnectionProgressLevel = "info" | "warn" | "error";

export interface RemoteConnectionProgressEvent {
  requestId: string;
  level: RemoteConnectionProgressLevel;
  args: unknown[];
  /** Structured keeper outcome of this connection (specs/ssh-remote-workspaces.md). */
  keeper?: RemoteConnectionKeeperState;
}

export interface RemoteConnectionKeeperState {
  /** True when the connection rejoined a remote server that kept running. */
  resumed: boolean;
  detachedMs?: number;
}

interface RemoteConnectionProgressStore {
  requestId: string;
  active: boolean;
}

/**
 * Remote connection logs generated within a shared host combination are each linked to their own requestId.
 *
 * After a remote connection's window-scoped host process label connects, it no longer represents a remote connection.
 * The main process cannot use shared stdout to determine which connection a log belongs to. AsyncLocalStorage keeps the calling chain,
 * and closes the report when the connection Promise settles, preventing long-lived streams' late logs from continuing to pollute the connection panel.
 */
export function createRemoteConnectionProgressContext(options: {
  emit: (event: RemoteConnectionProgressEvent) => void;
}) {
  const storage = new AsyncLocalStorage<RemoteConnectionProgressStore>();

  return {
    async run<T>(requestId: string, task: () => Promise<T>): Promise<T> {
      const store: RemoteConnectionProgressStore = { requestId, active: true };
      return storage.run(store, async () => {
        try {
          return await task();
        } finally {
          store.active = false;
        }
      });
    },

    report(level: RemoteConnectionProgressLevel, args: unknown[], keeper?: RemoteConnectionKeeperState): void {
      const store = storage.getStore();
      if (!store?.active) {
        return;
      }
      options.emit({ requestId: store.requestId, level, args, ...(keeper ? { keeper } : {}) });
    },
  };
}
