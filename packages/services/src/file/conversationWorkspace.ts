// "No project" folders and Turn into project (specs/turn-into-project.md).
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** Dropped into a "No project" folder once the user turned it into a project; never inside user code. */
export const PROMOTED_PROJECT_MARKER = ".orvlet-promoted-project";

const MAX_ROTATION = 999;

async function exists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null)) !== null;
}

/**
 * The folder the next "No project" task uses: `<root>/default` until it is turned into a project,
 * then a dated folder (`<root>/2026-11-05`, `-2`, ...) that was not promoted either.
 */
export async function chooseConversationWorkspacePath(
  conversationDefaultDir: string,
  now: Date = new Date(),
): Promise<string> {
  if (!(await exists(join(conversationDefaultDir, PROMOTED_PROJECT_MARKER)))) return conversationDefaultDir;
  const parent = dirname(conversationDefaultDir);
  const day = now.toISOString().slice(0, 10);
  for (let n = 1; n <= MAX_ROTATION; n += 1) {
    const candidate = join(parent, n === 1 ? day : `${day}-${n}`);
    if (!(await exists(join(candidate, PROMOTED_PROJECT_MARKER)))) return candidate;
  }
  throw new Error("Too many promoted No project folders for one day.");
}

/**
 * Marks one "No project" folder as a project. Nothing in the folder moves. Only a direct child of
 * `<root>/workspace` qualifies; any other path is refused so the call cannot mark arbitrary folders.
 */
export async function promoteConversationWorkspace(
  conversationDefaultDir: string,
  folder: string,
): Promise<{ path: string; alreadyPromoted: boolean }> {
  const parent = await realpath(dirname(conversationDefaultDir)).catch(() => dirname(conversationDefaultDir));
  const real = await realpath(folder).catch(() => null);
  if (!real || dirname(real) !== parent || basename(real).startsWith(".")) {
    throw new Error("Only a No project folder can be turned into a project.");
  }
  const dirStat = await stat(real);
  if (!dirStat.isDirectory()) throw new Error("Only a No project folder can be turned into a project.");
  const marker = join(real, PROMOTED_PROJECT_MARKER);
  if (await exists(marker)) return { path: real, alreadyPromoted: true };
  await mkdir(real, { recursive: true });
  await writeFile(marker, "This folder was turned into a project.\n", { flag: "wx", mode: 0o600 });
  return { path: real, alreadyPromoted: false };
}
