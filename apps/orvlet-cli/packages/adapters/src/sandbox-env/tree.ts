// File trees of sandbox environments (specs/portable-sandbox-environments.md): digests of pinned
// bundles and snapshots, and verified copies. Symbolic links are refused everywhere: a snapshot or
// bundle never carries a link that could point outside the instance after restore, and a path
// inside an instance is never resolved through a link that its commands may have planted.
import { createHash } from "node:crypto";
import { constants, createReadStream, type Stats } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { sha256Hex } from "./manifest.js";

export interface TreeFile {
  /** Relative path with `/` separators. */
  path: string;
  sha256: string;
  size: number;
  /** Permission bits (0o777 mask). */
  mode: number;
}

export async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Regular files below `root` (or `root` itself when it is a file), sorted by path. Throws on a
 * symbolic link or any other non-regular entry, and when the total exceeds `maxBytes`.
 */
export async function listTree(root: string, maxBytes: number, prefix = ""): Promise<TreeFile[]> {
  const files: TreeFile[] = [];
  let total = 0;
  const visit = async (path: string): Promise<void> => {
    const info = await lstat(path);
    const rel = [prefix, relative(root, path).split(sep).join("/")].filter(Boolean).join("/");
    if (info.isSymbolicLink()) throw new Error(`${rel || path} is a symbolic link; links are not allowed.`);
    if (info.isDirectory()) {
      for (const entry of (await readdir(path)).sort()) await visit(join(path, entry));
      return;
    }
    if (!info.isFile()) throw new Error(`${rel || path} is not a regular file or folder.`);
    total += info.size;
    if (total > maxBytes) throw new Error(`The files are larger than ${maxBytes} bytes.`);
    files.push({ path: rel, sha256: await fileSha256(path), size: info.size, mode: info.mode & 0o777 });
  };
  await visit(root);
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Digest of a file list: SHA-256 over `path\0mode\0sha256\n` lines, optionally salted. */
export function treeDigest(files: readonly TreeFile[], salt = ""): string {
  const lines = files.map((file) => `${file.path}\0${file.mode.toString(8)}\0${file.sha256}\n`).join("");
  return sha256Hex(`${salt}${lines}`);
}

/** Pinned digest of a bundle folder (or file): the unsalted tree digest. */
export async function bundleDigest(source: string, maxBytes: number): Promise<string> {
  return treeDigest(await listTree(source, maxBytes));
}

export interface ContainedPath {
  path: string;
  /** `lstat` of the final component, or undefined when it (or a folder above it) does not exist. */
  info: Stats | undefined;
}

function missing(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
  throw error;
}

/**
 * Resolves `rel` (relative, `/` separators) below `root` without following a symbolic link in any
 * component: `root` itself must not be a link, every existing folder on the way must be a real
 * folder and the final component must not be a link. Commands may write anything into an
 * instance's work folder, so the CLI (which runs outside the sandbox) uses this for every path it
 * reads, writes or removes there.
 */
export async function containedPath(root: string, rel: string, label: string): Promise<ContainedPath> {
  const parts = rel ? rel.split("/") : [];
  if (parts.some((part) => part === "" || part === "." || part === "..")) throw new Error(`${label}: ${rel} is not a normalized relative path.`);
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink()) throw new Error(`${label}: ${root} is a symbolic link; links are refused.`);
  if (parts.length === 0) return { path: root, info: rootInfo };
  if (!rootInfo.isDirectory()) throw new Error(`${label}: ${root} is not a folder.`);
  let path = root;
  for (let index = 0; index < parts.length; index += 1) {
    path = join(path, parts[index]!);
    const info = await lstat(path).catch(missing);
    const shown = parts.slice(0, index + 1).join("/");
    if (!info) return { path: join(root, ...parts), info: undefined };
    if (info.isSymbolicLink()) throw new Error(`${label}: ${shown} is a symbolic link; links are refused. Nothing was changed.`);
    if (index === parts.length - 1) return { path, info };
    if (!info.isDirectory()) throw new Error(`${label}: ${shown} is not a folder. Nothing was changed.`);
  }
  return { path, info: undefined };
}

/** A file's location as a root and a relative path; a bare file is its parent plus its name. */
function split(root: string, rel: string): [string, string] {
  return rel ? [root, rel] : [dirname(root), basename(root)];
}

/**
 * Copies one regular file and checks the copy's digest. Neither side is resolved through a link
 * (see `containedPath`); an existing regular file at the destination is replaced, and the copy is
 * created exclusively, so a link planted between the check and the copy is never written through.
 */
export async function copyFileVerified(
  from: { root: string; rel: string },
  to: { root: string; rel: string },
  sha256: string,
  mode: number,
  label: string,
): Promise<void> {
  const [fromRoot, fromRel] = split(from.root, from.rel);
  const [toRoot, toRel] = split(to.root, to.rel);
  const source = await containedPath(fromRoot, fromRel, label);
  if (!source.info?.isFile()) throw new Error(`${label} is not a regular file.`);
  await mkdir(toRoot, { recursive: true, mode: 0o700 });
  const target = await containedPath(toRoot, toRel, label);
  if (target.info) {
    if (!target.info.isFile()) throw new Error(`${label}: the destination is not a regular file. Nothing was changed.`);
    await rm(target.path);
  } else {
    await mkdir(dirname(target.path), { recursive: true, mode: 0o700 });
    // Re-check: the folders just created (or found) must still be real folders below the root.
    await containedPath(toRoot, toRel.split("/").slice(0, -1).join("/"), label);
  }
  await copyFile(source.path, target.path, constants.COPYFILE_EXCL);
  await chmod(target.path, mode);
  if ((await fileSha256(target.path)) !== sha256) throw new Error(`${label} does not match its recorded digest.`);
}

/** Copies the listed files from `fromRoot` to `toRoot` and checks each copy's digest. */
export async function copyVerified(fromRoot: string, toRoot: string, files: readonly TreeFile[]): Promise<void> {
  for (const file of files) {
    await copyFileVerified({ root: fromRoot, rel: file.path }, { root: toRoot, rel: file.path }, file.sha256, file.mode, file.path || fromRoot);
  }
}
