// Finds extension files and folders (specs/extensions.md, "Sources"). Discovery reads directory
// listings and file contents asynchronously; it never runs extension code.
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, join, relative, sep } from "node:path";

export type ExtensionSource = "user" | "project" | "plugin";

export const EXTENSION_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/u;
const ENTRY_EXTENSIONS = [".ts", ".mts", ".js", ".mjs"] as const;
const SOURCE_FILE_EXTENSIONS = new Set([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"]);
const MAX_FOLDER_FILES = 500;
const MAX_FOLDER_DEPTH = 6;
const MAX_SOURCE_BYTES = 5 * 1024 * 1024;

export interface ExtensionCandidate {
  id: string;
  name: string;
  source: ExtensionSource;
  pluginId?: string;
  /** The entry file after `realpath` (or the entry as listed when it could not be resolved). */
  path: string;
  /** For a folder extension, the folder after `realpath`; its files may `require` each other. */
  folder?: string;
  /** Why the extension cannot load, found during discovery. */
  error?: string;
}

export interface ExtensionSourceFiles {
  /** Source text by real path: the entry file, or every source file of a folder extension. */
  files: Map<string, string>;
  /** SHA-256 over the files (relative path and content), as recorded when a project extension is enabled. */
  hash: string;
}

export interface DiscoverExtensionsInput {
  userDirectory: string;
  /** The project's `.orvlet/extensions`, only when project extensions may be listed. */
  projectDirectory?: string;
  plugins: ReadonlyArray<{ id: string; rootPath: string }>;
}

export async function discoverExtensionCandidates(
  input: DiscoverExtensionsInput,
): Promise<ExtensionCandidate[]> {
  const candidates: ExtensionCandidate[] = [];
  candidates.push(...(await discoverIn(input.userDirectory, "user")));
  if (input.projectDirectory) {
    candidates.push(...(await discoverIn(input.projectDirectory, "project", input.projectDirectory)));
  }
  for (const plugin of input.plugins) {
    const directory = join(plugin.rootPath, "extensions");
    candidates.push(...(await discoverIn(directory, "plugin", plugin.rootPath, plugin.id)));
  }
  return candidates;
}

async function discoverIn(
  directory: string,
  source: ExtensionSource,
  containRoot?: string,
  pluginId?: string,
): Promise<ExtensionCandidate[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const realContainRoot = containRoot ? await realpath(containRoot).catch(() => undefined) : undefined;
  const seen = new Set<string>();
  const result: ExtensionCandidate[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".") || entry.name.endsWith(".d.ts")) continue;
    const listedPath = join(directory, entry.name);
    const kind = await entryKind(entry, listedPath);
    let rawName: string;
    let entryPath: string | undefined;
    if (kind === "file") {
      const extension = extname(entry.name);
      if (!(ENTRY_EXTENSIONS as readonly string[]).includes(extension)) continue;
      rawName = basename(entry.name, extension);
      entryPath = listedPath;
    } else if (kind === "directory") {
      rawName = entry.name;
      entryPath = await findFolderEntry(listedPath);
      if (!entryPath) continue;
    } else {
      continue;
    }
    const name = rawName.toLowerCase();
    const id = source === "plugin" ? `plugin:${pluginId}:${name}` : `${source}:${name}`;
    const base = { id, name, source, ...(pluginId ? { pluginId } : {}) } as const;
    if (!EXTENSION_NAME_PATTERN.test(name)) {
      result.push({
        ...base,
        path: listedPath,
        error: `The extension name "${rawName}" is not allowed; use letters, digits, "-" and "_" (at most 48).`,
      });
      continue;
    }
    if (seen.has(name)) {
      result.push({ ...base, id: `${id}#${entry.name}`, path: listedPath, error: `Another extension is already named "${name}".` });
      continue;
    }
    seen.add(name);
    const realEntry = await realpath(entryPath).catch(() => undefined);
    if (!realEntry) {
      result.push({ ...base, path: entryPath, error: "The extension file cannot be read." });
      continue;
    }
    if (realContainRoot && !isInside(realEntry, realContainRoot)) {
      result.push({
        ...base,
        path: entryPath,
        error:
          source === "plugin"
            ? "The extension leaves its plugin through a link and is not loaded."
            : "The extension leaves the project through a link and is not loaded.",
      });
      continue;
    }
    const folder = kind === "directory" ? await realpath(listedPath).catch(() => undefined) : undefined;
    if (kind === "directory" && (!folder || (realContainRoot && !isInside(folder, realContainRoot)))) {
      result.push({ ...base, path: entryPath, error: "The extension folder cannot be resolved inside its source." });
      continue;
    }
    result.push({ ...base, path: realEntry, ...(folder ? { folder } : {}) });
  }
  return result;
}

async function entryKind(entry: Dirent, path: string): Promise<"file" | "directory" | "other"> {
  if (entry.isFile()) return "file";
  if (entry.isDirectory()) return "directory";
  if (entry.isSymbolicLink()) {
    const target = await stat(path).catch(() => undefined);
    if (target?.isFile()) return "file";
    if (target?.isDirectory()) return "directory";
  }
  return "other";
}

async function findFolderEntry(folder: string): Promise<string | undefined> {
  for (const extension of ENTRY_EXTENSIONS) {
    const candidate = join(folder, `index${extension}`);
    const info = await stat(candidate).catch(() => undefined);
    if (info?.isFile()) return candidate;
  }
  return undefined;
}

/** Reads the extension's source files (asynchronously, before any code runs) and hashes them. */
export async function readExtensionSourceFiles(candidate: ExtensionCandidate): Promise<ExtensionSourceFiles> {
  const files = new Map<string, string>();
  if (!candidate.folder) {
    files.set(candidate.path, await readBounded(candidate.path));
  } else {
    await collectFolderFiles(candidate.folder, candidate.folder, 0, files);
    if (!files.has(candidate.path)) files.set(candidate.path, await readBounded(candidate.path));
  }
  const root = candidate.folder ?? candidate.path;
  const hash = createHash("sha256");
  for (const path of [...files.keys()].sort()) {
    hash.update(candidate.folder ? relative(root, path).split(sep).join("/") : basename(path));
    hash.update("\0");
    hash.update(files.get(path)!);
    hash.update("\0");
  }
  return { files, hash: hash.digest("hex") };
}

async function collectFolderFiles(
  root: string,
  directory: string,
  depth: number,
  files: Map<string, string>,
): Promise<void> {
  if (depth > MAX_FOLDER_DEPTH) return;
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    if (files.size >= MAX_FOLDER_FILES) throw new Error(`The extension folder has more than ${MAX_FOLDER_FILES} source files.`);
    const listed = join(directory, entry.name);
    const real = await realpath(listed).catch(() => undefined);
    if (!real || !isInside(real, root)) continue;
    const info = await stat(real).catch(() => undefined);
    if (info?.isDirectory()) {
      await collectFolderFiles(root, real, depth + 1, files);
    } else if (info?.isFile() && SOURCE_FILE_EXTENSIONS.has(extname(real)) && !real.endsWith(".d.ts")) {
      files.set(real, await readBounded(real));
    }
  }
}

async function readBounded(path: string): Promise<string> {
  const info = await stat(path);
  if (info.size > MAX_SOURCE_BYTES) throw new Error(`${basename(path)} is larger than 5 MB.`);
  return await readFile(path, "utf8");
}

export function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[a-zA-Z]:/u.test(rel));
}
