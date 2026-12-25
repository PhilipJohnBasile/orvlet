// SPDX-License-Identifier: Apache-2.0
// Automatic local repository favicon discovery (specs/sidebar-organization.md, row 3306).
// Probes allowlisted favicon paths via `IFileService.checkFilesExist` in bounded <=15-path batches,
// selects the highest-precedence match via `resolveAutoRepoFaviconCandidate`, reads bytes through
// `IFileService.readMediaPreview` with `withinRoot`, and caches results per workspace identity.
import { useEffect, useState } from "react";
import type { IFileService } from "@orvlet/services";
import {
  AUTO_REPO_FAVICON_CANDIDATES,
  resolveAutoRepoFaviconCandidate,
} from "@/lib/projectPrefs.js";

const CHECK_EXISTS_BATCH_LIMIT = 15;
const MAX_FAVICON_BYTES = 128 * 1024;
const MAX_CACHE_ENTRIES = 128;

export type AutoRepoFaviconFileService = Pick<IFileService, "checkFilesExist" | "readMediaPreview">;

const faviconCache = new Map<string, string | null>();
const inFlightProbes = new Map<string, Promise<string | null>>();

function joinWorkspaceCandidatePath(workspacePath: string, relativePath: string): string {
  const usesBackslash = workspacePath.includes("\\") && !workspacePath.includes("/");
  const sep = usesBackslash ? "\\" : "/";
  const trimmedRoot = workspacePath.replace(/[\\/]+$/u, "");
  const normalizedRel = usesBackslash ? relativePath.replaceAll("/", "\\") : relativePath;
  return `${trimmedRoot}${sep}${normalizedRel}`;
}

function setCachedFavicon(cacheKey: string, value: string | null): void {
  if (faviconCache.has(cacheKey)) {
    faviconCache.delete(cacheKey);
  } else if (faviconCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = faviconCache.keys().next().value;
    if (oldest !== undefined) faviconCache.delete(oldest);
  }
  faviconCache.set(cacheKey, value);
}

/**
 * Resolves the first existing allowlisted repository favicon inside `workspacePath` as a
 * `data:image/...` URI using `fileService`. Returns `null` when none exists or cannot be read.
 */
export async function discoverAutoRepoFaviconDataUrl(params: {
  readonly workspacePath: string;
  readonly fileService: AutoRepoFaviconFileService;
}): Promise<string | null> {
  const workspacePath = params.workspacePath.trim();
  if (!workspacePath) return null;

  const existingRelativePaths: string[] = [];
  for (let start = 0; start < AUTO_REPO_FAVICON_CANDIDATES.length; start += CHECK_EXISTS_BATCH_LIMIT) {
    const batch = AUTO_REPO_FAVICON_CANDIDATES.slice(start, start + CHECK_EXISTS_BATCH_LIMIT);
    const fullPaths = batch.map((rel) => joinWorkspaceCandidatePath(workspacePath, rel));
    let checks: Array<{ path: string; exists: boolean }>;
    try {
      checks = await params.fileService.checkFilesExist({ paths: fullPaths });
    } catch {
      return null;
    }
    for (let i = 0; i < batch.length; i += 1) {
      if (checks[i]?.exists) existingRelativePaths.push(batch[i]!);
    }
    // Candidates are ordered by precedence; stop before a second IPC batch if one already matched.
    if (existingRelativePaths.length > 0) break;
  }

  const chosen = resolveAutoRepoFaviconCandidate(existingRelativePaths);
  if (!chosen) return null;

  try {
    const preview = await params.fileService.readMediaPreview({
      path: joinWorkspaceCandidatePath(workspacePath, chosen),
      maxBytes: MAX_FAVICON_BYTES,
      withinRoot: workspacePath,
    });
    if (!preview.mediaType.startsWith("image/") || !preview.dataBase64) return null;
    return `data:${preview.mediaType};base64,${preview.dataBase64}`;
  } catch {
    return null;
  }
}

export function clearAutoRepoFaviconCacheForTests(): void {
  faviconCache.clear();
  inFlightProbes.clear();
}

/**
 * Discovers an automatic repository favicon for a local project row when no explicit `projectPrefs`
 * icon is set. Keyed by `workspaceKey` so distinct workspaces never collide on path alone.
 */
export function useAutoRepoFavicon(params: {
  readonly workspaceKey: string;
  readonly workspacePath: string;
  readonly enabled: boolean;
  readonly fileService: AutoRepoFaviconFileService | undefined;
}): string | null {
  const cacheKey = `${params.workspaceKey}\u0000${params.workspacePath}`;
  const [faviconUrl, setFaviconUrl] = useState<string | null>(() =>
    params.enabled ? (faviconCache.get(cacheKey) ?? null) : null,
  );

  useEffect(() => {
    if (!params.enabled || !params.fileService || !params.workspacePath.trim()) {
      setFaviconUrl(null);
      return;
    }
    if (faviconCache.has(cacheKey)) {
      setFaviconUrl(faviconCache.get(cacheKey) ?? null);
      return;
    }
    let cancelled = false;
    let pending = inFlightProbes.get(cacheKey);
    if (!pending) {
      pending = discoverAutoRepoFaviconDataUrl({
        workspacePath: params.workspacePath,
        fileService: params.fileService,
      })
        .then((resolved) => {
          setCachedFavicon(cacheKey, resolved);
          return resolved;
        })
        .finally(() => {
          inFlightProbes.delete(cacheKey);
        });
      inFlightProbes.set(cacheKey, pending);
    }
    void pending.then((resolved) => {
      if (!cancelled) setFaviconUrl(resolved);
    });
    return () => {
      cancelled = true;
    };
  }, [cacheKey, params.enabled, params.fileService, params.workspacePath]);

  return params.enabled ? faviconUrl : null;
}
