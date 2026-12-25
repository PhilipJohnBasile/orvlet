import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep, win32 } from "node:path";

/**
 * Plugin path containment for the read-only desktop listings (skills, commands). Mirrors
 * `resolveContainedPath` in the CLI plugin loader (specs/plugin-sources.md) with async file system
 * access only: a path declared by a plugin, and every file the listings read through it, must stay
 * inside the plugin root both lexically and after `realpath`, so a symbolic link inside a plugin
 * cannot make the desktop list or display files from outside it.
 */
export type PluginContainedPathResult =
  | { ok: true; path: string }
  | { ok: false; reason: "absolute" | "traversal" | "symlink" };

/**
 * Resolves `rawPath` against `basePath` (default `rootPath`) and requires the result to stay inside
 * `rootPath`. Absolute, home-relative and Windows drive/UNC paths are rejected. Missing paths are
 * allowed when their nearest existing ancestor is inside the root. The returned path is the lexical
 * path, not the realpath.
 */
export async function resolvePluginContainedPath(
  rootPath: string,
  rawPath: string,
  basePath: string = rootPath,
): Promise<PluginContainedPathResult> {
  if (isAbsolutePluginPath(rawPath)) return { ok: false, reason: "absolute" };
  const root = resolve(rootPath);
  const resolved = resolve(basePath, rawPath);
  if (!isPathWithin(root, resolved)) return { ok: false, reason: "traversal" };
  if (!(await pluginRealPathStaysWithin(root, resolved))) return { ok: false, reason: "symlink" };
  return { ok: true, path: resolved };
}

/**
 * Whether `path` resolves (after `realpath`) to a location inside `rootPath`. A missing path is
 * judged by its nearest existing ancestor; a dangling or unreadable symbolic link is refused.
 */
export async function pluginRealPathStaysWithin(rootPath: string, path: string): Promise<boolean> {
  let realRoot: string;
  try {
    realRoot = await realpath(rootPath);
  } catch {
    // No root on disk means nothing can be read through it; lexical containment decides.
    return isPathWithin(resolve(rootPath), resolve(path));
  }
  let current = resolve(path);
  for (;;) {
    let exists: boolean;
    try {
      await lstat(current);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      try {
        return isPathWithin(realRoot, await realpath(current));
      } catch {
        // Dangling or unreadable link: refuse rather than guess where it points.
        return false;
      }
    }
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
}

function isAbsolutePluginPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  return (
    isAbsolute(trimmed) ||
    win32.isAbsolute(trimmed) ||
    /^[a-zA-Z]:/u.test(trimmed) ||
    trimmed.startsWith("~")
  );
}

function isPathWithin(rootPath: string, target: string): boolean {
  const rel = relative(rootPath, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
