// ============================================================
// Skills Root Scanning Rules (shared implementation)
// ============================================================

// Manifest of skills. Items can refer either to an individual skill directory or to a skill collection level.
// The root list contains SKILL.md. First identify root skills, then scan sublayer directories; stay consistent with desktop discovery rules.
// Avoid silently mishandling individual skills.
// The link is found in (countSkillFiles / collectSkillComponents); the sync code and skills adapter delegate to it.
// Because fs/promises is used, both sync/async variants are provided; the rule is written only once, and each variant implements it separately.
//
// Error contract: only "normal" failures—ENOENT (no such file or directory)—return an empty array when the directory is absent; all other errors
// (such as EACCES, EMFILE) must be propagated up and handled by the caller—either diagnosed as skill_scan_failed or
// Lower level. The outer catch cannot swallow all errors: permission errors would degrade into silence, skill_scan_failed
// Diagnosis becomes dead code, reintroducing the silent failure path.
//
// Trust boundaries: plugin-scope contents are untrusted; symbolic links (including Windows
// junctions—Dirent.isSymbolicLink/lstat returns true for both—can point outside the plugin roots
// Directory or file (directory level): skills/evil-link -> ../../outside; file level: SKILL.md -> ~/.aws/
// credentials). have tried realpath containment, But the boundaries as optional parameters spread along the data flow, each
// The file contact point must be remembered by the test (file level links, cross-plate relative The word, manifest Failure Returns
// Combined to a single rule: the plug-in scan does not follow the symbol link — the candidate, the sub-catalogue,
// SKILL.md The file three degrees completely refuse the link (refuse is no escape, without the need to determine where the link is directed).
// User level skills (~/.orvlet/skills of symlink Import is supported function) keep the default follow.

import { lstatSync, readdirSync, statSync } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { SKILL_FILE_NAME, shouldWalkSkillDirectoryEntry } from "@orvlet/shared";

interface ScanSkillFilesOptions {
  /**
   * If you follow the symbol link (catalog level and file level), default true (User level skills symlink Introduction
   * It is supported function). plugin-scope Scanning must be done false: The link can be referred to the plug-in root, refusing
   * The link refuses to escape, no need realpath judgment of direction.
   */
  followSymbolicLinks?: boolean;
}

/**
 * All the real exists under the root directory SKILL.md The absolute path (including the root itself).
 * The root directory does not exist or the directory returns the empty number; other errors in the scanning process ( EACCES And throw it upward.
 */
export async function scanSkillFilesUnderRoot(
  rootPath: string,
  options: ScanSkillFilesOptions = {},
): Promise<string[]> {
  const followSymlinks = options.followSymbolicLinks ?? true;
  // The root itself is the link (including junction)At the time, the plug-in scan is directly empty.
  if (!followSymlinks && (await isSymbolicLink(rootPath))) return [];

  const rootInfo = await stat(rootPath).catch((error) => {
    throwIfUnexpectedScanError(error);
    return null;
  });
  if (!rootInfo?.isDirectory()) return [];

  const files: string[] = [];
  const own = join(rootPath, SKILL_FILE_NAME);
  // No root itself SKILL.md It’s normal, keep scanning a sublayer directory.
  if (await isLoadableSkillFile(own, followSymlinks)) files.push(own);

  const entries = await readdir(rootPath, { withFileTypes: true });
  for (const entry of entries) {
    const walkable = entry.isDirectory() || (followSymlinks && entry.isSymbolicLink());
    if (!walkable) continue;
    if (!shouldWalkSkillDirectoryEntry(entry.name)) continue;
    // The path in the subcatalog must be validated by the file that is true: Category directory (for example, skills/engineering/)
    // Not the skill directory, the path out there is not; parseSkill It would be silent, but counting and
    // All components consume the result, and the non-existence check counts "nonexistent skills" into it.
    const candidate = join(rootPath, entry.name, SKILL_FILE_NAME);
    if (await isLoadableSkillFile(candidate, followSymlinks)) files.push(candidate);
  }
  return files;
}

/** scanSkillFilesUnderRoot The synchronized variable, the same error contract. */
export function scanSkillFilesUnderRootSync(
  rootPath: string,
  options: ScanSkillFilesOptions = {},
): string[] {
  const followSymlinks = options.followSymbolicLinks ?? true;
  if (!followSymlinks && isSymbolicLinkSync(rootPath)) return [];

  const rootInfo = statSyncOrNull(rootPath);
  if (!rootInfo?.isDirectory()) return [];

  const files: string[] = [];
  const own = join(rootPath, SKILL_FILE_NAME);
  if (isLoadableSkillFileSync(own, followSymlinks)) files.push(own);

  for (const entry of readdirSync(rootPath, { withFileTypes: true })) {
    const walkable = entry.isDirectory() || (followSymlinks && entry.isSymbolicLink());
    if (!walkable) continue;
    if (!shouldWalkSkillDirectoryEntry(entry.name)) continue;
    const candidate = join(rootPath, entry.name, SKILL_FILE_NAME);
    if (isLoadableSkillFileSync(candidate, followSymlinks)) files.push(candidate);
  }
  return files;
}

/**
 * SKILL.md The candidate can be charged: the real file is only collected. the link file is not followed by the link when the symbol is linked
 * (Included junction) all rejected — this is a document level escape (SKILL.md -> defense line of external arbitrary documents.
 */
async function isLoadableSkillFile(path: string, followSymlinks: boolean): Promise<boolean> {
  if (!followSymlinks && (await isSymbolicLink(path))) return false;
  const info = await stat(path).catch((error) => {
    throwIfUnexpectedScanError(error);
    return null;
  });
  return info?.isFile() ?? false;
}

function isLoadableSkillFileSync(path: string, followSymlinks: boolean): boolean {
  if (!followSymlinks && isSymbolicLinkSync(path)) return false;
  return statSyncOrNull(path)?.isFile() ?? false;
}

async function isSymbolicLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch {
    return false;
  }
}

function isSymbolicLinkSync(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function statSyncOrNull(path: string): { isFile(): boolean; isDirectory(): boolean } | null {
  try {
    return statSync(path);
  } catch (error) {
    throwIfUnexpectedScanError(error);
    return null;
  }
}

/** ENOENT (The path does not exist) is a scanning normal, sweetened; the rest of the error ( EACCES And throw it upward. */
function throwIfUnexpectedScanError(error: unknown): void {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  ) {
    return;
  }
  throw error;
}
