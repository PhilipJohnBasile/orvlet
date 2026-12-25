// Converges the Host's artifact store and review comment files to the artifact encryption posture
// (specs/encrypted-storage.md, "Artifact and review encryption"): encrypt, decrypt, rotate or apply a
// changed selection. Each task is converted under the same file lock its store's writers hold, each
// file is replaced atomically, leftover temporary files are removed, and a file that cannot be
// opened is left exactly as it is and reported.
import { open, readFile, readdir, rm } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { withFileLock } from "@orvlet/shared/node";
import type { StorageKey } from "@orvlet/shared/storage-encryption";
import { writeBytesAtomically } from "../artifacts/artifactIndex.js";
import {
  ARTIFACT_FILE_MAGIC,
  ARTIFACT_TEMP_INFIX,
  artifactFileAad,
  escapeArtifactPlaintext,
  openStoredArtifactFile,
  sealArtifactFile,
  sealedArtifactFileKeyId,
  storedArtifactFileKind,
  type ArtifactEncryptionScope,
} from "./artifactEnvelope.js";

export interface ArtifactConversionRoots {
  artifacts: string;
  reviewComments: string;
}

export interface ArtifactConversionOptions {
  roots: ArtifactConversionRoots;
  /** Whether files of the scope must end up sealed with `key`. */
  encrypts: (scope: ArtifactEncryptionScope) => boolean;
  /** The key new seals use (the marker's key); required when a scope is encrypted. */
  key?: StorageKey;
  /** Every key of the keyring, to open files sealed before a rotation. */
  keyFor: (keyId: string) => StorageKey | undefined;
  onProgress?: (progress: { done: number; total: number }) => void;
  /** Tests: called after each rewritten file. */
  afterUnit?: () => void | Promise<void>;
}

export interface ArtifactConversionResult {
  /** Files rewritten in this pass. */
  changed: number;
  /** Leftover temporary files of interrupted writes that were removed. */
  removedTemporary: number;
  /** Files whose stored form differs from the target and that could not be opened (left as they are). */
  unreadable: number;
  firstUnreadable?: string;
}

interface ConversionUnit {
  scope: ArtifactEncryptionScope;
  root: string;
  /** The store's lock target for this task; absent for a stray file outside any task. */
  lockTarget?: string;
  /** A task folder (artifacts) or the task's files (review comments). */
  directory?: string;
  files?: string[];
}

const LOCK_SUFFIX = ".lock";
const LEGACY_TEMP_PATTERN = /\.[0-9a-f-]{36}\.tmp$/u;

function isTemporaryName(name: string): boolean {
  return name.includes(ARTIFACT_TEMP_INFIX) || LEGACY_TEMP_PATTERN.test(name);
}

async function listDirectory(directory: string) {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Regular files under `directory`, skipping lock folders. */
async function walkFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await listDirectory(directory)) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!entry.name.endsWith(LOCK_SUFFIX)) files.push(...(await walkFiles(path)));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files.sort();
}

/** The review comment file a name belongs to (`<taskKey>.json`, its set-aside and temporary copies). */
function reviewFileOf(name: string): string | undefined {
  const index = name.indexOf(".json");
  return index > 0 ? name.slice(0, index + ".json".length) : undefined;
}

async function listUnits(roots: ArtifactConversionRoots): Promise<ConversionUnit[]> {
  const units: ConversionUnit[] = [];
  for (const entry of await listDirectory(roots.artifacts)) {
    const path = join(roots.artifacts, entry.name);
    if (entry.isDirectory() && !entry.name.endsWith(LOCK_SUFFIX)) {
      units.push({ scope: "artifacts", root: roots.artifacts, lockTarget: join(path, "index.json"), directory: path });
    } else if (entry.isFile()) {
      units.push({ scope: "artifacts", root: roots.artifacts, files: [path] });
    }
  }
  const reviewGroups = new Map<string, string[]>();
  for (const entry of await listDirectory(roots.reviewComments)) {
    if (!entry.isFile()) continue;
    const owner = reviewFileOf(entry.name) ?? entry.name;
    reviewGroups.set(owner, [...(reviewGroups.get(owner) ?? []), join(roots.reviewComments, entry.name)]);
  }
  for (const [owner, files] of [...reviewGroups].sort(([left], [right]) => (left < right ? -1 : 1))) {
    units.push({
      scope: "reviewComments",
      root: roots.reviewComments,
      ...(reviewFileOf(owner) ? { lockTarget: join(roots.reviewComments, owner) } : {}),
      files,
    });
  }
  return units;
}

async function unitFiles(unit: ConversionUnit): Promise<string[]> {
  if (unit.directory) return walkFiles(unit.directory);
  // Review files are listed again inside the lock: a writer may have replaced them since.
  if (unit.lockTarget) {
    const owner = relative(unit.root, unit.lockTarget);
    return (await listDirectory(unit.root))
      .filter((entry) => entry.isFile() && reviewFileOf(entry.name) === owner)
      .map((entry) => join(unit.root, entry.name))
      .sort();
  }
  return unit.files ?? [];
}

function relativeStorePath(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

/** Counts the files that are not yet in the target form (first bytes only); temporary files count too. */
export async function countPendingArtifactFiles(
  options: Pick<ArtifactConversionOptions, "roots" | "encrypts" | "key">,
): Promise<number> {
  let pending = 0;
  for (const unit of await listUnits(options.roots)) {
    for (const path of await unitFiles(unit)) {
      const name = path.slice(path.lastIndexOf(sep) + 1);
      if (isTemporaryName(name)) {
        pending += 1;
        continue;
      }
      const handle = await open(path, "r").catch(() => null);
      if (!handle) continue;
      try {
        const head = Buffer.alloc(ARTIFACT_FILE_MAGIC.length + 8);
        const { bytesRead } = await handle.read(head, 0, head.length, 0);
        const bytes = head.subarray(0, bytesRead);
        const sealedWith = storedArtifactFileKind(bytes) === "sealed" ? sealedArtifactFileKeyId(bytes) : undefined;
        const wanted = options.encrypts(unit.scope);
        const sealed = storedArtifactFileKind(bytes) === "sealed";
        if (wanted ? !sealed || sealedWith !== options.key?.keyId : sealed) pending += 1;
      } finally {
        await handle.close();
      }
    }
  }
  return pending;
}

/** One pass over both roots. Callers repeat passes until one changes nothing. */
export async function convergeArtifactFiles(options: ArtifactConversionOptions): Promise<ArtifactConversionResult> {
  const result: ArtifactConversionResult = { changed: 0, removedTemporary: 0, unreadable: 0 };
  const units = await listUnits(options.roots);
  let total = 0;
  for (const unit of units) total += (await unitFiles(unit)).length;
  let done = 0;
  options.onProgress?.({ done, total });

  const convertFile = async (unit: ConversionUnit, path: string): Promise<void> => {
    const name = path.slice(path.lastIndexOf(sep) + 1);
    if (isTemporaryName(name)) {
      // Left by an interrupted write; the store's writers hold this lock, so none is in progress.
      await rm(path, { force: true });
      result.removedTemporary += 1;
      return;
    }
    const relativePath = relativeStorePath(unit.root, path);
    let stored: Buffer;
    try {
      stored = await readFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const kind = storedArtifactFileKind(stored);
    const wanted = options.encrypts(unit.scope);
    if (wanted && !options.key) throw new Error("The artifact encryption key is not available.");
    if (wanted ? kind === "sealed" && sealedArtifactFileKeyId(stored) === options.key!.keyId : kind !== "sealed") return;
    let next: Buffer;
    try {
      const plaintext = openStoredArtifactFile(unit.scope, relativePath, stored, options.keyFor);
      next = wanted
        ? sealArtifactFile(options.key!, artifactFileAad(unit.scope, relativePath), plaintext)
        : escapeArtifactPlaintext(plaintext);
    } catch (error) {
      result.unreadable += 1;
      result.firstUnreadable ??= `${relativePath}: ${(error instanceof Error ? error.message : String(error)).replace(/\.$/u, "")}`;
      return;
    }
    await writeBytesAtomically(path, next);
    result.changed += 1;
    await options.afterUnit?.();
  };

  for (const unit of units) {
    const run = async () => {
      for (const path of await unitFiles(unit)) {
        await convertFile(unit, path);
        done += 1;
        options.onProgress?.({ done, total: Math.max(total, done) });
      }
    };
    if (unit.lockTarget) await withFileLock(unit.lockTarget, run);
    else await run();
  }
  return result;
}
