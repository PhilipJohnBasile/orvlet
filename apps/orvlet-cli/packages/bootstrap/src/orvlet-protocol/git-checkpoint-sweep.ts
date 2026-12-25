// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Expiry and orphan sweep of Git step checkpoint stores (row 3408, specs/trajectory-time-travel-row3408.md,
// "Expiry and cleanup"). Runs in the background: at Host start, every few hours, and after a task
// deletion that could not remove everything itself. Only Orvlet's own stores are touched; the user's
// repository is never written.
import { createHash } from "node:crypto";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { checkpointStoreRoot, readStoreMarker, storeGit } from "./git-checkpoint-store.js";

/** Checkpoints older than this are removed (the same age as interrupted-turn snapshot refs). */
export const CHECKPOINT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** A ref with no session entry this long after its capture was left by a crash. */
const UNRECORDED_GRACE_MS = 60 * 60 * 1000;
/** A half-created store folder older than this is left over from a crash. */
const PARTIAL_GRACE_MS = 60 * 60 * 1000;

/** What the session store knows of a task, by its ref segment. */
export type CheckpointTaskState = { exists: false } | { exists: true; keys: ReadonlySet<string> | null } | "unknown";

export interface CheckpointSweepOptions {
  storeRoot?: string;
  now?: number;
  maxAgeMs?: number;
  taskState?: (segment: string) => Promise<CheckpointTaskState>;
}

export interface CheckpointSweepResult {
  removedRefs: number;
  removedStores: number;
  failed: number;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Removes expired and orphaned checkpoints, and stores whose repository is gone. Never throws. */
export async function sweepCheckpointStores(options: CheckpointSweepOptions = {}): Promise<CheckpointSweepResult> {
  const storeRoot = options.storeRoot ?? checkpointStoreRoot();
  const now = options.now ?? Date.now();
  const maxAge = options.maxAgeMs ?? CHECKPOINT_MAX_AGE_MS;
  const result: CheckpointSweepResult = { removedRefs: 0, removedStores: 0, failed: 0 };
  const entries = await readdir(storeRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(storeRoot, entry.name);
    try {
      if (/^\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.partial$/u.test(entry.name)) {
        const info = await stat(dir);
        if (now - info.mtimeMs > PARTIAL_GRACE_MS) await rm(dir, { recursive: true, force: true });
        continue;
      }
      if (!entry.name.endsWith(".git")) continue;
      const marker = await readStoreMarker(dir);
      if (!marker || entry.name !== `${createHash("sha256").update(marker.commonDir).digest("hex").slice(0, 24)}.git`) continue;
      // The repository was moved or removed: its checkpoints can no longer be used.
      if (!(await exists(marker.commonDir)) || !(await exists(marker.userObjects))) {
        await rm(dir, { recursive: true, force: true });
        result.removedStores += 1;
        continue;
      }
      const store = { dir };
      const listed = await storeGit(store, ["for-each-ref", "--format=%(refname)", "refs/orvlet/checkpoints/"]);
      if (listed.code !== 0) {
        result.failed += 1;
        continue;
      }
      const refs = listed.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
      const states = new Map<string, CheckpointTaskState>();
      let kept = 0;
      for (const ref of refs) {
        const [segment = "", key = ""] = ref.slice("refs/orvlet/checkpoints/".length).split("/");
        const createdAt = Number.parseInt(key.split("-")[0] ?? "", 36);
        let stale = !Number.isFinite(createdAt) || now - createdAt > maxAge;
        if (!stale && options.taskState) {
          if (!states.has(segment)) states.set(segment, await options.taskState(segment).catch(() => "unknown" as const));
          const state = states.get(segment)!;
          if (state !== "unknown") {
            stale = !state.exists || (state.keys !== null && !state.keys.has(key) && now - createdAt > UNRECORDED_GRACE_MS);
          }
        }
        if (!stale) {
          kept += 1;
          continue;
        }
        if ((await storeGit(store, ["update-ref", "-d", ref])).code === 0) {
          result.removedRefs += 1;
        } else {
          result.failed += 1;
          kept += 1;
        }
      }
      // An empty store goes too, unless it is new (its first capture may be writing).
      if (kept === 0 && now - marker.createdAt > PARTIAL_GRACE_MS) {
        await rm(dir, { recursive: true, force: true });
        result.removedStores += 1;
      } else {
        // Objects only the removed checkpoints used; a day's grace protects a capture in progress.
        await storeGit(store, ["prune", "--expire=1.day.ago"]);
      }
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

let sweeper: (() => void) | undefined;

/** Registers the Host's sweep (the tree port does this once). */
export function setCheckpointSweeper(run: (() => void) | undefined): void {
  sweeper = run;
}

/** Asks for a background sweep soon; a no-op when no Host registered one. */
export function requestCheckpointSweep(): void {
  sweeper?.();
}
