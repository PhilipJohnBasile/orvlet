import {
  git,
  gitOk,
  refuseExecutingConfig,
} from "./workspace-snapshot-git.js";

export async function pinWorkspaceSnapshot(root: string, ref: string, commit: string): Promise<void> {
  // Updating a ref runs reference-transaction hooks, which configuration can define (hook.*).
  await refuseExecutingConfig(root);
  await gitOk(root, ["update-ref", ref, commit]);
}

/** Removes snapshot refs; a ref that does not exist is ignored. */
export async function unpinWorkspaceSnapshots(root: string, refs: readonly string[]): Promise<void> {
  // Not while the repository names programs Git would run (hooks run on ref updates): the refs stay
  // and expire later.
  if (refs.length === 0) return;
  await refuseExecutingConfig(root);
  for (const ref of refs) {
    await git(root, ["update-ref", "-d", ref]);
  }
}

/** Snapshot commits older than this lose their refs (a stopped turn nobody resumed or discarded). */
export const SNAPSHOT_REF_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** Removes refs under refs/orvlet/snapshots/ whose snapshot is older than the maximum age. */
export async function pruneWorkspaceSnapshotRefs(root: string, now = Date.now()): Promise<string[]> {
  await refuseExecutingConfig(root);
  const listed = await git(root, ["for-each-ref", "--format=%(refname) %(committerdate:unix)", "refs/orvlet/snapshots/"]);
  if (listed.code !== 0) return [];
  const stale: string[] = [];
  for (const line of listed.stdout.split("\n")) {
    const [ref, seconds] = line.trim().split(" ");
    if (!ref || !seconds) continue;
    if (now - Number(seconds) * 1000 > SNAPSHOT_REF_MAX_AGE_MS) stale.push(ref);
  }
  await unpinWorkspaceSnapshots(root, stale);
  return stale;
}
