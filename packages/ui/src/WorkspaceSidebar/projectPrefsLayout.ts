// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pinned-first order and archived hiding for the sidebar's arranged project rows (row 3039).
// A project and the worktree rows nested under it move together. Pure.
import type { ArrangedProjectTab, WorktreeProjectTabLike } from "@/git-action-menu/worktreeProjectModel.js";
import { isProjectArchived, isProjectPinned, projectPrefKey, type ProjectPrefs } from "@/lib/projectPrefs.js";

type Entry = ArrangedProjectTab<WorktreeProjectTabLike>;

/** The key whose pin/archive state a row follows: its parent project when it is a nested worktree. */
function ownerKey(entry: Entry): string {
  return entry.worktree?.nested ? entry.worktree.info.parentProjectIdentity : projectPrefKey(entry.tab);
}

export function applyProjectPrefsToLayout<T extends Entry>(
  entries: readonly T[],
  prefs: ProjectPrefs | undefined,
): { visible: T[]; archived: T[] } {
  const visible: T[] = [];
  const archived: T[] = [];
  for (const entry of entries) {
    (isProjectArchived(prefs, ownerKey(entry)) ? archived : visible).push(entry);
  }
  // Pinned top-level projects first; each carries its nested worktrees. Stable within a group.
  const groups: T[][] = [];
  for (const entry of visible) {
    if (entry.worktree?.nested && groups.length > 0) groups[groups.length - 1]!.push(entry);
    else groups.push([entry]);
  }
  const pinned = groups.filter((group) => isProjectPinned(prefs, ownerKey(group[0]!)));
  const rest = groups.filter((group) => !isProjectPinned(prefs, ownerKey(group[0]!)));
  return { visible: [...pinned, ...rest].flat(), archived: archived.filter((entry) => entry.worktree === null) };
}
