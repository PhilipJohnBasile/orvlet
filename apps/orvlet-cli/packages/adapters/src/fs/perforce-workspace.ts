// Perforce workspace awareness (specs/workspace-vcs-awareness.md, ledger row 1928). `p4 sync` leaves
// files read-only until `p4 edit` opens them, and replacing a read-only file through the folder
// (rename over it) would quietly bypass that step. In a Perforce workspace a write to a read-only
// file is refused with the `p4 edit` command to run; Orvlet never changes file permissions itself.
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createFileSystemError } from "@orvlet/contracts";

const MAX_DEPTH = 64;
const WRITE_BITS = 0o222;

/** The name of the per-workspace Perforce config file: `P4CONFIG`, else the conventional `.p4config`. */
export function perforceConfigFileNames(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = env.P4CONFIG?.trim();
  return configured && !configured.includes("/") && !configured.includes("\\") ? [configured, ".p4config"] : [".p4config"];
}

/** The folder whose config file marks `path` as part of a Perforce workspace, or undefined. */
export async function findPerforceWorkspaceRoot(path: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const names = perforceConfigFileNames(env);
  let directory = dirname(path);
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    for (const name of names) {
      const info = await stat(join(directory, name)).catch(() => undefined);
      if (info?.isFile()) return directory;
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  return undefined;
}

export function perforceEditHint(path: string): string {
  return `${path} is read-only because it is not opened for edit in this Perforce workspace. Run: p4 edit "${path}" (Orvlet does not change file permissions), then try the write again.`;
}

/**
 * Throws a permission_denied file system error with the `p4 edit` hint when `path` is an existing,
 * regular, read-only file inside a Perforce workspace. A missing file, a writable file, a symlink and
 * any file outside a Perforce workspace are left to the normal write rules.
 */
export async function assertPerforceFileEditable(
  path: string,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): Promise<void> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile() || (info.mode & WRITE_BITS) !== 0) return;
  if (!(await findPerforceWorkspaceRoot(path, options.env))) return;
  throw createFileSystemError({ code: "permission_denied", path, message: perforceEditHint(path) });
}
