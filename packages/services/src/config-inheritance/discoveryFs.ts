// File helpers for config inheritance discovery (specs/config-inheritance.md). Asynchronous only;
// every read is bounded and every path stays inside its allowed root.

import { createHash } from "node:crypto";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { INHERITED_FILE_MAX_BYTES } from "@orvlet/shared/config-inheritance";

export interface BoundedFile {
  path: string;
  text: string;
  sizeBytes: number;
  truncated: boolean;
  /** SHA-256 of the bytes read (the whole file when not truncated). */
  sha256: string;
}

export function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`));
}

export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Reads at most `maxBytes` of a regular file. Returns null when the path does not exist or is not a
 * file, and when its real location leaves `containRoot` (a symbolic link out of the repository).
 * Other errors are thrown to the caller, which reports them.
 */
export async function readBoundedFile(
  path: string,
  options: { containRoot?: string; maxBytes?: number } = {},
): Promise<BoundedFile | null> {
  const maxBytes = options.maxBytes ?? INHERITED_FILE_MAX_BYTES;
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
  if (!info.isFile()) return null;
  if (options.containRoot) {
    const real = await realpath(path);
    const realRoot = await realpath(options.containRoot).catch(() => resolve(options.containRoot!));
    if (!isPathInside(realRoot, real)) return null;
  }
  const handle = await open(path, "r");
  try {
    const length = Math.min(info.size, maxBytes);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    const bytes = buffer.subarray(0, bytesRead);
    return {
      path,
      text: bytes.toString("utf8"),
      sizeBytes: info.size,
      truncated: info.size > maxBytes,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  } finally {
    await handle.close();
  }
}

export function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Files under `directory` whose name ends with one of `extensions`, sorted, depth-limited, without
 * following symbolic links to directories. Missing directories yield an empty list.
 */
export async function listFilesRecursive(
  directory: string,
  extensions: readonly string[],
  options: { maxDepth?: number; maxFiles?: number } = {},
): Promise<string[]> {
  const maxDepth = options.maxDepth ?? 6;
  const maxFiles = options.maxFiles ?? 500;
  const results: string[] = [];
  const walk = async (current: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (error) {
      if (isMissingPathError(error)) return;
      throw error;
    }
    for (const entry of entries.toSorted((left, right) => left.name.localeCompare(right.name))) {
      if (results.length >= maxFiles) return;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth && !entry.name.startsWith(".")) await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (extensions.some((extension) => entry.name.toLowerCase().endsWith(extension))) results.push(full);
    }
  };
  await walk(directory, 0);
  return results;
}

/** Immediate subdirectories (following links), sorted. */
export async function listSubdirectories(directory: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
  const result: string[] = [];
  for (const entry of entries.toSorted((left, right) => left.name.localeCompare(right.name))) {
    if (entry.name.startsWith(".")) continue;
    const full = join(directory, entry.name);
    if (entry.isDirectory() || (entry.isSymbolicLink() && (await isDirectory(full)))) result.push(full);
  }
  return result;
}

/** The nearest folder at or above `start` that contains `.git`, or null. */
export async function findRepositoryRoot(start: string): Promise<string | null> {
  let current = resolve(start);
  while (true) {
    try {
      await lstat(join(current, ".git"));
      return current;
    } catch {
      // keep walking
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** `start`, then each parent up to and including `root` (or only `start` without a root). */
export function ancestorDirectories(start: string, root: string | null): string[] {
  const directories: string[] = [];
  let current = resolve(start);
  while (true) {
    directories.push(current);
    if (!root || current === resolve(root)) break;
    const parent = dirname(current);
    if (parent === current || !isPathInside(root, parent)) break;
    current = parent;
  }
  return directories;
}

export interface Frontmatter {
  data: Record<string, unknown>;
  body: string;
  /** Set when a frontmatter block exists but is not valid YAML. */
  error?: string;
}

/** Splits a leading `---` YAML block from Markdown. Invalid YAML keeps the whole text as body. */
export function splitFrontmatter(text: string): Frontmatter {
  const normalized = text.replace(/^﻿/u, "").replace(/\r\n?/gu, "\n");
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/u.exec(normalized);
  if (!match) return { data: {}, body: normalized };
  const body = normalized.slice(match[0].length);
  try {
    const parsed: unknown = parseYaml(match[1]!, { maxAliasCount: 16 });
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { data: parsed as Record<string, unknown>, body };
    }
    return { data: {}, body };
  } catch {
    // Cursor writes unquoted globs such as `globs: *.ts`, which YAML reads as an alias; fall back
    // to plain `key: value` lines so those rules still work.
    const data: Record<string, unknown> = {};
    for (const line of match[1]!.split("\n")) {
      const pair = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/u.exec(line.trim());
      if (!pair) continue;
      const raw = pair[2]!.trim();
      data[pair[1]!] = raw === "true" ? true : raw === "false" ? false : raw.replace(/^["']|["']$/gu, "");
    }
    return Object.keys(data).length > 0
      ? { data, body }
      : { data: {}, body, error: "The frontmatter is not valid YAML." };
  }
}

export function frontmatterString(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
