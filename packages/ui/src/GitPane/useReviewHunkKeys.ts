// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Loads the hunk keys of the files in the current Review scope so the "n of N reviewed" counter, pruning and
// J navigation know every hunk, not only those of expanded files (specs/review-and-diff.md, "Keep triage").
import { useEffect, useMemo, useState } from "react";
import { fnv1aHex, parseGitFilePatch, type GitHunkSource } from "@orvlet/shared";
import type { IGitService } from "@orvlet/services";
import { computeHunkKeepKeys } from "@/GitPane/reviewKeeps.js";

export const REVIEW_HUNK_KEYS_FILE_LIMIT = 40;

export interface ReviewHunkKeyTarget {
  path: string;
  source: GitHunkSource;
}

/** path → current hunk keys, for files whose hunks have been read from the Host. */
export function useReviewHunkKeys(params: {
  gitService: Pick<IGitService, "getDiffHunks">;
  workspacePath: string;
  workspaceIdentity?: string;
  targets: readonly ReviewHunkKeyTarget[];
  /** Files of a read-only scope (commit, branch, last turn): hunks come from the loaded patch, not the Host. */
  patchTargets?: readonly { path: string; patch: string }[];
  revision: number;
}): Record<string, string[]> {
  const { gitService, workspacePath, workspaceIdentity, revision } = params;
  const signature = params.targets
    .slice(0, REVIEW_HUNK_KEYS_FILE_LIMIT)
    .map((target) => `${target.source}\u0000${target.path}`)
    .join("\u0001");
  const targets = useMemo<ReviewHunkKeyTarget[]>(
    () =>
      signature
        ? signature.split("\u0001").map((item) => {
            const [source, path] = item.split("\u0000");
            return { source: source as GitHunkSource, path: path ?? "" };
          })
        : [],
    [signature],
  );
  const [keys, setKeys] = useState<Record<string, string[]>>({});
  const patchTargets = params.patchTargets;
  const patchSignature = (patchTargets ?? []).map((target) => `${target.path}\u0000${fnv1aHex(target.patch)}`).join("\u0001");
  const [patchKeys, setPatchKeys] = useState<Record<string, string[]>>({});
  useEffect(() => {
    let disposed = false;
    void (async () => {
      const next: Record<string, string[]> = {};
      for (const target of (patchTargets ?? []).slice(0, 200)) {
        next[target.path] = await computeHunkKeepKeys(target.path, parseGitFilePatch(target.patch)?.hunks ?? []);
      }
      if (!disposed) setPatchKeys(next);
    })();
    return () => {
      disposed = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the patch signature
  }, [patchSignature]);

  useEffect(() => {
    let disposed = false;
    setKeys({});
    void (async () => {
      for (const target of targets) {
        try {
          const result = await gitService.getDiffHunks({
            workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            path: target.path,
            source: target.source,
          });
          if (disposed) return;
          if (result.status !== "ok") continue;
          const fileKeys = await computeHunkKeepKeys(target.path, result.file?.hunks ?? []);
          if (disposed) return;
          setKeys((current) => ({ ...current, [target.path]: fileKeys }));
        } catch {
          // The counter counts a file with unreadable hunks as one hunk.
        }
      }
    })();
    return () => {
      disposed = true;
    };
  }, [gitService, revision, targets, workspaceIdentity, workspacePath]);

  return useMemo(() => ({ ...keys, ...patchKeys }), [keys, patchKeys]);
}
