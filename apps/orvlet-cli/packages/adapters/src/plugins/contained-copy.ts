import { cp, lstat, readdir, readlink, realpath, rm, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import type { DroppedSymlink } from "./atomic-directory-support.js";

/**
 * Copies `sourcePath` to `targetPath` keeping symbolic links verbatim (`fs.cp` would otherwise
 * rewrite relative links into absolute links back into the source), then makes every copied link
 * resolve inside the copy (specs/plugin-sources.md): links whose target stays inside the source are
 * kept, absolute ones rewritten to the equivalent relative link; links that point outside the source
 * or dangle are removed and reported.
 */
export async function copyDirectoryContained(
  sourcePath: string,
  targetPath: string,
): Promise<DroppedSymlink[]> {
  // Copy from the real directory so a symbolic-link root is not copied as a link.
  const realSource = await realpath(sourcePath);
  await cp(realSource, targetPath, { force: true, recursive: true, verbatimSymlinks: true });
  const dropped = new Map<string, DroppedSymlink>();
  const links = await listSymlinks(targetPath);
  for (const link of links) {
    const relPath = relative(targetPath, link);
    const sourceLink = join(realSource, relPath);
    let realTarget: string;
    try {
      realTarget = await realpath(sourceLink);
    } catch {
      dropped.set(link, { path: toPortablePath(relPath), reason: "dangling" });
      continue;
    }
    if (!isPathWithin(realSource, realTarget)) {
      dropped.set(link, { path: toPortablePath(relPath), reason: "outside" });
      continue;
    }
    const rawTarget = await readlink(link);
    const lexicalTarget = isAbsoluteLinkTarget(rawTarget)
      ? undefined
      : resolve(dirname(link), rawTarget);
    if (lexicalTarget === undefined || !isPathWithin(targetPath, lexicalTarget)) {
      // Rewrite to the relative link that reaches the same entry inside the copy.
      const inCopy = join(targetPath, relative(realSource, realTarget));
      const replacement = relative(dirname(link), inCopy) || ".";
      await rm(link, { force: true });
      await symlink(replacement, link, (await lstat(inCopy)).isDirectory() ? "dir" : "file");
    }
  }
  // A kept link may resolve through a dropped one; repeat until every remaining link resolves inside.
  for (const link of dropped.keys()) await rm(link, { force: true });
  let realTargetRoot: string;
  try {
    realTargetRoot = await realpath(targetPath);
  } catch {
    realTargetRoot = resolve(targetPath);
  }
  for (;;) {
    let changed = false;
    for (const link of links) {
      if (dropped.has(link)) continue;
      let resolvedLink: string | undefined;
      try {
        resolvedLink = await realpath(link);
      } catch {
        resolvedLink = undefined;
      }
      if (resolvedLink !== undefined && isPathWithin(realTargetRoot, resolvedLink)) continue;
      dropped.set(link, {
        path: toPortablePath(relative(targetPath, link)),
        reason: resolvedLink === undefined ? "dangling" : "outside",
      });
      await rm(link, { force: true });
      changed = true;
    }
    if (!changed) break;
  }
  return [...dropped.values()].sort((left, right) => left.path.localeCompare(right.path));
}

async function listSymlinks(root: string): Promise<string[]> {
  const links: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop();
    if (dir === undefined) continue;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) links.push(path);
      else if (entry.isDirectory()) pending.push(path);
    }
  }
  return links.sort();
}

function isAbsoluteLinkTarget(target: string): boolean {
  return isAbsolute(target) || win32.isAbsolute(target);
}

function isPathWithin(rootPath: string, target: string): boolean {
  const rel = relative(rootPath, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function toPortablePath(path: string): string {
  return path.split(sep).join("/");
}
