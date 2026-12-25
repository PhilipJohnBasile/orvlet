// Symbolic-link containment for files a project provides, such as AGENTS.md and
// AGENTS.override.md (specs/instruction-controls.md, "Links"). The agent runtime and the Settings
// listing use the same rule, so what Settings shows as loaded is what the runtime reads.

import { realpath } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";

/** Whether `path` is `root` or inside it (both already resolved). */
export function isPathInsideOrEqual(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** The real path, or undefined when it cannot be resolved (missing, broken link, no access). */
export async function realpathOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

/**
 * Whether the real location of `path` stays inside `realRoot` (a real path). A path that cannot be
 * resolved does not, so a caller treats it like a missing file.
 */
export async function realPathStaysInside(realRoot: string, path: string): Promise<boolean> {
  const real = await realpathOrUndefined(path);
  return real !== undefined && isPathInsideOrEqual(realRoot, real);
}
