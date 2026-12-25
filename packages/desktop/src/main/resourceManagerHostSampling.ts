import type { UtilityProcess as ElectronUtilityProcess } from "electron";
import { randomUUID } from "node:crypto";
import {
  HostMessageTypes,
  type HostResourceUsageProcess,
  type HostResourceUsageSnapshotResultResponse,
} from "@orvlet/shared";

/**
 * Resource Manager main → Host instance fan-out.
 * Each requestId triggers one request per Host; over time only the latest Host round's result is applied, avoiding list flicker.
 */

/** Host instance fan-out wait limit */
const HOST_SNAPSHOT_TIMEOUT_MS = 900;

interface PendingHostRequest {
  label: string;
  cancel: () => void;
  resolve: (result: HostResourceUsageSnapshotResultResponse) => void;
}

const pendingHostRequests = new Map<string, PendingHostRequest>();
const requestIdByHost = new Map<string, string>();
const lastHostResults = new Map<string, HostResourceUsageProcess[]>();

/** desktopHostProcess received a Host callback */
export function resolveHostResourceUsageResult(
  label: string,
  result: HostResourceUsageSnapshotResultResponse,
): void {
  const pending = pendingHostRequests.get(result.requestId);
  // Results from before close/reopen cannot be written back to the new sampling session; requestId must also belong to the calling Host.
  if (!pending || pending.label !== label) return;
  lastHostResults.set(label, result.processes);
  pending.resolve(result);
}

/** Host clears its cache on exit */
export function forgetHostResourceUsage(label: string): void {
  const requestId = requestIdByHost.get(label);
  if (requestId) pendingHostRequests.get(requestId)?.cancel();
  lastHostResults.delete(label);
}

export function requestHostResourceUsage(
  label: string,
  child: Pick<ElectronUtilityProcess, "postMessage">,
  timeoutMs: number = HOST_SNAPSHOT_TIMEOUT_MS,
  signal?: AbortSignal,
  /** The Orvlet Engine's pid, for this Host to sample too (specs/orvlet-engine.md, Resource Manager). */
  enginePid?: number,
): Promise<HostResourceUsageProcess[]> {
  if (signal?.aborted) return Promise.resolve([]);
  // A timeout while waiting still repeats the same sampling round; a slow UI must not trigger an extra Host request.
  if (requestIdByHost.has(label)) return Promise.resolve(lastHostResults.get(label) ?? []);
  return new Promise((resolve) => {
    const requestId = randomUUID();
    const timer = setTimeout(() => {
      resolve(lastHostResults.get(label) ?? []);
    }, timeoutMs);
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      pendingHostRequests.delete(requestId);
      if (requestIdByHost.get(label) === requestId) requestIdByHost.delete(label);
    };
    const cancel = () => {
      finish();
      lastHostResults.delete(label);
      try {
        child.postMessage({ type: HostMessageTypes.ResourceUsageSnapshotCancel, requestId });
      } catch {
        /* The Host has been withdrawn, so no cancellation is needed. */
      }
      resolve([]);
    };
    requestIdByHost.set(label, requestId);
    pendingHostRequests.set(requestId, {
      label,
      cancel,
      resolve: (result) => {
        finish();
        resolve(result.processes);
      },
    });
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      child.postMessage({
        type: HostMessageTypes.ResourceUsageSnapshotRequest,
        requestId,
        ...(enginePid !== undefined ? { enginePid } : {}),
      });
    } catch {
      finish();
      resolve(lastHostResults.get(label) ?? []);
    }
  });
}

/**
 * The engine row's memory: Metal buffers are undercounted by a resident-size reading, so the larger
 * of it and the footprint the engine last reported (specs/orvlet-engine.md, Resource Manager). Pure.
 */
export function applyEngineFootprint(
  rows: HostResourceUsageProcess[],
  engine: { pid: number; footprintBytes?: number } | undefined,
): HostResourceUsageProcess[] {
  const footprint = engine?.footprintBytes;
  if (!engine || footprint === undefined) return rows;
  return rows.map((row) => (row.pid === engine.pid ? { ...row, memoryBytes: Math.max(row.memoryBytes, footprint) } : row));
}
