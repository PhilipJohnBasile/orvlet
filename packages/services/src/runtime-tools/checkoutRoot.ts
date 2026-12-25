import { existsSync } from "node:fs";
import { dirname, join, relative, isAbsolute } from "node:path";

/** The command that builds `apps/orvlet-cli/packages/cli/dist/orvlet.cjs` from a checkout root. */
export const ORVLET_AGENT_BUILD_COMMAND = "pnpm --dir apps/orvlet-cli build";

/**
 * The repository root of the checkout containing `start`: the nearest directory (including `start`)
 * that contains `.git`, either a directory (main checkout) or the `gitdir` file a linked worktree uses.
 * Null when no ancestor contains `.git` (specs/standalone-desktop.md, "Agent and helper discovery").
 */
export function findCheckoutRoot(start: string = process.cwd()): string | null {
  let current = start;
  while (true) {
    if (existsSync(join(current, ".git"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/** Whether `candidate` is `root` or lies inside it. */
export function isInsideDirectory(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Searches upward from `start` for `relativePath`, stopping at the checkout's repository root so a
 * nested worktree never resolves a parent repository's files. Without a repository root the search
 * continues to the filesystem root.
 */
export function findUpwardWithinCheckout(
  relativePath: string,
  start: string = process.cwd(),
): string | null {
  const stop = findCheckoutRoot(start);
  let current = start;
  while (true) {
    const candidate = join(current, relativePath);
    if (existsSync(candidate)) {
      return candidate;
    }
    if (stop !== null && current === stop) {
      return null;
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/** Drops working-directory candidates that leave the checkout's repository root (when there is one). */
export function withinCheckout(
  candidates: readonly string[],
  start: string = process.cwd(),
): string[] {
  const root = findCheckoutRoot(start);
  return root === null ? [...candidates] : candidates.filter((c) => isInsideDirectory(c, root));
}
