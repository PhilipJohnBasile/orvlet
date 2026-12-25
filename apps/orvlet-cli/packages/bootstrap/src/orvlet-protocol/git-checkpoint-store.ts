// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Orvlet's own object store for Git step checkpoints (row 3408, specs/trajectory-time-travel-row3408.md,
// "Where checkpoints are kept"). One bare repository per user repository, in Orvlet's data folder,
// borrows the user's objects through `objects/info/alternates`. Checkpoint objects and refs live only
// here: the user's repository gets no new object, ref or reflog entry, so `git push --mirror`, a
// `refs/*` refspec and `git log --all` in the user's repository never see a checkpoint.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { git, gitOk, type GitResult } from "./workspace-snapshot-git.js";

export const CHECKPOINT_STORE_MARKER = "orvlet-checkpoint-store.json";

export interface CheckpointStore {
  /** The bare repository (`<data>/checkpoints/<id>.git`). */
  dir: string;
  /** Its own object folder: where checkpoint objects are written. */
  objects: string;
  /** The user's repository's object folder (borrowed through alternates). */
  userObjects: string;
  /** The user's repository's common Git folder (real path). */
  commonDir: string;
}

interface StoreMarker {
  version: 1;
  commonDir: string;
  userObjects: string;
  createdAt: number;
}

/** `~/.orvlet/cli/checkpoints` on the machine where the agent runs (HOME first, as Git does). */
export function checkpointStoreRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HOME?.trim() || homedir(), ".orvlet", "cli", "checkpoints");
}

async function absoluteGitPath(root: string, args: string[]): Promise<string> {
  const value = (await gitOk(root, args)).trim();
  return realpath(isAbsolute(value) ? value : resolve(root, value));
}

/** The store's location for a user repository, without creating it. */
export async function locateCheckpointStore(root: string, storeRoot = checkpointStoreRoot()): Promise<CheckpointStore> {
  const commonDir = await absoluteGitPath(root, ["rev-parse", "--git-common-dir"]);
  const userObjects = await absoluteGitPath(root, ["rev-parse", "--git-path", "objects"]);
  const id = createHash("sha256").update(commonDir).digest("hex").slice(0, 24);
  const dir = join(storeRoot, `${id}.git`);
  return { dir, objects: join(dir, "objects"), userObjects, commonDir };
}

/** Reads a store's marker; null when it is not one Orvlet made. */
export async function readStoreMarker(dir: string): Promise<StoreMarker | null> {
  try {
    const parsed = JSON.parse(await readFile(join(dir, CHECKPOINT_STORE_MARKER), "utf8")) as Partial<StoreMarker>;
    if (parsed.version !== 1 || typeof parsed.commonDir !== "string" || typeof parsed.userObjects !== "string") return null;
    return { version: 1, commonDir: parsed.commonDir, userObjects: parsed.userObjects, createdAt: Number(parsed.createdAt) || 0 };
  } catch {
    return null;
  }
}

const opened = new Map<string, Promise<CheckpointStore>>();

/**
 * The store of the repository at `root`, created on first use: `git init --bare` with no templates
 * (so no sample hooks), the user's object format, gc and reflogs off, and alternates naming the
 * user's object folder. Created in a temporary folder and renamed into place, so two tasks never
 * see half a store.
 */
export async function openCheckpointStore(root: string, storeRoot = checkpointStoreRoot()): Promise<CheckpointStore> {
  const located = await locateCheckpointStore(root, storeRoot);
  const key = located.dir;
  const existing = opened.get(key);
  if (existing) {
    const store = await existing.catch(() => null);
    if (store && (await stat(join(store.dir, CHECKPOINT_STORE_MARKER)).catch(() => null))) return store;
    opened.delete(key);
  }
  const pending = createStore(root, located, storeRoot);
  opened.set(key, pending);
  pending.catch(() => opened.delete(key));
  return pending;
}

async function createStore(root: string, store: CheckpointStore, storeRoot: string): Promise<CheckpointStore> {
  const marker = await readStoreMarker(store.dir);
  if (marker) {
    if (marker.commonDir !== store.commonDir) throw new Error("The checkpoint store belongs to another repository.");
    // The user's object folder is derived from the same common folder; keep alternates current.
    await writeFile(join(store.objects, "info", "alternates"), `${store.userObjects}\n`);
    return store;
  }
  const format = (await gitOk(root, ["rev-parse", "--show-object-format"])).trim() || "sha1";
  await mkdir(storeRoot, { recursive: true, mode: 0o700 });
  const temporary = join(storeRoot, `.${randomUUID()}.partial`);
  try {
    await gitOk(storeRoot, ["init", "--bare", "-q", "--template=", `--object-format=${format}`, temporary]);
    for (const [name, value] of [["gc.auto", "0"], ["core.logAllRefUpdates", "false"], ["maintenance.auto", "false"]] as const) {
      await gitOk(temporary, ["config", "--local", name, value], { GIT_DIR: temporary });
    }
    await mkdir(join(temporary, "objects", "info"), { recursive: true });
    await writeFile(join(temporary, "objects", "info", "alternates"), `${store.userObjects}\n`);
    const body: StoreMarker = { version: 1, commonDir: store.commonDir, userObjects: store.userObjects, createdAt: Date.now() };
    await writeFile(join(temporary, CHECKPOINT_STORE_MARKER), `${JSON.stringify(body)}\n`, { mode: 0o600 });
    try {
      await rename(temporary, store.dir);
    } catch (error) {
      // Another task made it first: use theirs.
      if (!(await readStoreMarker(store.dir))) throw error;
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return store;
}

/** Environment that writes new objects into the store and reads the user's through alternates. */
export function storeWriteEnv(store: CheckpointStore): NodeJS.ProcessEnv {
  return { GIT_OBJECT_DIRECTORY: store.objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: store.userObjects };
}

/** Runs a Git call inside the store (a bare repository; the user's objects through alternates). */
export function storeGit(store: Pick<CheckpointStore, "dir">, args: string[]): Promise<GitResult> {
  return git(store.dir, args, { GIT_DIR: store.dir });
}

/** Forget opened stores (tests). */
export function resetCheckpointStoresForTests(): void {
  opened.clear();
}
