// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 JetBrains s.r.o.
// Modified by Orvlet: adapted from ThinkRail apps/web/src/panels/mergePrefs.ts (JetBrains/thinkrail at
// ebf5b9611c02aafb43cca936fe4e8d05d7f8997f, Apache-2.0). Storage is injected and keyed by workspace identity; ThinkRail transport and branding removed.
// Merge dialog preferences (specs/pr-follow-up-actions.md): only the methods the repository allows,
// the last method used per project preselected (squash, merge, rebase fallback order) and the
// "delete branch" choice remembered. Preferences live in per-viewer browser storage only.

export type MergeMethod = "squash" | "merge" | "rebase";

export interface MergePrefs {
  method?: MergeMethod;
  deleteBranch?: boolean;
  /** Per-project override of "Remove agent credits when merging" (row 3050); absent means follow the setting. */
  removeAgentCredits?: boolean;
}

export const MERGE_METHOD_ORDER: readonly MergeMethod[] = ["squash", "merge", "rebase"];
const METHODS = new Set<string>(MERGE_METHOD_ORDER);

type PrefsStorage = Pick<Storage, "getItem" | "setItem">;

function storageKey(projectKey: string): string {
  return `orvlet.merge-pr:${projectKey}`;
}

export function loadMergePrefs(storage: PrefsStorage | null, projectKey: string): MergePrefs {
  try {
    const raw: unknown = JSON.parse(storage?.getItem(storageKey(projectKey)) ?? "null");
    if (typeof raw !== "object" || raw === null) return {};
    const { method, deleteBranch, removeAgentCredits } = raw as Record<string, unknown>;
    return {
      ...(typeof method === "string" && METHODS.has(method) ? { method: method as MergeMethod } : {}),
      ...(typeof deleteBranch === "boolean" ? { deleteBranch } : {}),
      ...(typeof removeAgentCredits === "boolean" ? { removeAgentCredits } : {}),
    };
  } catch {
    return {};
  }
}

export function saveMergePrefs(storage: PrefsStorage | null, projectKey: string, prefs: MergePrefs): void {
  try {
    storage?.setItem(storageKey(projectKey), JSON.stringify(prefs));
  } catch {
    // Browser storage can be blocked; the choice is then simply not remembered.
  }
}

/** The repository's allowed methods in fallback order; all three when the repository did not report any. */
export function allowedMergeMethods(reported: readonly MergeMethod[] | undefined): MergeMethod[] {
  if (!reported || reported.length === 0) return [...MERGE_METHOD_ORDER];
  return MERGE_METHOD_ORDER.filter((method) => reported.includes(method));
}

export function defaultMergeMethod(allowed: readonly MergeMethod[], remembered?: MergeMethod): MergeMethod {
  if (remembered && allowed.includes(remembered)) return remembered;
  return allowed[0] ?? "squash";
}
