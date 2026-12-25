import type { Logger, McpPort } from "@orvlet/contracts";
import type { McpConnectionPool } from "@orvlet/adapters/mcp";
import type { SqliteSessionStore } from "@orvlet/adapters/storage";
import { closeSessionStore } from "../app/session-store.js";
import type { NodeReplBrowserBroker } from "../app/node-repl-browser-broker.js";
import type { ProtocolPeriodicMaintenance } from "./periodic-maintenance.js";
import type { OrvletProtocolAgentServer } from "./server.js";

const DEFAULT_CLEANUP_BUDGET_MS = 1_200;
const CLEANUP_STEP_BUDGET_MS = 400;

export async function cleanupProtocolRuntime(options: {
  logger: Logger;
  deadlineAt?: number;
  server?: Pick<OrvletProtocolAgentServer, "shutdown" | "disposeProjections">;
  periodicMaintenance?: Pick<ProtocolPeriodicMaintenance, "stop">;
  nodeReplBrowserBroker?: Pick<NodeReplBrowserBroker, "close">;
  mcpPort?: Pick<McpPort, "close">;
  mcpConnectionPool?: Pick<McpConnectionPool, "close">;
  sessionStore?: SqliteSessionStore;
  providerRegistryRuntime?: { dispose(): unknown };
  /** Purges this process's temporary chats before the store closes (specs/temporary-chat.md). */
  purgeOwnTemporarySessions?: () => Promise<unknown>;
}): Promise<void> {
  const deadline = options.deadlineAt ?? Date.now() + DEFAULT_CLEANUP_BUDGET_MS;
  const step = async (resource: string, cleanup: () => unknown | Promise<unknown>) => {
    let timeout: NodeJS.Timeout | undefined;
    try {
      // Shared absolute deadline; a failure/hang does not prevent the remaining resources from being tried, nor does it continue.
      await Promise.race([
        Promise.resolve().then(cleanup),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Protocol cleanup timed out")),
            Math.max(0, Math.min(CLEANUP_STEP_BUDGET_MS, deadline - Date.now())),
          );
        }),
      ]);
    } catch (error) {
      options.logger.warn(`Orvlet Protocol ${resource} shutdown failed`, {
        errorType: error instanceof Error ? error.name : typeof error,
        event: `orvlet_protocol.${resource}.shutdown.failed`,
        module: "bootstrap.orvlet_protocol",
      });
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  };
  await step("maintenance", () => options.periodicMaintenance?.stop());
  await step("sessions", () => options.server?.shutdown());
  await step("projections", () => options.server?.disposeProjections());
  await Promise.all([
    step("node_repl_browser_broker", () => options.nodeReplBrowserBroker?.close()),
    // cannot be in the same finally within await: port when hanging pool Must still get close.
    step("mcp", () => options.mcpPort?.close()),
    step("mcp_pool", () => options.mcpConnectionPool?.close()),
  ]);
  await step("temporary_sessions", () => options.purgeOwnTemporarySessions?.());
  await Promise.all([
    step("session_store", () => {
      if (options.sessionStore) closeSessionStore(options.sessionStore);
    }),
    step("provider_registry", () => options.providerRegistryRuntime?.dispose()),
  ]);
}
