import type { WorkspaceFileEntry } from "@orvlet/shared";
import { logger } from "@/logger.js";
import { unpackWorkspaceFileEntries } from "@orvlet/shared/workspaceFileEntriesCodec";
import {
  filterWorkspaceFileSearchCandidates,
  mapWorkspaceFileEntriesToSearchCandidates,
  type FilterWorkspaceFileSearchCandidatesOptions,
} from "./workspaceFileSearch.js";

/**
 * Workspace file search backend abstraction: where candidate scoring + top-K ordering is performed.
 *
 * Background: after the node_modules catalog is released, the number of candidates
 * can reach hundreds of thousands; scoring synchronously on the main thread takes 50-300ms per keystroke and blocks input—so it was moved into a Web Worker.
 * The same cannot be said for data transfer: cloning 37 thousand entries via postMessage takes ~471ms
 * and blocks the main thread synchronously (one of the main causes of the panel's entire window freezing for a few seconds), so the worker transmits changes
 * as a batch-packed string (measured ~31ms), and the worker internally builds candidates.
 *
 * Synchronization achieves two purposes: (1) a fallback path when the Worker is unavailable/fails, with behavior consistent with the historical version;
 * (2) injection into environments without a Web Worker (Node).
 */
export interface WorkspaceFileSearchFilterBackend {
  /** Updates the full candidate list (list) with a packed string + rootPath used to recover name/path; after the call, filter results are invalidated. */
  setPacked(packed: string, rootPath: string): void;
  /**
   * by query Filter and return in order entry List (represented back to the original object,≤limit The article).
   * Promise never reject: The end of the year ( setEntries or Updated filter After the analysis, null,
   * The calling party was abandoned.
   */
  filter(
    query: string,
    options: FilterWorkspaceFileSearchCandidatesOptions,
  ): Promise<WorkspaceFileEntry[] | null>;
  dispose(): void;
}

function createSyncWorkspaceFileSearchFilterBackend(): WorkspaceFileSearchFilterBackend {
  let candidates: ReturnType<typeof mapWorkspaceFileEntriesToSearchCandidates> = [];
  let byId: Map<string, WorkspaceFileEntry> = new Map();
  return {
    setPacked(packed, rootPath) {
      const entries = unpackWorkspaceFileEntries(packed, rootPath);
      candidates = mapWorkspaceFileEntriesToSearchCandidates(entries);
      byId = new Map(entries.map((entry) => [entry.relativePath, entry]));
    },
    filter(query, options) {
      return Promise.resolve(
        filterWorkspaceFileSearchCandidates(candidates, query, options)
          .map((candidate) => byId.get(candidate.id) ?? null)
          .filter((entry): entry is WorkspaceFileEntry => entry !== null),
      );
    },
    dispose() {
      candidates = [];
      byId = new Map();
    },
  };
}

export function createWorkerWorkspaceFileSearchFilterBackend(): WorkspaceFileSearchFilterBackend {
  // In the Node test environment (vitest node project), when no module worker is running, take the synchronous route directly;
  // In environments like jsdom that have document but no Worker implementation, fall back to the try/catch below.
  if (typeof document === "undefined") {
    return createSyncWorkspaceFileSearchFilterBackend();
  }
  let worker: Worker;
  try {
    worker = new Worker(new URL("./workspaceFileSearchFilter.worker.ts", import.meta.url), {
      type: "module",
      name: "orvlet-workspace-file-search",
    });
  } catch (error) {
    // Fallback path: for very old event loops or test environments that do not support module worker, fall back to synchronous scoring.
    logger.warn("[workspace-file-search] Worker Creation failed; fall back to synchronous filtering on the main thread", {
      error: error instanceof Error ? error.message : String(error),
    });
    return createSyncWorkspaceFileSearchFilterBackend();
  }

  let seq = 0;
  const pending = new Map<number, { resolve: (entries: WorkspaceFileEntry[] | null) => void }>();

  worker.onmessage = (
    event: MessageEvent<{ type: string; seq?: number; entries?: WorkspaceFileEntry[] }>,
  ) => {
    const data = event.data;
    if (data.type !== "result" || typeof data.seq !== "number") {
      return;
    }
    const waiter = pending.get(data.seq);
    if (!waiter) {
      return;
    }
    pending.delete(data.seq);
    waiter.resolve(Array.isArray(data.entries) ? data.entries : null);
  };

  worker.onerror = (event) => {
    // On fatal error: all in-flight requests are terminated (null), and subsequent filter calls will be retried;
    // Continuous failures are surfaced to the caller as empty results and do not affect input.
    logger.warn("[workspace-file-search] Worker Run failure, this round of filtration results are thrown away", {
      message: event.message,
    });
    for (const [, waiter] of pending) {
      waiter.resolve(null);
    }
    pending.clear();
  };

  return {
    setPacked(packed, rootPath) {
      seq += 1;
      for (const [, waiter] of pending) {
        waiter.resolve(null);
      }
      pending.clear();
      // Packed directly by Host side's listWorkspaceFiles (RPC returns a string, transmission at memcpy level,
      // renderer does not build all entries objects—testing structured cloning on 37 thousand entries takes 11-14s.
      worker.postMessage({ type: "entries", packed, rootPath });
    },
    filter(query, options) {
      seq += 1;
      const currentSeq = seq;
      return new Promise<WorkspaceFileEntry[] | null>((resolve) => {
        pending.set(currentSeq, { resolve });
        worker.postMessage({
          type: "filter",
          seq: currentSeq,
          query,
          options,
        });
      });
    },
    dispose() {
      seq += 1;
      for (const [, waiter] of pending) {
        waiter.resolve(null);
      }
      pending.clear();
      worker.terminate();
    },
  };
}
