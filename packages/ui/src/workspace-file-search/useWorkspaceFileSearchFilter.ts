import { useEffect, useRef, useState } from "react";
import type { WorkspaceFileEntry } from "@orvlet/shared";
import {
  createWorkerWorkspaceFileSearchFilterBackend,
  type WorkspaceFileSearchFilterBackend,
} from "./workspaceFileSearchFilterBackend.js";

interface UseWorkspaceFileSearchFilterOptions {
  requireQuery?: boolean;
  limit?: number;
}

interface WorkspaceFileSearchFilterState {
  /** Filter and refine the original entry list by query (regularly). */
  items: WorkspaceFileEntry[];
  /**
   * The current query's filter is still in flight (a case Worker callers can't judge
   * and should treat as "results unknown"), avoiding errors triggered by short empty lists.
   */
  filtering: boolean;
}

/**
 * Workspace-shared gateway for file search filters: candidate scoring runs in a Web Worker (falling back to synchronous main thread),
 * returning the list of hit entries. @ File candidates and file-tree search share the same semantics.
 *
 * Timing contract:
 * - entries change (indicating a rebuild) clears the old filter results first, so stale results don't bleed into the new index;
 * - a query change aborts the in-flight backend request via seq (resolving null);
 * - the main thread no longer builds the Map/candidates (37,000 entries measured ~630ms of synchronous blocking,
 *   all now moved into the worker); the component disposes the worker on unmount.
 */
export function useWorkspaceFileSearchFilterEntries(
  packed: string,
  query: string,
  options: UseWorkspaceFileSearchFilterOptions,
  rootPath: string,
): WorkspaceFileSearchFilterState {
  const backendRef = useRef<WorkspaceFileSearchFilterBackend | null>(null);
  if (backendRef.current === null) {
    backendRef.current = createWorkerWorkspaceFileSearchFilterBackend();
  }
  const [items, setItems] = useState<WorkspaceFileEntry[]>([]);
  const [filtering, setFiltering] = useState(false);

  useEffect(() => {
    const backend = backendRef.current;
    if (!backend) {
      return;
    }
    // Index rebuild: clear the old results (new-index filtering hasn't run yet), then push the full candidate count (packed and direct).
    setItems([]);
    backend.setPacked(packed, rootPath);
  }, [backendRef, packed, rootPath]);

  useEffect(() => {
    const backend = backendRef.current;
    if (!backend) {
      return;
    }
    let cancelled = false;
    setFiltering(true);
    void backend.filter(query, options).then((result) => {
      if (cancelled) {
        return;
      }
      setFiltering(false);
      if (result === null) {
        // In-flight results (index rebuild or update) keep the current filtered items unchanged.
        return;
      }
      setItems(result);
    });
    return () => {
      cancelled = true;
    };
    // entries must be a dependency: on a rebuild (setEntries), the filter must be rerun, otherwise the result
    // ends up stuck on the old index's empty list (the previously deleted entryMap chain).
    // options is a new object literal on every render; spread its fields as dependencies so filtering doesn't rerun on every render.
  }, [backendRef, options.limit, options.requireQuery, packed, query, rootPath]);

  useEffect(() => {
    return () => {
      backendRef.current?.dispose();
      backendRef.current = null;
    };
  }, [backendRef]);

  return { items, filtering };
}
