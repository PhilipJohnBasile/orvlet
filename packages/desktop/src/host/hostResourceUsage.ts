import type { IOrvletAgentService } from "@orvlet/services/orvlet-agent/orvletAgent";
import {
  attributeHostProcessTree,
  createProcessResourceSampler,
  createProcessResourceTableReader,
  type ProcessResourceSampler,
} from "@orvlet/services/process/processResourceSampler";
import { HostResponseTypes } from "@orvlet/shared/channels";
import type {
  HostResourceUsageSnapshotRequestMessage,
  HostResourceUsageSnapshotResultResponse,
} from "@orvlet/shared/validation";

interface CreateHostResourceUsageResponderOptions {
  getAgentService: () => Pick<IOrvletAgentService, "collectLocalRuntimeChildProcesses"> | undefined;
  postMessage: (message: HostResourceUsageSnapshotResultResponse) => void;
  hostPid?: number;
  sampler?: ProcessResourceSampler;
  now?: () => number;
}

interface HostResourceUsageResponder {
  handleRequest(message: HostResourceUsageSnapshotRequestMessage): Promise<void>;
  cancelRequest(requestId: string): void;
}

/**
 * Resource Manager Host Side reactor is.
 * only when main Submit a sample once: Read the full processing table → to each local Agent to MCP The Child Process → by Host The tree belongs → back to post.
 * Execute a maximum of one round, not saved the sample bar; the window is closed and the result is not published late after the closure.
 */
export function createHostResourceUsageResponder(
  options: CreateHostResourceUsageResponderOptions,
): HostResourceUsageResponder {
  const hostPid = options.hostPid ?? process.pid;
  const now = options.now ?? Date.now;
  const sampler =
    options.sampler ??
    createProcessResourceSampler({ readTable: createProcessResourceTableReader() });
  let active: { requestId: string; controller: AbortController } | undefined;

  async function respond(
    message: HostResourceUsageSnapshotRequestMessage,
    signal: AbortSignal,
  ): Promise<void> {
    const [samples, agents] = await Promise.all([
      sampler.sample(signal).catch(() => undefined),
      options
        .getAgentService()
        ?.collectLocalRuntimeChildProcesses(signal)
        .catch(() => []) ?? Promise.resolve([]),
    ]);
    if (signal.aborted) return;
    const processes = samples
      ? attributeHostProcessTree({
          samples,
          hostPid,
          agents,
        })
      : [];
    // The Orvlet Engine is Main's child, outside this Host's tree; Main names its pid for one Host.
    const engine = message.enginePid !== undefined ? samples?.get(message.enginePid) : undefined;
    if (engine && !processes.some((row) => row.pid === engine.pid)) {
      processes.push({
        pid: engine.pid,
        name: "Orvlet Engine",
        category: "base",
        groupKey: "engine",
        groupLabel: "engine",
        cpuPercent: engine.cpuPercent,
        memoryBytes: engine.rssKb * 1024,
      });
    }
    options.postMessage({
      type: HostResponseTypes.ResourceUsageSnapshotResult,
      requestId: message.requestId,
      sampledAt: now(),
      processes,
    });
  }

  return {
    async handleRequest(message) {
      let current: typeof active;
      try {
        // Main Showing overtime does not represent the bottom end, cannot turn every second query into unlimited FIFO.
        if (active) {
          options.postMessage({
            type: HostResponseTypes.ResourceUsageSnapshotResult,
            requestId: message.requestId,
            sampledAt: now(),
            processes: [],
          });
          return;
        }
        current = { requestId: message.requestId, controller: new AbortController() };
        active = current;
        await respond(message, current.controller.signal);
      } catch {
        // Observation failure or withdrawal return failure only leaves the round and cannot be treated with unusual effects Host The life cycle.
      } finally {
        if (current && active === current) active = undefined;
      }
    },
    cancelRequest(requestId) {
      if (active?.requestId === requestId) active.controller.abort();
    },
  };
}
