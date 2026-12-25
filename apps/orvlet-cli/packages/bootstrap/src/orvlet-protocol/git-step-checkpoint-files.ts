// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Reading and removing Git step checkpoints (row 3408, specs/trajectory-time-travel-row3408.md).
// Checkpoints live in Orvlet's own store (git-checkpoint-store.ts), never in the user's repository.
// Every call goes through the snapshot Git runner: hardened, no hooks, no filters or text
// conversion, no network.
import type { GitCheckpointFile } from "@orvlet/core";
import { createHash } from "node:crypto";
import type { SessionId } from "@orvlet/contracts";
import { checkpointStoreRoot, locateCheckpointStore, readStoreMarker, storeGit, type CheckpointStore } from "./git-checkpoint-store.js";
import { requestCheckpointSweep } from "./git-checkpoint-sweep.js";

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** A file's content in a checkpoint commit; the size is checked before the bytes are read. */
export async function readCheckpointFile(
  root: string,
  commit: string,
  path: string,
  maxBytes: number,
  storeRoot = checkpointStoreRoot(),
): Promise<GitCheckpointFile> {
  if (!OBJECT_ID.test(commit) || !path) throw new Error("Invalid checkpoint file reference.");
  const store = await existingCheckpointStore(root, storeRoot);
  if (!store) throw new Error("This checkpoint can no longer be read completely.");
  // The tree entry first: absent, a folder or a submodule (gitlink) is not a file of the checkpoint.
  const listed = await storeGit(store, ["ls-tree", "-z", commit, "--", `:(literal)${path}`]);
  if (listed.code !== 0) throw new Error("This checkpoint can no longer be read completely.");
  const entry = listed.stdout.split("\0").find((line) => line.endsWith(`\t${path}`));
  const [, kind = "", oid = ""] = entry?.split("\t")[0]?.split(" ") ?? [];
  if (kind !== "blob" || !OBJECT_ID.test(oid)) return { kind: "absent" };
  // Listed but unreadable: an object the user's repository has since pruned. Never shown as deleted.
  const size = await storeGit(store, ["cat-file", "-s", oid]);
  if (size.code !== 0) throw new Error("This checkpoint can no longer be read completely.");
  if (Number(size.stdout.trim()) > maxBytes) return { kind: "tooLarge" };
  const blob = await storeGit(store, ["cat-file", "blob", oid]);
  if (blob.code !== 0) throw new Error("This checkpoint can no longer be read completely.");
  if (blob.stdout.includes("\u0000")) return { kind: "binary" };
  return { kind: "text", content: blob.stdout };
}

/** The store of the repository at `root` when Orvlet already made one for it; null otherwise. */
export async function existingCheckpointStore(root: string, storeRoot = checkpointStoreRoot()): Promise<CheckpointStore | null> {
  try {
    const store = await locateCheckpointStore(root, storeRoot);
    const marker = await readStoreMarker(store.dir);
    return marker && marker.commonDir === store.commonDir ? store : null;
  } catch {
    return null;
  }
}

/** The first parent of a checkpoint commit: the HEAD it was taken against, or null. */
export async function checkpointParent(store: Pick<CheckpointStore, "dir">, commit: string): Promise<string | null> {
  if (!OBJECT_ID.test(commit)) return null;
  const parent = await storeGit(store, ["rev-parse", "--verify", "--quiet", `${commit}^1`]);
  const value = parent.stdout.trim();
  return parent.code === 0 && OBJECT_ID.test(value) ? value : null;
}

/** The checkpoint refs of one task in a store. */
export async function listCheckpointRefs(store: Pick<CheckpointStore, "dir">, sessionId: string): Promise<string[]> {
  const prefix = `refs/orvlet/checkpoints/${checkpointRefSegment(sessionId)}/`;
  const listed = await storeGit(store, ["for-each-ref", "--format=%(refname)", prefix]);
  if (listed.code !== 0) throw new Error("The checkpoint refs could not be listed.");
  return listed.stdout.split("\n").map((line) => line.trim()).filter((ref) => ref.startsWith(prefix));
}

/** Deletes refs from a store; returns how many could not be deleted. */
export async function deleteStoreRefs(store: Pick<CheckpointStore, "dir">, refs: readonly string[]): Promise<number> {
  let failed = 0;
  for (const ref of refs) {
    if ((await storeGit(store, ["update-ref", "-d", ref])).code !== 0) failed += 1;
  }
  return failed;
}

/**
 * Removes the checkpoint refs of one task from the repository's store; the store's sweep removes the
 * objects later. Throws when a ref could not be deleted (the sweep retries it).
 */
export async function deleteCheckpointRefs(root: string, sessionId: string, storeRoot = checkpointStoreRoot()): Promise<number> {
  const store = await existingCheckpointStore(root, storeRoot);
  if (!store) throw new Error("The checkpoint store is unavailable.");
  const refs = await listCheckpointRefs(store, sessionId);
  const failed = await deleteStoreRefs(store, refs);
  if (failed > 0) throw new Error(`${failed} checkpoint refs could not be deleted.`);
  return refs.length;
}

/** A task id as one ref path segment. */
export function checkpointRefSegment(value: string): string {
  // A plain id is used as it is, so the sweep can look the task up; any other id gets a hashed name
  // (never mistaken for a plain id, so the sweep leaves it to expiry).
  if (/^[A-Za-z0-9_-]{1,120}$/u.test(value) && !value.startsWith("h--")) return value;
  return `h--${createHash("sha256").update(value).digest("hex").slice(0, 40)}`;
}

const SESSION_ENTRY_GIT_STEP_CHECKPOINT = "runtime/git_step_checkpoint";

interface CheckpointEntryStore {
  sessionEntries?(input: { sessionID: SessionId; type?: string }): Promise<Array<{ data: unknown }>>;
}

/**
 * The repositories that hold checkpoint refs of these tasks, read from their session entries. Called
 * before the tasks are deleted (the entries go with them).
 */
export async function checkpointRepositoriesOf(
  store: CheckpointEntryStore,
  sessionIds: readonly string[],
): Promise<Array<{ sessionId: string; root: string }>> {
  if (!store.sessionEntries) return [];
  const found: Array<{ sessionId: string; root: string }> = [];
  for (const sessionId of new Set(sessionIds)) {
    const entries = await store.sessionEntries({ sessionID: sessionId as SessionId, type: SESSION_ENTRY_GIT_STEP_CHECKPOINT });
    const roots = new Set<string>();
    for (const entry of entries) {
      const root = (entry.data as { git?: { root?: unknown } } | null)?.git?.root;
      if (typeof root === "string" && root.length > 0) roots.add(root);
    }
    for (const root of roots) found.push({ sessionId, root });
  }
  return found;
}

/**
 * Removes the checkpoint refs of deleted tasks (specs/trajectory-time-travel-row3408.md, "Cleanup").
 * A repository that is gone or refuses (its configuration names programs Git would run) keeps its refs;
 * the count of removed refs and the refusals are returned for the caller's log.
 */
export async function removeCheckpointRefsOf(
  repositories: ReadonlyArray<{ sessionId: string; root: string }>,
): Promise<{ removed: number; failed: number }> {
  let removed = 0;
  let failed = 0;
  for (const { sessionId, root } of repositories) {
    try {
      removed += await deleteCheckpointRefs(root, sessionId);
    } catch {
      failed += 1;
    }
  }
  return { removed, failed };
}

/**
 * Runs a task deletion and then removes the Git step checkpoint refs of every deleted session
 * (specs/trajectory-time-travel-row3408.md, "Cleanup"). The repositories are read from the session
 * entries first, since the entries go with the deletion.
 */
export async function deleteWithCheckpointRefs<T extends { sessionIds: string[] }>(
  store: CheckpointEntryStore & { listSessionDeletionTree?(sessionId: SessionId): Promise<readonly string[]> },
  sessionId: string,
  remove: () => Promise<T>,
  deletionTree?: readonly string[],
): Promise<T & { checkpointRefs: { removed: number; failed: number } }> {
  // Checkpoint metadata is optional. The admitted deletion still owns the exact set of deleted ids.
  let repositories: Awaited<ReturnType<typeof checkpointRepositoriesOf>> = [];
  let lookupFailed = false;
  try {
    const tree = deletionTree ?? await store.listSessionDeletionTree?.(sessionId as SessionId) ?? [sessionId];
    repositories = await checkpointRepositoriesOf(store, tree);
  } catch {
    lookupFailed = true;
  }
  const result = await remove();
  const deleted = new Set(result.sessionIds.map(String));
  const checkpointRefs = await removeCheckpointRefsOf(repositories.filter((entry) => deleted.has(entry.sessionId)));
  if (lookupFailed) checkpointRefs.failed += 1;
  if (checkpointRefs.failed > 0 || repositories.length === 0) requestCheckpointSweep();
  return { ...result, checkpointRefs };
}
