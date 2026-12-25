/** Shared guards for manager-owned directories, install metadata and retained data. */
import { lstat, mkdir } from "node:fs/promises";
import { join, parse, resolve, sep } from "node:path";

export async function ownedDirectory(path: string): Promise<void> {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for (const part of absolute.slice(current.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info) {
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Managed engine refused a linked or non-directory managed path; existing data was preserved.");
    } else {
      await mkdir(current, { mode: 0o700 });
    }
  }
}

export async function regularFileIfPresent(path: string): Promise<void> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)) {
    throw new Error("Managed engine refused a linked or non-file managed record, log or key; existing data was preserved.");
  }
}
