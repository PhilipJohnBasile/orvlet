// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Bounded passive reopen of live tasks on workspace open (specs/session-tab-strip.md, "Passive reopen").
// Pure selection; the tab store adds the tabs without selecting any of them.
import type { OpenTaskTarget } from "@/lib/openTaskTabs.js";

export const PASSIVE_REOPEN_LIMIT = 4;

export interface PassiveReopenCandidate extends OpenTaskTarget {
  /** Most recent activity, used for newest-first order. */
  updatedAt: number;
  /** The task is running or has background work. */
  live: boolean;
  /** Open to-do items, when the caller knows them. */
  openTodos?: number;
  archived?: boolean;
}

/**
 * Up to four live tasks (running, background work, or open to-dos), newest first; when none
 * qualifies, the single most recent task. Archived tasks never reopen.
 */
export function selectPassiveReopen(
  candidates: readonly PassiveReopenCandidate[],
  limit: number = PASSIVE_REOPEN_LIMIT,
): PassiveReopenCandidate[] {
  const open = candidates.filter((candidate) => !candidate.archived);
  const newestFirst = (left: PassiveReopenCandidate, right: PassiveReopenCandidate) =>
    right.updatedAt - left.updatedAt;
  const live = open
    .filter((candidate) => candidate.live || (candidate.openTodos ?? 0) > 0)
    .sort(newestFirst)
    .slice(0, Math.max(0, limit));
  if (live.length > 0) return live;
  const newest = [...open].sort(newestFirst)[0];
  return newest && limit > 0 ? [newest] : [];
}

/**
 * The workspace's task list is complete enough to choose from: a cached query covers the workspace and no
 * shard of it is partial or still loading. Choosing earlier would reopen only the tasks that happened to
 * arrive first.
 */
export function isWorkspaceTaskListSettled(
  results: Readonly<Record<string, { descriptor: { workspaceKeys: readonly string[] }; partial: boolean; loadingShardKeys: readonly string[] }>>,
  workspaceKey: string,
): boolean {
  return Object.values(results).some(
    (result) =>
      result.descriptor.workspaceKeys.includes(workspaceKey) && !result.partial && result.loadingShardKeys.length === 0,
  );
}
