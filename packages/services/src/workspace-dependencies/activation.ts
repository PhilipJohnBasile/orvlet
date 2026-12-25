import { randomUUID } from "node:crypto";
import { lstat, readlink, rename, rm, symlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export function isPathInside(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return (
    pathFromRoot === "" ||
    (!pathFromRoot.startsWith(`..${sep}`) && pathFromRoot !== ".." && !isAbsolute(pathFromRoot))
  );
}

export function assertManagedVersionTarget(root: string, relativeTarget: string): string {
  const versionDirectory = resolve(root, relativeTarget);
  if (
    isAbsolute(relativeTarget) ||
    !relativeTarget.startsWith(`versions${sep}`) ||
    !isPathInside(root, versionDirectory)
  ) {
    throw new Error("Managed runtime activation points outside its owned directory.");
  }
  return versionDirectory;
}

export async function restoreActiveLink(
  root: string,
  activeLink: string,
  activatedTarget: string,
  previousTarget: string | null,
): Promise<void> {
  const info = await lstat(activeLink);
  if (!info.isSymbolicLink() || (await readlink(activeLink)) !== activatedTarget) {
    throw new Error("Managed runtime activation changed before rollback could restore it.");
  }

  if (previousTarget === null) {
    await rm(activeLink);
    return;
  }

  assertManagedVersionTarget(root, previousTarget);
  const rollbackLink = join(root, `.current-rollback-${randomUUID()}`);
  try {
    await symlink(previousTarget, rollbackLink, "dir");
    await rename(rollbackLink, activeLink);
  } finally {
    await rm(rollbackLink, { force: true }).catch(() => undefined);
  }
}
