// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Layout of the sidebar's project list with the Settled shelf (specs/worktrees.md, "Settled shelf"): live
// rows keep their order, the settled worktree rows of a project move behind a collapsible "Settled" header
// placed after the project's last live worktree row. Pure.
import { worktreeProjectKey, type ArrangedProjectTab, type WorktreeProjectTabLike } from "@/git-action-menu/worktreeProjectModel.js";
import type { SettleDecision } from "@orvlet/shared/workspace-settle";

type Entry = ArrangedProjectTab<WorktreeProjectTabLike>;

export type SettledShelfLayoutItem<T extends Entry = Entry> =
  | { kind: "row"; entry: T }
  | { kind: "shelf"; parentTabId: string; parentLabel: string; count: number; expanded: boolean };

export interface SettledShelfLayout<T extends Entry = Entry> {
  items: SettledShelfLayoutItem<T>[];
  /** The ids of the rows that are drawn, for drag and drop (a collapsed shelf draws none). */
  sortableIds: string[];
}

/**
 * Only a worktree project listed under its open parent can be shelved, and only its decision counts: the
 * parent project and a worktree whose parent is not open always stay live.
 */
export function buildSettledShelfLayout<T extends Entry>(
  entries: readonly T[],
  decisions: ReadonlyMap<string, SettleDecision>,
  expandedShelves: ReadonlySet<string>,
): SettledShelfLayout<T> {
  const items: SettledShelfLayoutItem<T>[] = [];
  const sortableIds: string[] = [];
  let index = 0;
  while (index < entries.length) {
    const entry = entries[index]!;
    items.push({ kind: "row", entry });
    sortableIds.push(entry.tab.id);
    index += 1;
    if (entry.worktree !== null) continue;
    const parentKey = worktreeProjectKey(entry.tab);
    const shelved: T[] = [];
    while (index < entries.length) {
      const child = entries[index]!;
      if (!child.worktree?.nested || child.worktree.info.parentProjectIdentity !== parentKey) break;
      index += 1;
      if (decisions.get(worktreeProjectKey(child.tab))?.settled === true) {
        shelved.push(child);
      } else {
        items.push({ kind: "row", entry: child });
        sortableIds.push(child.tab.id);
      }
    }
    if (shelved.length > 0) {
      const expanded = expandedShelves.has(entry.tab.id);
      items.push({ kind: "shelf", parentTabId: entry.tab.id, parentLabel: entry.tab.label, count: shelved.length, expanded });
      if (expanded) {
        for (const child of shelved) {
          items.push({ kind: "row", entry: child });
          sortableIds.push(child.tab.id);
        }
      }
    }
  }
  return { items, sortableIds };
}
