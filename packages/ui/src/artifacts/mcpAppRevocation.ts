/**
 * Revocation of MCP App instances when their server goes away (specs/mcp-apps.md, "Stateful
 * interactions and negotiated capabilities", row 1538). Watches this window's MCP configuration and
 * status listing: when a server of the current workspace that was enabled and not failed becomes
 * disabled, is removed, or reports `disconnected`/`error`, every app instance of that server in that
 * workspace is revoked in the window store (mounts turn stale with a reason, staged context, the
 * Include choice and instance state are dropped). A transient `connecting`/`unknown` status and a
 * switch to another project are not revocations. Task deletion revokes through
 * `removeTaskFromTaskCaches`.
 */
import type { McpServerStatus } from "@orvlet/shared";
import { useMcpStore } from "@/store/mcpStore.js";
import { mcpAppInstanceStore, type McpAppInstanceStore } from "./mcpAppInstanceStore.js";

/** The part of the MCP settings store the watcher reads. */
export interface McpAppRevocationSourceState {
  currentProjectPath: string;
  currentWorkspaceIdentity?: string;
  isConfigLoaded: boolean;
  enabledStates: Record<string, boolean>;
  servers: ReadonlyArray<{ id: string; name: string; enabled: boolean; status?: McpServerStatus }>;
}

export interface McpAppRevocationSource {
  getState(): McpAppRevocationSourceState;
  subscribe(listener: () => void): () => void;
}

interface LiveServers {
  workspaceKey: string;
  names: ReadonlySet<string>;
}

function liveServers(state: McpAppRevocationSourceState): LiveServers | null {
  if (!state.isConfigLoaded) return null;
  const workspaceKey = state.currentWorkspaceIdentity?.trim() || state.currentProjectPath;
  if (!workspaceKey) return null;
  const names = new Set<string>();
  for (const server of state.servers) {
    if (!server.enabled || state.enabledStates[server.id] === false) continue;
    if (server.status === "disconnected" || server.status === "error") continue;
    names.add(server.name);
  }
  return { workspaceKey, names };
}

/** Starts watching; returns the function that stops it. */
export function watchMcpAppServerRevocation(
  store: McpAppInstanceStore,
  source: McpAppRevocationSource,
): () => void {
  let previous = liveServers(source.getState());
  return source.subscribe(() => {
    const next = liveServers(source.getState());
    if (!next) return;
    if (previous && previous.workspaceKey === next.workspaceKey) {
      for (const name of previous.names) {
        if (next.names.has(name)) continue;
        store.revoke(
          { workspaceKey: next.workspaceKey, serverName: name },
          `${name} was disabled, removed or disconnected in this window's MCP settings`,
        );
      }
    }
    previous = next;
  });
}

let windowWatcherStarted = false;

/** The window's watcher over its MCP settings store; started once, for the window's lifetime. */
export function ensureMcpAppServerRevocationWatcher(): void {
  if (windowWatcherStarted) return;
  windowWatcherStarted = true;
  watchMcpAppServerRevocation(mcpAppInstanceStore, useMcpStore);
}
