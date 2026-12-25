// The write path's own check (specs/tool-approvals.md, "Orvlet's private state"): the permission
// check runs when the call is approved, the write later. A folder swapped for a link in between must
// not win, so right before writing the target is resolved again and checked with the same policy, and
// after the temporary file exists the parent folder's real path must still be the one checked.
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { privateStateWriteRefusal } from "../private-state-write-policy.js";
import { orvletStorageRoots } from "./private-state-rules.js";

export class PrivateStateWriteRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrivateStateWriteRefusedError";
  }
}

async function realOrSelf(path: string): Promise<string> {
  return realpath(path).catch(() => path);
}

const MAX_MISSING_LEVELS = 256;

/**
 * The real path of the folder that will hold `path`: its nearest existing ancestor resolved, with the
 * missing rest appended. Any error other than "not found", or too many missing levels, refuses.
 */
export async function realParentOf(path: string): Promise<string> {
  const missing: string[] = [];
  let current = dirname(path);
  for (let depth = 0; depth < MAX_MISSING_LEVELS; depth += 1) {
    try {
      return join(await realpath(current), ...[...missing].reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const parent = dirname(current);
      if (code !== "ENOENT" || parent === current) {
        throw new PrivateStateWriteRefusedError(`Orvlet could not resolve the folder of ${path}, so it did not write it (${(error as Error).message}).`);
      }
      missing.push(basename(current));
      current = parent;
    }
  }
  throw new PrivateStateWriteRefusedError(`Orvlet could not resolve the folder of ${path} (too deep), so it did not write it.`);
}

/**
 * Checks `path` right before it is written: resolves its folder now and refuses a write that lands in
 * Orvlet's private state, a protected setting, or its storage through a link. Returns the real folder,
 * which the caller compares again before the rename.
 */
export async function assertPrivateStateWriteAllowed(path: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const parent = await realParentOf(path);
  const home = env.HOME?.trim() || homedir();
  const storageRoots = orvletStorageRoots(env, home);
  const realStorageRoots = await Promise.all(storageRoots.map(realOrSelf));
  const real = join(parent, basename(path));
  // A path with no link below Orvlet's storage root (Orvlet's own writes of its settings, or any
  // path without links) is left to the permission check; only a path whose folders now lead
  // somewhere else is checked here.
  const index = storageRoots.findIndex((root) => path === root || path.startsWith(`${root}/`));
  const expected = index >= 0 ? `${realStorageRoots[index]}${path.slice(storageRoots[index]!.length)}` : path;
  if (real === expected) return parent;
  const reason = privateStateWriteRefusal(path, real, { storageRoots, realStorageRoots, home });
  if (reason) throw new PrivateStateWriteRefusedError(`Refusing to write ${path}: ${reason}`);
  return parent;
}

/** The parent folder must still resolve to the folder that was checked. */
export async function assertParentUnchanged(path: string, checkedParent: string): Promise<void> {
  const now = await realParentOf(path);
  if (now !== checkedParent) {
    throw new PrivateStateWriteRefusedError(`Refusing to write ${path}: its folder changed while it was being written (now ${now}).`);
  }
}

/** An in-place write would change every other name of a hard-linked file; refuse it. */
export async function assertNotHardLinked(path: string): Promise<void> {
  const info = await lstat(path).catch(() => undefined);
  if (info?.isFile() && info.nlink > 1) {
    throw new PrivateStateWriteRefusedError(`Refusing to rewrite ${path} in place: it has ${info.nlink} hard links, and another name may be a protected file.`);
  }
}
