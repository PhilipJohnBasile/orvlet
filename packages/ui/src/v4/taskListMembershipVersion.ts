// Authorized version number for tasks-index to membership.
// sessions-index list activity and detail; task create/delete and pin/archive/unread organization
// and persistent tasks-index.sqlite; derived lists cannot be sessions; change detection is per-row or per-affiliate change.
// After a mutation is submitted, bump the version so all task-row left tables + session detail joins read and filter again.
import { useSyncExternalStore } from "react";

let version = 0;
const listeners = new Set<() => void>();

/** After a task row or membership mutation: notify all sessions-index derived lists to remove the left table. */
export function bumpTaskListMembershipVersion(): void {
  version += 1;
  for (const listener of [...listeners]) {
    listener();
  }
}

function subscribeTaskListMembershipVersion(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getTaskListMembershipVersion(): number {
  return version;
}

// The same workspace_task_list_changed will be linked through multiple subscription chains (useGlobalTaskList's
// shared subscription fan-out + useWorkspaceTaskLists' independent subscription; after crossing RPC, the Subject reference is deserialized and different)
// each bump happens once, while one membership mutation will trigger multiple rounds; this is keyed by the event key
// Deduplicate within a short window: the key includes the meta time field (updatedAt/unreadAt), ensuring only "the same event
// repeated submission" is merged; rapid successive mutations (pin→unpin) have different times and are not misleading.
// events without meta (bulk archive/group) cannot build a reliable key, so release directly without deduplication.
const BUMP_DEDUPE_WINDOW_MS = 500;
const BUMP_DEDUPE_MAX_KEYS = 256;
const recentBumpAtByKey = new Map<string, number>();

interface MembershipBumpEventLike {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId?: string;
  reason: string;
  taskMeta?: {
    updatedAt: number;
    unreadAt?: number;
  };
}

export function bumpTaskListMembershipVersionForWorkspaceEvent(
  event: MembershipBumpEventLike,
): void {
  if (!event.taskMeta || !event.taskId) {
    bumpTaskListMembershipVersion();
    return;
  }
  const workspaceKey = event.workspaceIdentity?.trim() || event.workspacePath;
  const dedupeKey = [
    workspaceKey,
    event.taskId,
    event.reason,
    event.taskMeta.updatedAt,
    event.taskMeta.unreadAt ?? "",
  ].join("::");
  const now = Date.now();
  const lastBumpAt = recentBumpAtByKey.get(dedupeKey);
  if (lastBumpAt !== undefined && now - lastBumpAt < BUMP_DEDUPE_WINDOW_MS) {
    return;
  }
  for (const [key, bumpedAt] of recentBumpAtByKey) {
    if (now - bumpedAt >= BUMP_DEDUPE_WINDOW_MS) {
      recentBumpAtByKey.delete(key);
    }
  }
  if (recentBumpAtByKey.size < BUMP_DEDUPE_MAX_KEYS) {
    recentBumpAtByKey.set(dedupeKey, now);
  }
  bumpTaskListMembershipVersion();
}

/** React-related: version number changes trigger heavy rendering (subscribe/get are module-level functions for referential stability). */
export function useTaskListMembershipVersion(): number {
  return useSyncExternalStore(subscribeTaskListMembershipVersion, getTaskListMembershipVersion);
}
