// Workspace-side file access of the artifact store (specs/artifacts.md, "Version store"): reading an
// entry file with its contained relative assets for a capture, and writing a version's files back for
// a restore. Both refuse paths that leave the artifact's directory.
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import {
  ARTIFACT_LIMITS,
  getArtifactKindForPath,
  isSafeArtifactRelativePath,
} from "@orvlet/shared/artifacts";
import { extractRelativeReferences } from "./artifactReferences.js";

export interface CapturedFile {
  path: string;
  data: Buffer;
}

export function isInside(root: string, candidate: string): boolean {
  return candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

export async function readEntryFiles(path: string): Promise<{ entryReal: string; files: CapturedFile[] }> {
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error("Artifact path must be absolute");
  const kind = getArtifactKindForPath(path);
  if (!kind) throw new Error("This file type cannot be opened as an artifact");
  const entryReal = await realpath(path);
  const entryStat = await stat(entryReal);
  if (!entryStat.isFile()) throw new Error("Artifact path is not a file");
  if (entryStat.size > ARTIFACT_LIMITS.entryMaxBytes) {
    throw new Error("The artifact is larger than 5 MiB");
  }
  const directory = dirname(entryReal);
  const entryName = basename(entryReal);
  if (!isSafeArtifactRelativePath(entryName)) throw new Error("Unsupported artifact file name");
  const entryData = await readFile(entryReal);
  const files: CapturedFile[] = [{ path: entryName, data: entryData }];
  let total = entryData.byteLength;
  const references =
    kind === "html" || kind === "markdown" || kind === "svg"
      ? extractRelativeReferences(kind, entryData.toString("utf8"))
      : [];
  for (const reference of references) {
    if (reference === entryName || files.some((file) => file.path === reference)) continue;
    if (files.length > ARTIFACT_LIMITS.maxAssets) break;
    let assetReal: string;
    try {
      assetReal = await realpath(join(directory, ...reference.split("/")));
    } catch {
      continue;
    }
    // Symlinks and `..` that leave the artifact's directory are never read.
    if (!isInside(directory, assetReal)) continue;
    const assetStat = await stat(assetReal).catch(() => null);
    if (!assetStat?.isFile()) continue;
    if (total + assetStat.size > ARTIFACT_LIMITS.versionMaxBytes) {
      throw new Error("The artifact and its files are larger than 20 MiB");
    }
    const data = await readFile(assetReal);
    total += data.byteLength;
    files.push({ path: reference, data });
  }
  return { entryReal, files };
}

/** Writes `relativePath` under `directory`, refusing escapes and symlinked targets. */
export async function writeContainedFile(directory: string, relativePath: string, data: Buffer) {
  if (!isSafeArtifactRelativePath(relativePath)) throw new Error("Invalid artifact file path");
  const target = join(directory, ...relativePath.split("/"));
  const parent = dirname(target);
  await mkdir(parent, { recursive: true });
  const parentReal = await realpath(parent);
  if (parentReal !== directory && !isInside(directory, parentReal)) {
    throw new Error("Artifact file would leave its directory");
  }
  const existing = await lstat(target).catch(() => null);
  if (existing?.isSymbolicLink()) throw new Error("Artifact file is a symbolic link");
  const temp = `${target}.orvlet-restore-${process.pid}-${Date.now()}`;
  try {
    await writeFile(temp, data, { flag: "wx" });
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
}
