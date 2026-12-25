import type { Logger } from "@orvlet/contracts";
import {
  createMemorySampleWriteGate,
  memoryUsageToSampleFields,
  MEMORY_SAMPLE_INTERVAL_MS,
  type MemorySample,
} from "@orvlet/shared";
import type { OrvletProtocolAgentServer } from "./server.js";

export interface ProtocolPeriodicMaintenance {
  stop(): void;
}

type MaintenanceServer = Pick<
  OrvletProtocolAgentServer,
  | "rebalanceResidentSessions"
  | "pruneSessionEventStores"
  | "pruneDetachedChildPublishers"
  | "collectMemoryDiagnostics"
>;

/**
 * Local, once-a-minute housekeeping for the protocol agent process: rebalance resident sessions,
 * prune event stores and detached child publishers, then write a gated memory line to the local log.
 * Nothing leaves the process. The timer is unref'd so it never keeps the agent alive, and a failure
 * in one step only skips that step for the current tick.
 */
export function startProtocolPeriodicMaintenance(
  server: MaintenanceServer,
  logger: Logger,
): ProtocolPeriodicMaintenance | undefined {
  const memoryDiagnosticsGate = createMemorySampleWriteGate();

  const tick = (): void => {
    try {
      server.rebalanceResidentSessions();
    } catch {
      // A failed rebalance is retried on the next tick.
    }
    try {
      // Prune first so the memory line reflects what remains after pruning.
      server.pruneSessionEventStores();
      server.pruneDetachedChildPublishers();
    } catch {
      // Pruning failures must not stop the memory diagnostics line.
    }
    try {
      const memorySample: MemorySample = {
        role: "agent_node",
        ...memoryUsageToSampleFields(process.memoryUsage()),
        counters: server.collectMemoryDiagnostics(),
      };
      const reason = memoryDiagnosticsGate.evaluate(memorySample, Date.now());
      if (reason) {
        const { role: _role, counters, ...memoryFields } = memorySample;
        logger.info("Process memory sample", {
          event: "orvlet_protocol.process.memory_sample",
          reason,
          ...memoryFields,
          counters,
        });
      }
    } catch {
      // A diagnostics failure only drops this tick's log line.
    }
  };

  let handle: ReturnType<typeof setInterval> | undefined;
  try {
    handle = setInterval(tick, MEMORY_SAMPLE_INTERVAL_MS);
    handle.unref?.();
  } catch {
    // Housekeeping is best effort; failing to schedule it must not change agent startup.
    return undefined;
  }

  return {
    stop() {
      if (!handle) {
        return;
      }
      clearInterval(handle);
      handle = undefined;
    },
  };
}
