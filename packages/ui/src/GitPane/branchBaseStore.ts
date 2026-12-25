// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The review target of a workspace (specs/review-and-diff.md, "Branch diff from the fork point"): the
// base the Branch scope compares against, kept per workspace in browser storage. It is a viewer
// convenience; it never changes how the workspace was created or any repository state.
export const BRANCH_BASE_STORAGE_PREFIX = "orvlet-review-branch-base:";
const MAX_BASE_CHARS = 200;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/** `workspaceIdentity?.trim() || workspacePath`, the workspace identity rule. */
export function branchBaseKey(workspacePath: string, workspaceIdentity?: string): string {
  return `${BRANCH_BASE_STORAGE_PREFIX}${workspaceIdentity?.trim() || workspacePath}`;
}

export function readBranchBase(storage: StorageLike | null, key: string): string {
  try {
    const value = storage?.getItem(key) ?? "";
    return value.length <= MAX_BASE_CHARS ? value : "";
  } catch {
    return "";
  }
}

export function writeBranchBase(storage: StorageLike | null, key: string, base: string): void {
  try {
    if (base) storage?.setItem(key, base.slice(0, MAX_BASE_CHARS));
    else if (storage?.removeItem) storage.removeItem(key);
    else storage?.setItem(key, "");
  } catch {
    // A convenience only.
  }
}
