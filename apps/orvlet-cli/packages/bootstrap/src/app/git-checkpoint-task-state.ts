// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// What the session store knows of a task, for the Git step checkpoint orphan sweep (row 3408,
// specs/trajectory-time-travel-row3408.md, "Expiry and cleanup").
import type { SessionId } from "@orvlet/contracts";
import type { CheckpointTaskState } from "../orvlet-protocol/git-checkpoint-sweep.js";

const SESSION_ENTRY_GIT_STEP_CHECKPOINT = "runtime/git_step_checkpoint";

interface TaskStore {
  getSession?(sessionID: SessionId): Promise<unknown>;
  sessionEntries?(input: { sessionID: SessionId; type?: string }): Promise<Array<{ data: unknown }>>;
}

/**
 * A ref segment is the task id with unsafe characters replaced; only a segment that is a plain id can
 * be looked up. Anything else, or a store that cannot answer, is "unknown" (only expiry applies).
 */
export async function checkpointTaskState(store: TaskStore | undefined, segment: string): Promise<CheckpointTaskState> {
  if (!store?.getSession || segment.startsWith("h--") || !/^[A-Za-z0-9_-]{1,120}$/u.test(segment)) return "unknown";
  const session = await store.getSession(segment as SessionId);
  // Another session database can share this Git store. Only an admitted deletion proves removal.
  if (!session) return "unknown";
  if (!store.sessionEntries) return { exists: true, keys: null };
  const entries = await store.sessionEntries({ sessionID: segment as SessionId, type: SESSION_ENTRY_GIT_STEP_CHECKPOINT });
  const keys = new Set<string>();
  for (const entry of entries) {
    const key = (entry.data as { key?: unknown } | null)?.key;
    if (typeof key === "string") keys.add(key);
  }
  return { exists: true, keys };
}
