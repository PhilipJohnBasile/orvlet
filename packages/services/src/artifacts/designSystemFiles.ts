// Contained file access for the design-system library (specs/design-systems.md). Every folder on
// the way is checked for symbolic links and re-checked with realpath, so nothing is written outside
// the project; every write is a temporary file plus rename.
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function inside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

export async function projectRoot(workspacePath: unknown): Promise<string> {
  if (typeof workspacePath !== "string" || !isAbsolute(workspacePath)) {
    throw new Error("Design systems need a project folder.");
  }
  const info = await lstat(workspacePath).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`The folder ${workspacePath} does not exist.`);
  return realpath(workspacePath);
}

/** Creates `segments` under `root` one by one, refusing links; returns the real folder. */
export async function containedDir(root: string, segments: readonly string[]): Promise<string> {
  let current = root;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment.includes("/") || segment.includes("\\")) {
      throw new Error("Unsafe folder name.");
    }
    const next = join(current, segment);
    const info = await lstat(next).catch(() => null);
    if (info?.isSymbolicLink()) throw new Error(`${next} is a link; design systems only write inside the project.`);
    if (info && !info.isDirectory()) throw new Error(`${next} is not a folder.`);
    if (!info) await mkdir(next).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    current = await realpath(next);
    if (!inside(root, current)) throw new Error("The folder is outside the project.");
  }
  return current;
}

/** The file's bytes, null when absent; a link or folder in its place is refused. */
export async function readContainedFile(base: string, relative: string): Promise<Buffer | null> {
  const target = join(base, ...relative.split("/"));
  const info = await lstat(target).catch(() => null);
  if (!info) return null;
  if (!info.isFile()) throw new Error(`${relative} is not a regular file.`);
  const real = await realpath(target);
  if (!inside(base, real)) throw new Error(`${relative} is outside its folder.`);
  return readFile(real);
}

export async function writeContainedAtomically(base: string, relative: string, data: Buffer | string): Promise<void> {
  const parts = relative.split("/");
  const name = parts.pop()!;
  const folder = await containedDir(base, parts);
  const target = join(folder, name);
  const existing = await lstat(target).catch(() => null);
  if (existing && !existing.isFile()) throw new Error(`${relative} is not a regular file.`);
  const temp = join(folder, `.${name}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  try {
    await writeFile(temp, data, { flag: "wx", mode: 0o644 });
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function readJsonFile<T>(base: string, relative: string): Promise<T | null> {
  const data = await readContainedFile(base, relative);
  if (!data) return null;
  try {
    return JSON.parse(data.toString("utf8")) as T;
  } catch {
    return null;
  }
}

export async function listNames(folder: string): Promise<string[]> {
  return (await readdir(folder, { withFileTypes: true }).catch(() => []))
    .filter((entry) => !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
}
