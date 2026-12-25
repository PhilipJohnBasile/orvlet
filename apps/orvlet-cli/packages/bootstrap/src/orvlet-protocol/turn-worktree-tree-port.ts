// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The Host's worktree tree snapshots for shell-inclusive turn receipts (specs/review-and-diff.md,
// "Last turn"). Capture reuses the contained temporary-index capture of the interrupted-turn
// snapshots (specs/interrupted-turns.md): same Git hardening, no attributes or filters, ignored
// files left out. Only a tree object is written: no commit, no ref, no HEAD, index or reflog change.
// Git step checkpoints (row 3408, specs/trajectory-time-travel-row3408.md) reuse the snapshot capture
// but write their objects and refs into Orvlet's own store (git-checkpoint-store.ts): the user's
// repository gets nothing new, and HEAD, branches, the index, the stash and the working tree stay
// untouched. Settings can turn them off; each capture is bounded in time and in new bytes.
import type { TurnWorktreeTreePort } from "@orvlet/core";
import {
  captureWorkspaceSnapshot,
  captureWorkspaceTree,
  diffWorkspaceSnapshots,
  diffWorkspaceTreesWithCounts,
  excludeHeadMovementChanges,
  readHeadCommit,
} from "./workspace-snapshot.js";
import { withSnapshotSignal } from "./workspace-snapshot-git.js";
import { checkpointParent, existingCheckpointStore, readCheckpointFile } from "./git-step-checkpoint-files.js";
import { checkpointStoreRoot, openCheckpointStore, storeGit, storeWriteEnv, type CheckpointStore } from "./git-checkpoint-store.js";
import { setCheckpointSweeper, sweepCheckpointStores, type CheckpointTaskState } from "./git-checkpoint-sweep.js";

export const GIT_CHECKPOINT_REF_PREFIX = "refs/orvlet/checkpoints/";

export interface TurnWorktreeTreePortOptions {
  /** Orvlet's checkpoint store folder (default `~/.orvlet/cli/checkpoints`). */
  storeRoot?: string;
  /** Settings: whether checkpoints are on for a project. Absent means on. */
  checkpointsEnabled?: (workspace: { workspacePath?: string; workspaceIdentity?: string }) => Promise<boolean>;
  /** What the session store knows of a task, for the orphan sweep. Without it only expiry applies. */
  taskState?: (segment: string) => Promise<CheckpointTaskState>;
  /** Run the background sweep at start and every few hours (off in tests). */
  sweep?: boolean;
}

const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const SWEEP_START_DELAY_MS = 60 * 1000;

function startSweeps(options: TurnWorktreeTreePortOptions, storeRoot: string): void {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void sweepCheckpointStores({ storeRoot, ...(options.taskState ? { taskState: options.taskState } : {}) })
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  };
  setCheckpointSweeper(() => {
    const soon = setTimeout(run, 5_000);
    soon.unref?.();
  });
  const first = setTimeout(run, SWEEP_START_DELAY_MS);
  first.unref?.();
  const every = setInterval(run, SWEEP_INTERVAL_MS);
  every.unref?.();
}

export function createTurnWorktreeTreePort(options: TurnWorktreeTreePortOptions = {}): TurnWorktreeTreePort {
  const storeRoot = options.storeRoot ?? checkpointStoreRoot();
  if (options.sweep) startSweeps(options, storeRoot);
  return {
    async capture(folder) {
      try {
        const captured = await captureWorkspaceTree(folder);
        if (!captured) return { ok: false, reason: "The working folder is not in a Git work tree." };
        const head = await readHeadCommit(captured.root).catch(() => null);
        return { ok: true, handle: { folder, root: captured.root, scope: captured.scope, tree: captured.tree, head } };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message.split("\n")[0]! : String(error) };
      }
    },
    async diff(start, end) {
      let changes = await diffWorkspaceTreesWithCounts(start.root, start.tree, end.tree, start.scope);
      // Row 3046: paths that changed only because HEAD moved (a pull or merge the turn ran) are
      // not the turn's shell changes.
      if (start.head && end.head && start.head !== end.head && changes.length > 0) {
        changes = await excludeHeadMovementChanges(start.root, start.scope, {
          startTree: start.tree,
          endTree: end.tree,
          startHead: start.head,
          endHead: end.head,
          changes,
        });
      }
      return changes.map(({ path, status, additions, deletions }) => ({ path, status, additions, deletions }));
    },
    async checkpoint(folder, ref, label, captureOptions = {}) {
      if (!ref.startsWith(GIT_CHECKPOINT_REF_PREFIX)) return { ok: false, notGit: false, reason: "Not a checkpoint ref." };
      const workspace = captureOptions.workspace ?? { workspacePath: folder };
      if (options.checkpointsEnabled && !(await options.checkpointsEnabled(workspace).catch(() => false))) {
        return { ok: false, notGit: false, off: true, reason: "Git step checkpoints are turned off in Settings." };
      }
      const signal = captureOptions.signal ?? new AbortController().signal;
      try {
        return await withSnapshotSignal(signal, async () => {
          let store: CheckpointStore | undefined;
          const snapshot = await captureWorkspaceSnapshot(folder, label, {
            objectEnv: async (root) => storeWriteEnv((store ??= await openCheckpointStore(root, storeRoot))),
            ...(captureOptions.maxNewBytes !== undefined ? { maxNewBytes: captureOptions.maxNewBytes } : {}),
          });
          if (!snapshot) return { ok: false as const, notGit: true, reason: "The working folder is not in a Git work tree." };
          if (!store) throw new Error("The checkpoint store was not opened.");
          const pinned = await storeGit(store, ["update-ref", ref, snapshot.commit]);
          if (pinned.code !== 0) throw new Error(pinned.stderr.trim() || "The checkpoint could not be kept.");
          // The snapshot commit's parent is the HEAD it was taken against (none on an unborn branch).
          const head = await checkpointParent(store, snapshot.commit);
          return {
            ok: true as const,
            root: snapshot.root,
            scope: snapshot.scope,
            commit: snapshot.commit,
            head,
            store: store.dir,
            skippedFiles: snapshot.skippedFiles,
            skippedCredentialFiles: snapshot.skippedCredentialFiles,
          };
        });
      } catch (error) {
        return { ok: false, notGit: false, reason: error instanceof Error ? error.message.split("\n")[0]! : String(error) };
      }
    },
    async checkpointChanges(root, scope, from, to) {
      const store = await existingCheckpointStore(root, storeRoot);
      if (!store) return [];
      return (await diffWorkspaceSnapshots(store.dir, from, to, scope, { GIT_DIR: store.dir })).map((change) => change.path);
    },
    readCheckpointFile: (root, commit, path, maxBytes) => readCheckpointFile(root, commit, path, maxBytes, storeRoot),
    async checkpointAvailable(root, commit, recordedStore) {
      const store = await existingCheckpointStore(root, storeRoot);
      // A record without a store is from before checkpoints moved out of the user's repository.
      if (!store || !recordedStore || store.dir !== recordedStore) return false;
      return (await storeGit(store, ["cat-file", "-e", `${commit}^{commit}`])).code === 0;
    },
  };
}
