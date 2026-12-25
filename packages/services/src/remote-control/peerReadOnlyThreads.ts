/**
 * Bounded, sanitized read-only thread summary projection for linked peers
 * (specs/peer-environments.md, "Read-only remote thread browsing with one-click Connect").
 *
 * Strictly preserves `workspaceIdentity?.trim() || workspacePath` separation without ever
 * mounting a write session or merging remote threads across distinct identities.
 */
import type { RemoteTaskSummary } from "@orvlet/shared";
import {
  PEER_READONLY_THREADS_MAX,
  type PeerReadOnlyThreadSummary,
} from "@orvlet/shared/peer-environments";

function sanitizeLine(raw: string, max: number): string {
  const cleaned = raw.replace(/\p{Cc}+/gu, " ").replace(/\s+/gu, " ").trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

export interface PeerThreadProjectionInput {
  threadId: string;
  title: string;
  workspaceIdentity?: string | undefined;
  workspacePath?: string | undefined;
  project?: string | undefined;
  remote: boolean;
  status: PeerReadOnlyThreadSummary["status"];
  updatedAt: number;
}

/**
 * Projects raw host thread entries into bounded, sanitized read-only summaries.
 * Identity is strictly `workspaceIdentity?.trim() || workspacePath?.trim()` (never merged across
 * differing identities even when paths or project labels match).
 */
export function projectPeerReadOnlyThreads(input: {
  peerThreads?: readonly PeerThreadProjectionInput[] | undefined;
  tasks?: readonly RemoteTaskSummary[] | undefined;
  max?: number | undefined;
}): { threads: PeerReadOnlyThreadSummary[]; truncated: boolean } {
  const limit = Math.max(1, Math.min(PEER_READONLY_THREADS_MAX, input.max ?? PEER_READONLY_THREADS_MAX));
  const source: PeerThreadProjectionInput[] =
    input.peerThreads && input.peerThreads.length > 0
      ? [...input.peerThreads]
      : (input.tasks ?? []).map((task) => ({
          threadId: task.taskId,
          title: task.title,
          workspaceIdentity: task.remote ? `remote-project:${task.project}` : `project:${task.project}`,
          project: task.project,
          remote: task.remote,
          status: task.status,
          updatedAt: task.since,
        }));

  // Deduplicate strictly by `(workspaceIdentity, threadId)` — never merge distinct identities.
  const seen = new Set<string>();
  const normalized: PeerReadOnlyThreadSummary[] = [];
  for (const item of source) {
    const threadId = item.threadId.trim().slice(0, 512);
    const identity = (item.workspaceIdentity?.trim() || item.workspacePath?.trim() || "").slice(0, 4096);
    if (!threadId || !identity) continue;
    const dedupeKey = `${identity}\u0000${threadId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const title = sanitizeLine(item.title || "Untitled thread", 200) || "Untitled thread";
    const project = item.project ? sanitizeLine(item.project, 200) : undefined;
    normalized.push({
      threadId,
      title,
      workspaceIdentity: identity,
      ...(project ? { project } : {}),
      remote: Boolean(item.remote),
      status: item.status,
      updatedAt: Math.max(0, Math.round(item.updatedAt)),
    });
  }

  normalized.sort(
    (left, right) =>
      right.updatedAt - left.updatedAt ||
      left.workspaceIdentity.localeCompare(right.workspaceIdentity) ||
      left.threadId.localeCompare(right.threadId),
  );

  const truncated = normalized.length > limit;
  return {
    threads: truncated ? normalized.slice(0, limit) : normalized,
    truncated,
  };
}
