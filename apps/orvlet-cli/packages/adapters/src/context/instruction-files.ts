// ============================================================
// AGENTS.md discovery: the chain from the repository root to the working folder at task start, and
// nested files of folders the agent touches later (specs/project-knowledge.md, "Nested AGENTS.md
// files").
// ============================================================

import { open, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { NestedInstructionFile, NestedInstructionFilesRequest } from "@orvlet/contracts";
// The containment rule is shared with the Settings listing (packages/services config inheritance).
import { isPathInsideOrEqual as isInsideOrEqual, realPathStaysInside, realpathOrUndefined } from "@orvlet/shared/node";

/**
 * Per folder, the first existing name is read: `AGENTS.override.md` takes the place of `AGENTS.md`
 * (specs/instruction-controls.md).
 */
export const DEFAULT_INSTRUCTION_PRIORITY_FILES = ["AGENTS.override.md", "AGENTS.md"] as const;
/** One instruction file at task start. */
export const INSTRUCTION_FILE_MAX_BYTES = 100 * 1024;
/** All workspace AGENTS.md files together at task start (each file keeps its own 100 KiB cap). */
export const WORKSPACE_INSTRUCTIONS_TOTAL_MAX_BYTES = 200 * 1024;
/** Text of one nested file attached mid-conversation. */
export const NESTED_INSTRUCTION_MAX_CHARS = 32 * 1024;
/** Nested files attached after one model step. */
export const NESTED_INSTRUCTION_MAX_FILES = 3;
/** Folders whose instruction files are never attached (vendored code, Git internals). */
const EXCLUDED_SEGMENTS = new Set(["node_modules", ".git"]);

export interface InstructionFileLocation {
  filePath: string;
  fileName: string;
}

/**
 * Instruction files from `projectRoot` down to `startDir`, outermost first. Without a project root
 * (no `.git` above), only the nearest file walking up is returned, as before nested loading existed.
 */
export async function findInstructionFileChain(
  startDir: string,
  projectRoot: string | null,
  priorityFiles: string[],
): Promise<InstructionFileLocation[]> {
  const start = resolve(startDir);
  if (!projectRoot || !isInsideOrEqual(resolve(projectRoot), start)) {
    const nearest = await findNearestInstructionFile(start, projectRoot, priorityFiles);
    return nearest ? [nearest] : [];
  }
  const root = resolve(projectRoot);
  // A link that leads out of the repository is not followed, as for nested files: a cloned
  // repository's AGENTS.md or AGENTS.override.md must not pull another file into the prompt.
  const realRoot = await realpathOrUndefined(root);
  if (!realRoot) return [];
  const chain: InstructionFileLocation[] = [];
  let current = start;
  while (true) {
    const found = await firstExistingInstructionFile(current, priorityFiles, realRoot);
    if (found) chain.push(found);
    if (current === root || current === dirname(current)) break;
    current = dirname(current);
  }
  return chain.reverse();
}

async function findNearestInstructionFile(
  startDir: string,
  projectRoot: string | null,
  priorityFiles: string[],
): Promise<InstructionFileLocation | undefined> {
  let current = resolve(startDir);
  while (true) {
    // Without a repository, a file may only link inside the folder it was found in.
    const realFolder = await realpathOrUndefined(current);
    const found = realFolder ? await firstExistingInstructionFile(current, priorityFiles, realFolder) : undefined;
    if (found) return found;
    if (current === projectRoot || current === dirname(current)) return undefined;
    current = dirname(current);
  }
}

/**
 * The first priority name that exists in `directory` as a file. With `containRoot` (a real path),
 * a name whose real path leaves it is treated as missing, so the next name is tried.
 */
async function firstExistingInstructionFile(
  directory: string,
  priorityFiles: string[],
  containRoot?: string,
): Promise<InstructionFileLocation | undefined> {
  for (const fileName of priorityFiles) {
    const filePath = join(directory, fileName);
    if (!(await isFile(filePath))) continue;
    if (containRoot !== undefined && !(await realPathStaysInside(containRoot, filePath))) continue;
    return { filePath, fileName };
  }
  return undefined;
}

/**
 * Instruction files of the folders between the lookup root and each touched file that are not in
 * `loadedPaths`, outermost first, without duplicates and at most `maxFiles`.
 */
export async function resolveNestedInstructionFiles(
  request: NestedInstructionFilesRequest,
  findRoot: (startDir: string) => Promise<string | null>,
): Promise<NestedInstructionFile[]> {
  const priorityFiles = request.priorityFiles ?? [...DEFAULT_INSTRUCTION_PRIORITY_FILES];
  const maxChars = request.maxChars ?? NESTED_INSTRUCTION_MAX_CHARS;
  const maxFiles = request.maxFiles ?? NESTED_INSTRUCTION_MAX_FILES;
  if (request.touchedPaths.length === 0 || maxFiles <= 0) return [];

  const workspaceRoot = resolve(request.workspaceRoot);
  const lexicalRoot = (await findRoot(workspaceRoot)) ?? workspaceRoot;
  const realRoot = await realpathOrUndefined(lexicalRoot);
  if (!realRoot) return [];
  const loaded = new Set<string>();
  for (const path of request.loadedPaths) {
    loaded.add(resolve(path));
    const real = await realpathOrUndefined(path);
    if (real) loaded.add(real);
  }

  const results: NestedInstructionFile[] = [];
  for (const touched of request.touchedPaths) {
    const absolute = resolve(workspaceRoot, touched);
    for (const directory of foldersBetween(lexicalRoot, dirname(absolute))) {
      if (results.length >= maxFiles) return results;
      const found = await firstExistingInstructionFile(directory, priorityFiles, realRoot);
      if (!found || loaded.has(resolve(found.filePath))) continue;
      const real = await realpathOrUndefined(found.filePath);
      // Links out of the repository root are not followed.
      if (!real || loaded.has(real) || !isInsideOrEqual(realRoot, real)) continue;
      loaded.add(resolve(found.filePath));
      loaded.add(real);
      const file = await readBoundedText(real, maxChars);
      if (!file) continue;
      results.push({ filePath: real, directory: dirname(real), ...file });
    }
  }
  return results;
}

/** Folders from `root` down to `leaf`, both included; none when `leaf` is outside `root`. */
function foldersBetween(root: string, leaf: string): string[] {
  const rel = relative(root, leaf);
  if (rel.startsWith("..") || isAbsolute(rel)) return [];
  const segments = rel ? rel.split(sep) : [];
  if (segments.some((segment) => EXCLUDED_SEGMENTS.has(segment))) return [];
  const folders = [root];
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    folders.push(current);
  }
  return folders;
}

async function readBoundedText(
  path: string,
  maxChars: number,
): Promise<Pick<NestedInstructionFile, "content" | "sizeBytes" | "truncated"> | undefined> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return undefined;
    // Read at most four bytes per character so a huge file never fills memory.
    const limit = Math.min(info.size, maxChars * 4);
    const handle = await open(path, "r");
    let buffer: Buffer;
    try {
      buffer = Buffer.alloc(limit);
      const { bytesRead } = await handle.read(buffer, 0, limit, 0);
      buffer = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
    const text = buffer.toString("utf8");
    if (text.length <= maxChars && info.size <= limit) {
      return { content: text, sizeBytes: info.size, truncated: false };
    }
    const cut = text.slice(0, maxChars);
    const lastBreak = cut.lastIndexOf("\n");
    return {
      content: lastBreak > 0 ? cut.slice(0, lastBreak) : cut,
      sizeBytes: info.size,
      truncated: true,
    };
  } catch {
    return undefined;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
