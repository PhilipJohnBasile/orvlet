/**
 * Previewable folder synchronization models, validation and algorithms.
 * See specs/folder-sync.md for specification details.
 */

import { z } from "zod";

export type SyncDirection = "source-to-destination" | "destination-to-source";

export type SyncAction = "create" | "update" | "delete" | "skip";

export interface FileMeta {
  relativePath: string;
  size: number;
  mtimeMs: number;
  isDirectory?: boolean;
}

export const folderSyncOptionsSchema = z.object({
  direction: z.enum(["source-to-destination", "destination-to-source"]).default("source-to-destination"),
  deleteOrphans: z.boolean().default(false),
  skipRules: z.array(z.string().min(1)).default([
    ".git",
    "node_modules",
    ".DS_Store",
    "dist",
    "*.log",
    "*.tmp",
  ]),
});

export type FolderSyncOptions = z.infer<typeof folderSyncOptionsSchema>;

export interface FolderSyncPlanEntry {
  relativePath: string;
  action: SyncAction;
  reason: string;
  sourceSize?: number;
  destinationSize?: number;
  sourceMtime?: string;
  destinationMtime?: string;
}

export interface FolderSyncSummary {
  totalEvaluated: number;
  filesToCreate: number;
  filesToUpdate: number;
  filesToDelete: number;
  filesSkipped: number;
  bytesToTransfer: number;
}

export interface FolderSyncPlan {
  id: string;
  createdAt: string;
  sourceRoot: string;
  destinationRoot: string;
  options: FolderSyncOptions;
  entries: FolderSyncPlanEntry[];
  summary: FolderSyncSummary;
}

export interface FolderSyncExecutionResult {
  planId: string;
  startedAt: string;
  completedAt: string;
  status: "completed" | "partial_failure" | "failed";
  completedCount: number;
  failedCount: number;
  errors: Array<{ path: string; error: string }>;
}

/**
 * Checks if a relative path matches any of the skip rules / globs.
 */
export function matchesSkipRules(relativePath: string, skipRules: readonly string[]): boolean {
  const normalized = relativePath.replace(/\\/g, "/");
  const segments = normalized.split("/");

  for (const rule of skipRules) {
    const trimmed = rule.trim();
    if (!trimmed) continue;

    // Check glob wildcards
    if (trimmed.startsWith("*.")) {
      const ext = trimmed.slice(1);
      if (normalized.endsWith(ext)) return true;
    } else if (segments.includes(trimmed) || normalized === trimmed) {
      return true;
    }
  }
  return false;
}

/**
 * Generates an immutable FolderSyncPlan comparing source and destination file sets.
 */
export function generateFolderSyncPlan(
  sourceRoot: string,
  destinationRoot: string,
  sourceFiles: readonly FileMeta[],
  destinationFiles: readonly FileMeta[],
  options: FolderSyncOptions,
): FolderSyncPlan {
  const entries: FolderSyncPlanEntry[] = [];
  const destMap = new Map<string, FileMeta>();
  for (const f of destinationFiles) {
    destMap.set(f.relativePath, f);
  }

  const seenDestPaths = new Set<string>();
  let bytesToTransfer = 0;
  let filesToCreate = 0;
  let filesToUpdate = 0;
  let filesToDelete = 0;
  let filesSkipped = 0;

  for (const src of sourceFiles) {
    if (src.isDirectory) continue;
    seenDestPaths.add(src.relativePath);

    // Skip rules check
    if (matchesSkipRules(src.relativePath, options.skipRules)) {
      entries.push({
        relativePath: src.relativePath,
        action: "skip",
        reason: "Matched ignore pattern",
        sourceSize: src.size,
      });
      filesSkipped += 1;
      continue;
    }

    const dst = destMap.get(src.relativePath);
    if (!dst) {
      entries.push({
        relativePath: src.relativePath,
        action: "create",
        reason: "File does not exist on destination",
        sourceSize: src.size,
        sourceMtime: new Date(src.mtimeMs).toISOString(),
      });
      filesToCreate += 1;
      bytesToTransfer += src.size;
    } else {
      // Comparison: check size and mtime difference
      const sizeDiffers = src.size !== dst.size;
      const srcNewer = src.mtimeMs > dst.mtimeMs + 1000;

      if (sizeDiffers || srcNewer) {
        entries.push({
          relativePath: src.relativePath,
          action: "update",
          reason: srcNewer ? "Source file is newer" : "File size differs",
          sourceSize: src.size,
          destinationSize: dst.size,
          sourceMtime: new Date(src.mtimeMs).toISOString(),
          destinationMtime: new Date(dst.mtimeMs).toISOString(),
        });
        filesToUpdate += 1;
        bytesToTransfer += src.size;
      } else {
        entries.push({
          relativePath: src.relativePath,
          action: "skip",
          reason: "Identical size and timestamp",
          sourceSize: src.size,
          destinationSize: dst.size,
        });
        filesSkipped += 1;
      }
    }
  }

  // Check destination orphans
  if (options.deleteOrphans) {
    for (const dst of destinationFiles) {
      if (dst.isDirectory) continue;
      if (!seenDestPaths.has(dst.relativePath)) {
        if (matchesSkipRules(dst.relativePath, options.skipRules)) {
          continue;
        }
        entries.push({
          relativePath: dst.relativePath,
          action: "delete",
          reason: "Destination orphan (not in source)",
          destinationSize: dst.size,
          destinationMtime: new Date(dst.mtimeMs).toISOString(),
        });
        filesToDelete += 1;
      }
    }
  }

  const summary: FolderSyncSummary = {
    totalEvaluated: entries.length,
    filesToCreate,
    filesToUpdate,
    filesToDelete,
    filesSkipped,
    bytesToTransfer,
  };

  return {
    id: `sync-plan-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    createdAt: new Date().toISOString(),
    sourceRoot,
    destinationRoot,
    options,
    entries,
    summary,
  };
}

/**
 * Filters sync plan entries by search query and action filter.
 */
export function filterSyncPlanEntries(
  entries: readonly FolderSyncPlanEntry[],
  query = "",
  actionFilter: SyncAction | "all" = "all",
): FolderSyncPlanEntry[] {
  const q = query.trim().toLowerCase();
  return entries.filter((e) => {
    if (actionFilter !== "all" && e.action !== actionFilter) {
      return false;
    }
    if (q && !e.relativePath.toLowerCase().includes(q) && !e.reason.toLowerCase().includes(q)) {
      return false;
    }
    return true;
  });
}
