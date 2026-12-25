// specs/files-folder.md: the visible Files folder where agent-generated files land, and the in-place list.
import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const FILES_FOLDER_MAX_LISTED = 500;
export const FILES_FOLDER_MAX_DEPTH = 6;
export const DEFAULT_FILES_FOLDER_NAME = "Orvlet Files";

export interface FilesFolderEntry {
  path: string;
  relativePath: string;
  size: number;
  modifiedMs: number;
}

/** Empty, relative or non-string settings mean "use the default"; `~` expands to the home folder. */
export function normalizeFilesFolderSetting(value: unknown, home: string = homedir()): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const expanded =
    trimmed === "~"
      ? home
      : trimmed.startsWith("~/") || trimmed.startsWith("~\\")
        ? join(home, trimmed.slice(2))
        : trimmed;
  return isAbsolute(expanded) ? resolve(expanded) : undefined;
}

export function resolveFilesFolder(setting: unknown, home: string = homedir()): string {
  return normalizeFilesFolderSetting(setting, home) ?? join(home, "Documents", DEFAULT_FILES_FOLDER_NAME);
}

export async function ensureFilesFolder(folder: string): Promise<string> {
  await mkdir(folder, { recursive: true });
  return folder;
}

/** True when `path` is the folder or inside it (lexical; callers realpath first where symlinks matter). */
export function isInsideFilesFolder(path: string, folder: string): boolean {
  const rel = relative(resolve(folder), resolve(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Lists regular files in place (no symlinks followed, hidden entries skipped), newest first. */
export async function listFilesFolder(folder: string): Promise<FilesFolderEntry[]> {
  let root: string;
  try {
    root = await realpath(folder);
  } catch {
    return [];
  }
  const out: FilesFolderEntry[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > FILES_FOLDER_MAX_DEPTH || out.length >= FILES_FOLDER_MAX_LISTED) return;
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      if (name.startsWith(".")) continue;
      const full = join(dir, name);
      const info = await lstat(full).catch(() => undefined);
      if (!info) continue;
      if (info.isDirectory()) await walk(full, depth + 1);
      else if (info.isFile() && out.length < FILES_FOLDER_MAX_LISTED) {
        out.push({ path: full, relativePath: relative(root, full).split(sep).join("/"), size: info.size, modifiedMs: info.mtimeMs });
      }
    }
  };
  await walk(root, 0);
  return out.sort((a, b) => b.modifiedMs - a.modifiedMs || a.relativePath.localeCompare(b.relativePath));
}

/**
 * The one host operation the UI calls: resolve the setting, create the folder when missing, and list
 * it in place (specs/files-folder.md, row 2517). A listing failure yields an empty list, never a throw.
 */
export async function resolveAndListFilesFolder(
  setting: unknown,
  home: string = homedir(),
): Promise<{ folder: string; files: FilesFolderEntry[] }> {
  const folder = resolveFilesFolder(setting, home);
  try {
    await ensureFilesFolder(folder);
    return { folder, files: await listFilesFolder(folder) };
  } catch {
    return { folder, files: [] };
  }
}
