// Atomic writes to a file the user owns that keep a symbolic link and the file's mode
// (specs/agent-launchers.md "Set up and Restore", specs/skill-suggestions.md "/learn"). A path that
// is a link is written at the link's target (temporary file + rename in the target's folder), so a
// dotfiles link stays a link; a dangling link is refused instead of being replaced by a file.
import { chmod, lstat, mkdir, realpath, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { atomicWritePrivateTextFile } from "@orvlet/shared/node";

/** The file a write to `path` must change: the link's target for a link, else `path`. */
export async function resolveWriteTarget(path: string): Promise<string> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info?.isSymbolicLink()) return path;
  try {
    return await realpath(path);
  } catch {
    throw new Error(`${path} is a link to a missing file; fix the link first.`);
  }
}

/** Writes `text` atomically, through a link, keeping the existing mode (new files get `newFileMode`). */
export async function writeTextThroughLink(path: string, text: string, newFileMode = 0o600): Promise<string> {
  const target = await resolveWriteTarget(path);
  const existing = await stat(target).catch(() => null);
  if (existing && !existing.isFile()) throw new Error(`${path} is not a regular file.`);
  const mode = existing ? existing.mode & 0o777 : newFileMode;
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await atomicWritePrivateTextFile(target, text);
  await chmod(target, mode);
  return target;
}
