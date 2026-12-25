import type { Socket } from "node:net";
import type { ServiceCollection } from "@orvlet/services";
import { detachLocalTerminals, refreshServiceRuntimePreferences } from "@orvlet/services/node";
import { helloAckMessageSchema, sanitizeHelloAckRuntimeEnv } from "@orvlet/shared";
import { createStdioServer, wrapDuplexStreams } from "../stdio.js";

/**
 * Starts one RPC server on an accepted keeper peer socket:
 * - validates and applies allowlisted non-secret `runtimeEnv` from `orvlet-hello-ack` so changed
 *   settings reach the running keeper without restarting it;
 * - on connection stop, disposes RPC subscriptions and marks remaining unsubscribed live local PTYs
 *   as abandoned so the next client can list and reclaim them with their scrollback.
 */
export function createKeeperConnectionServer(
  services: ServiceCollection,
  socket: Socket,
  ack: Record<string, unknown>,
  log: (...args: unknown[]) => void,
): { stop(): Promise<void> } {
  const parsedAck = helloAckMessageSchema.safeParse(ack);
  if (parsedAck.success && parsedAck.data.runtimeEnv) {
    const sanitized = sanitizeHelloAckRuntimeEnv(parsedAck.data.runtimeEnv);
    const refreshedKeys = Object.keys(sanitized);
    if (refreshedKeys.length > 0) {
      log("refreshing keeper runtime environment keys:", refreshedKeys.join(", "));
      void refreshServiceRuntimePreferences(services, sanitized).catch((error: unknown) => {
        log("keeper runtime preferences refresh failed", error instanceof Error ? error.message : error);
      });
    }
  }
  return createStdioServer(services, wrapDuplexStreams(socket, socket), {
    onStop: () => {
      detachLocalTerminals(services);
    },
  });
}
