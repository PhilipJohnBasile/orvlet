import {
  lstat,
  mkdtemp,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type WorkspaceSnapshot,
  type WorkspaceSnapshotChange,
  WorkspaceSnapshotRefusedError,
  type RestoreWorkspaceResult,
  type WorkspaceRestorePlan,
  WorkspaceRestoreRefusedError,
} from "./workspace-snapshot-contracts.js";
import {
  gitOk,
  attributeEnv,
  refuseExecutingConfig,
} from "./workspace-snapshot-git.js";
import {
  readUncapturedPaths,
  captureWorkspaceSnapshot,
  diffWorkspaceSnapshots,
} from "./workspace-snapshot-capture.js";
import {
  sameContent,
  snapshotPaths,
  foldName,
  checkAllPaths,
} from "./workspace-snapshot-paths.js";

export async function planWorkspaceRestore(
  folder: string,
  target: string,
  expected?: { root: string; scope: string },
): Promise<WorkspaceRestorePlan> {
  let undo: WorkspaceSnapshot | null;
  try {
    undo = await captureWorkspaceSnapshot(folder, "Orvlet snapshot before restoring files");
  } catch (error) {
    if (error instanceof WorkspaceSnapshotRefusedError) throw new WorkspaceRestoreRefusedError(error.message);
    throw error;
  }
  if (!undo) throw new WorkspaceRestoreRefusedError("This project is not a Git work tree.");
  if (expected && (undo.root !== expected.root || undo.scope !== expected.scope)) {
    throw new WorkspaceRestoreRefusedError("The project folder moved since the snapshot; nothing was restored.");
  }
  const all = await diffWorkspaceSnapshots(undo.root, undo.commit, target, undo.scope);
  // Only paths proven absent at the target are deleted: one the target left out (ignored or
  // skipped when it was taken) may have existed then, so it is left untouched.
  const uncapturedAtTarget = all.some((change) => change.status === "deleted")
    ? await readUncapturedPaths(undo.root, target)
    : [];
  if (uncapturedAtTarget === null) {
    throw new WorkspaceRestoreRefusedError(
      "Nothing was restored: the snapshot does not record which files it left out, so it cannot tell which files to delete.",
    );
  }
  // Compared by folded name: on this Mac a left-out `Secret.env` and a `secret.env` are one file.
  const fold = (path: string) => path.split("/").map(foldName).join("/");
  const leftOut = (path: string) =>
    uncapturedAtTarget.some((entry) =>
      entry.endsWith("/") ? fold(path).startsWith(fold(entry)) : fold(path) === fold(entry),
    );
  const kept = all.filter((change) => change.status === "deleted" && leftOut(change.path)).map((change) => change.path);
  const changes: WorkspaceSnapshotChange[] = [];
  for (const change of all) {
    if (change.status === "deleted" && leftOut(change.path)) continue;
    // A file the current snapshot left out (ignored now) that already has the target's content
    // needs nothing: it is neither replaced nor a reason to refuse.
    if (change.status === "added" && (await sameContent(undo.root, target, change.path))) continue;
    changes.push(change);
  }
  const project = await realpath(folder);
  const captured = await snapshotPaths(undo.root, undo.commit, undo.scope);
  const known = new Set([...captured, ...(await snapshotPaths(undo.root, target, undo.scope))]);
  await checkAllPaths(undo.root, project, undo.scope, changes.map((change) => change.path), captured, known);
  return { undo, changes, kept, target, project, captured, known };
}

/**
 * Applies a plan: deletes files the target lacks (never following a link) and writes the rest. Every
 * path is checked again right before it is touched, so a folder swapped for a link after planning
 * is refused instead of followed.
 */
export async function applyWorkspaceRestore(plan: WorkspaceRestorePlan): Promise<void> {
  const { undo, changes, target, project, captured, known } = plan;
  await refuseExecutingConfig(undo.root).catch((error: unknown) => {
    throw new WorkspaceRestoreRefusedError(error instanceof Error ? error.message : String(error));
  });
  for (const change of changes) {
    if (change.status !== "deleted") continue;
    const path = join(undo.root, change.path);
    await checkAllPaths(undo.root, project, undo.scope, [change.path], captured, known);
    // unlink removes a link itself, never what it points to.
    const info = await lstat(path).catch(() => null);
    if (info && !info.isDirectory()) await unlink(path);
  }
  const write = changes.filter((change) => change.status !== "deleted").map((change) => change.path);
  if (write.length === 0) return;
  await checkAllPaths(undo.root, project, undo.scope, write, captured, known);
  const temp = await mkdtemp(join(tmpdir(), "orvlet-restore-"));
  try {
    const list = join(temp, "paths");
    await writeFile(list, `${write.join("\0")}\0`);
    // Literal paths from the scoped diff: nothing outside the project folder can be named.
    await gitOk(
      undo.root,
      ["restore", `--source=${target}`, "--worktree", "--pathspec-from-file", list, "--pathspec-file-nul"],
      { GIT_LITERAL_PATHSPECS: "1", ...(await attributeEnv(undo.root)) },
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

/** Plans and applies a restore (see planWorkspaceRestore and applyWorkspaceRestore). */
export async function restoreWorkspaceSnapshot(
  folder: string,
  target: string,
  expected?: { root: string; scope: string },
): Promise<RestoreWorkspaceResult> {
  const plan = await planWorkspaceRestore(folder, target, expected);
  await applyWorkspaceRestore(plan);
  return { undo: plan.undo, changes: plan.changes, kept: plan.kept };
}

/**
 * Keeps snapshot commits alive against Git's garbage collection with refs in a private namespace
 * (`refs/orvlet/snapshots/…`); branches, tags, the index and HEAD are untouched, and hooks do not run.
 */
