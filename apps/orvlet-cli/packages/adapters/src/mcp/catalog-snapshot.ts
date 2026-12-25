// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { Logger } from "@orvlet/contracts";
import {
  mergeCatalogIntoSnapshot,
  type McpServerToolSnapshot,
  type McpToolCatalogPublication,
} from "./tool-catalog-cache.js";

/** Count descriptors only when a task actually reads the pooled snapshot (specs/mcp-list-caching.md). */
export function createCatalogSnapshotReader(logger?: Pick<Logger, "info">) {
  const reads = new WeakMap<McpToolCatalogPublication, Set<string>>();
  return (raw: Record<string, McpServerToolSnapshot>, publication: McpToolCatalogPublication | undefined) => {
    const snapshot = mergeCatalogIntoSnapshot(raw, publication);
    if (!logger || !publication) return snapshot;
    let observed = reads.get(publication);
    if (!observed) reads.set(publication, observed = new Set());
    for (const [name, row] of Object.entries(raw)) {
      if (row.status.transport !== "stdio" || row.status.status !== "connecting" || row.tools?.length || observed.has(name)) continue;
      observed.add(name);
      // Only mergeCatalogIntoSnapshot can populate an empty connecting row here.
      logger.info("MCP connecting snapshot read", {
        event: "mcp.catalog.snapshot",
        cachedToolCount: snapshot[name]?.tools?.length ?? 0,
      });
    }
    return snapshot;
  };
}
