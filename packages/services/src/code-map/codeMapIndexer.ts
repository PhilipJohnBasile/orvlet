// One incremental code map run (specs/code-map.md, "What is indexed" and "Incremental index runs").
// The service owns scheduling and persistence; this module turns the project files plus the previous
// index into the next index and never writes anything itself.
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import ignoreFactory from "ignore";
import type { Ignore } from "ignore";
import {
  CODE_MAP_FILE_MAX_BYTES,
  CODE_MAP_MAX_CHUNKS,
  CODE_MAP_MAX_FILES,
  hardLinkMayExposeSecret,
  isSecretFilePath,
  type CodeMapLanguage,
} from "@orvlet/shared";
import { resolveCodeImports } from "./codeMapGraph.js";
import {
  CODE_MAP_EXTRACTOR_VERSION,
  CODE_MAP_SCHEMA_VERSION,
  type StoredCodeChunk,
  type StoredCodeFile,
  type StoredCodeMapIndex,
  type StoredCodeRevision,
} from "./codeMapModel.js";
import type { CodeMapParser } from "./codeMapParser.js";
import { chunkCodeFile } from "./codeMapSearch.js";

export const CODE_MAP_SKIP_SECRET = "May contain secrets";
export const CODE_MAP_SKIP_LIMIT = "Code map limit reached";
export const CODE_MAP_SKIP_OUTSIDE = "Links to files outside the project are not followed";
/** Folders walked per run at most (the file limit alone does not bound a walk of empty folders). */
export const CODE_MAP_MAX_DIRECTORIES = 20_000;

interface WalkLimits {
  maxDirectories?: number;
  timeMs?: number;
  timeMessage?: string;
}
export const CODE_MAP_PARTLY_INDEXED = "Partly indexed: nested deeper than 1,000 levels or more than 1,000,000 syntax nodes";
const MAX_SKIPPED_RECORDED = 1_000;
const YIELD_EVERY_FILES = 25;
const SKIPPED_FOLDERS = new Set(["node_modules", "__pycache__", "dist", "build", "out", "coverage", "target", "vendor"]);
// The package's default export is callable at runtime; its typings describe a namespace.
const createIgnoreMatcher: () => Ignore = ignoreFactory as unknown as () => Ignore;

const LANGUAGE_BY_EXTENSION: Record<string, CodeMapLanguage> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".pyi": "python",
  ".rs": "rust",
  ".java": "java",
};

export function codeMapLanguageFor(path: string): CodeMapLanguage | undefined {
  // Declaration files describe other code; they are indexed like any TypeScript file.
  return LANGUAGE_BY_EXTENSION[extname(path).toLowerCase()];
}

interface Candidate {
  absolute: string;
  path: string;
  language: CodeMapLanguage;
}

interface Enumeration {
  candidates: Candidate[];
  skipped: { path: string; reason: string }[];
  limitReached: boolean;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Building the code map was cancelled.");
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function isSecret(absolute: string): Promise<boolean> {
  if (isSecretFilePath(absolute)) return true;
  const real = await realpath(absolute).catch(() => undefined);
  if (real !== undefined && isSecretFilePath(real)) return true;
  const info = await stat(absolute).catch(() => undefined);
  return info !== undefined && hardLinkMayExposeSecret(real ?? absolute, { isFile: info.isFile(), linkCount: info.nlink });
}

interface IgnoreScope {
  /** Folder of the .gitignore, relative to the root ("" for the root). */
  base: string;
  matcher: Ignore;
}

function ignoredBy(scopes: readonly IgnoreScope[], relativePath: string, folder: boolean): boolean {
  for (const scope of scopes) {
    const local = scope.base ? relativePath.slice(scope.base.length + 1) : relativePath;
    if (!local) continue;
    if (scope.matcher.ignores(folder ? `${local}/` : local)) return true;
  }
  return false;
}

function isInside(root: string, path: string): boolean {
  const relation = relative(root, path);
  return relation !== "" && !relation.startsWith("..") && !isAbsolute(relation);
}

async function enumerate(root: string, signal: AbortSignal, limits: WalkLimits = {}): Promise<Enumeration> {
  const result: Enumeration = { candidates: [], skipped: [], limitReached: false };
  const realRoot = await realpath(root).catch(() => root);
  const maxDirectories = limits.maxDirectories ?? CODE_MAP_MAX_DIRECTORIES;
  const deadline = limits.timeMs !== undefined ? Date.now() + limits.timeMs : undefined;
  let directories = 0;
  const skip = (path: string, reason: string): void => {
    if (result.skipped.length < MAX_SKIPPED_RECORDED) result.skipped.push({ path, reason });
  };
  const walk = async (folder: string, scopes: IgnoreScope[]): Promise<void> => {
    throwIfAborted(signal);
    if (deadline !== undefined && Date.now() > deadline) throw new Error(limits.timeMessage ?? "The project walk took too long.");
    if (++directories > maxDirectories) {
      if (!result.limitReached) skip(relative(root, folder).split(sep).join("/") || ".", `More than ${maxDirectories.toLocaleString("en-US")} folders; the rest are not walked`);
      result.limitReached = true;
      return;
    }
    const relativeFolder = relative(root, folder).split(sep).join("/");
    const gitignore = await readFile(join(folder, ".gitignore"), "utf8").catch(() => undefined);
    const active = gitignore === undefined ? scopes : [...scopes, { base: relativeFolder, matcher: createIgnoreMatcher().add(gitignore) }];
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolute = join(folder, entry.name);
      const path = relative(root, absolute).split(sep).join("/");
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || SKIPPED_FOLDERS.has(entry.name)) continue;
        if (ignoredBy(active, path, true)) continue;
        await walk(absolute, active);
        continue;
      }
      if (ignoredBy(active, path, false)) continue;
      const language = codeMapLanguageFor(entry.name);
      if (!language) continue;
      if (entry.isSymbolicLink()) {
        // Links to folders are not followed; a link to a file is checked on both ends and must stay
        // inside the project, so a link never brings outside files into the index or embeddings.
        const target = await stat(absolute).catch(() => undefined);
        if (!target?.isFile()) continue;
        const real = await realpath(absolute).catch(() => undefined);
        if (!real || !isInside(realRoot, real)) {
          skip(path, CODE_MAP_SKIP_OUTSIDE);
          continue;
        }
      } else if (!entry.isFile()) {
        continue;
      }
      if (await isSecret(absolute)) {
        skip(path, CODE_MAP_SKIP_SECRET);
        continue;
      }
      if (result.candidates.length >= CODE_MAP_MAX_FILES) {
        result.limitReached = true;
        skip(path, CODE_MAP_SKIP_LIMIT);
        continue;
      }
      result.candidates.push({ absolute, path, language });
    }
  };
  await walk(root, []);
  return result;
}

export interface CodeMapRunInput {
  workspaceKey: string;
  root: string;
  previous: StoredCodeMapIndex | undefined;
  parser: () => Promise<CodeMapParser>;
  signal: AbortSignal;
  onProgress?: (processedFiles: number, totalFiles: number) => void;
  now?: () => number;
  /**
   * Relative paths whose previous record is not reused even when size and mtime are unchanged: a
   * packet found their content hash differs (specs/code-map.md, "Task context packets").
   */
  reparse?: ReadonlySet<string>;
  /** The source revision observed for this run, stored with the index. */
  revision?: StoredCodeRevision;
}

type FileOutcome =
  | { kind: "reused"; file: StoredCodeFile }
  | { kind: "parsed"; file: StoredCodeFile; chunks: StoredCodeChunk[]; truncated?: boolean }
  | { kind: "skipped"; reason: string };

async function indexFile(
  candidate: Candidate,
  previous: StoredCodeFile | undefined,
  reusable: boolean,
  getParser: () => Promise<CodeMapParser>,
  forceRead = false,
): Promise<FileOutcome> {
  const info = await stat(candidate.absolute).catch(() => undefined);
  if (!info?.isFile()) return { kind: "skipped", reason: "Not found" };
  if (hardLinkMayExposeSecret(candidate.absolute, { isFile: true, linkCount: info.nlink })) {
    return { kind: "skipped", reason: CODE_MAP_SKIP_SECRET };
  }
  if (reusable && previous && previous.size === info.size && previous.mtimeMs === info.mtimeMs && !forceRead) {
    return { kind: "reused", file: previous };
  }
  if (info.size > CODE_MAP_FILE_MAX_BYTES) return { kind: "skipped", reason: "Larger than 1 MiB" };
  const bytes = await readFile(candidate.absolute);
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (reusable && previous && previous.sha256 === hash) {
    return { kind: "reused", file: { ...previous, size: info.size, mtimeMs: info.mtimeMs } };
  }
  if (bytes.subarray(0, 8192).includes(0)) return { kind: "skipped", reason: "Not a text file" };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^﻿/u, "");
  } catch {
    return { kind: "skipped", reason: "Not UTF-8 text" };
  }
  let extracted: Awaited<ReturnType<CodeMapParser["parse"]>>;
  try {
    extracted = await (await getParser()).parse(text, candidate.language);
  } catch (error) {
    // A file over the time budget (or one the parser rejects) is skipped, not the whole run.
    return { kind: "skipped", reason: `Parsing failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  const file: StoredCodeFile = {
    path: candidate.path,
    language: candidate.language,
    size: info.size,
    mtimeMs: info.mtimeMs,
    sha256: hash,
    definitions: extracted.definitions,
    references: extracted.references,
    calls: extracted.calls,
    imports: extracted.imports.map((specifier) => ({
      specifier,
      ...(extracted.importBindings?.[specifier] ? { bindings: extracted.importBindings[specifier] } : {}),
    })),
  };
  return { kind: "parsed", file, chunks: chunkCodeFile(file, text), ...(extracted.truncated ? { truncated: true } : {}) };
}

/** Builds the next index from the project files and the previous index; unchanged files are reused. */
export async function runCodeMapIndex(input: CodeMapRunInput): Promise<StoredCodeMapIndex> {
  const now = input.now ?? Date.now;
  const enumeration = await enumerate(input.root, input.signal);
  const previous = input.previous;
  const reusable = previous !== undefined && previous.extractorVersion === CODE_MAP_EXTRACTOR_VERSION && previous.root === input.root;
  const previousFiles = new Map((reusable ? previous.files : []).map((file) => [file.path, file]));
  const previousChunks = new Map<string, StoredCodeChunk[]>();
  const previousVectors = new Map<string, StoredCodeChunk>();
  for (const chunk of previous?.chunks ?? []) {
    const list = previousChunks.get(chunk.path);
    if (list) list.push(chunk);
    else previousChunks.set(chunk.path, [chunk]);
    if (chunk.vector) previousVectors.set(`${chunk.path}\u0000${chunk.sha256}`, chunk);
  }
  let parser: Promise<CodeMapParser> | undefined;
  const getParser = (): Promise<CodeMapParser> => (parser ??= input.parser());
  const files: StoredCodeFile[] = [];
  const chunks: StoredCodeChunk[] = [];
  const skipped = [...enumeration.skipped];
  let limitReached = enumeration.limitReached;
  const total = enumeration.candidates.length;
  input.onProgress?.(0, total);
  try {
    for (const [position, candidate] of enumeration.candidates.entries()) {
      throwIfAborted(input.signal);
      if (position % YIELD_EVERY_FILES === 0) await yieldToEventLoop();
      const outcome = await indexFile(candidate, previousFiles.get(candidate.path), reusable, getParser, input.reparse?.has(candidate.path) === true);
      if (outcome.kind === "skipped") {
        if (skipped.length < MAX_SKIPPED_RECORDED) skipped.push({ path: candidate.path, reason: outcome.reason });
      } else {
        if (outcome.kind === "parsed" && outcome.truncated && skipped.length < MAX_SKIPPED_RECORDED) {
          skipped.push({ path: candidate.path, reason: CODE_MAP_PARTLY_INDEXED });
        }
        files.push(outcome.file);
        const fileChunks = outcome.kind === "parsed" ? outcome.chunks : (previousChunks.get(candidate.path) ?? []);
        for (const chunk of fileChunks) {
          if (chunks.length >= CODE_MAP_MAX_CHUNKS) {
            limitReached = true;
            break;
          }
          // A chunk whose text is unchanged keeps its vector; changed text never keeps an old one.
          const kept = previousVectors.get(`${chunk.path}\u0000${chunk.sha256}`);
          chunks.push(kept?.vector ? { ...chunk, vector: kept.vector, ...(kept.vectorIdentity ? { vectorIdentity: kept.vectorIdentity } : {}) } : { ...chunk });
        }
      }
      input.onProgress?.(position + 1, total);
    }
  } finally {
    if (parser) void parser.then((created) => created.dispose(), () => undefined);
  }
  throwIfAborted(input.signal);
  // Records are copies, so resolving imports never mutates the previous index a reader may hold.
  const resolvedFiles = files.map((file) => ({
    ...file,
    imports: file.imports.map(({ specifier, bindings }) => ({ specifier, ...(bindings ? { bindings } : {}) })),
  }));
  resolveCodeImports(resolvedFiles);
  return {
    schemaVersion: CODE_MAP_SCHEMA_VERSION,
    extractorVersion: CODE_MAP_EXTRACTOR_VERSION,
    workspaceKey: input.workspaceKey,
    root: input.root,
    indexedAt: now(),
    ...(input.revision ? { revision: input.revision } : {}),
    files: resolvedFiles,
    chunks,
    skipped: skipped.slice(0, MAX_SKIPPED_RECORDED),
    ...(limitReached ? { limitReached: true } : {}),
  };
}

export const CODE_MAP_FRESHNESS_TIME_MS = 20_000;

/** Added, changed and removed files since `index`, from a stat-only walk (no file reads). */
export async function checkCodeMapFreshness(
  root: string,
  index: StoredCodeMapIndex | undefined,
  signal: AbortSignal,
  limits: { timeMs?: number; timeMessage?: string } = {},
): Promise<{ added: number; changed: number; removed: number }> {
  const enumeration = await enumerate(root, signal, {
    timeMs: limits.timeMs ?? CODE_MAP_FRESHNESS_TIME_MS,
    timeMessage: limits.timeMessage ?? "Checking freshness took longer than 20 seconds; press Refresh instead.",
  });
  const known = new Map((index?.files ?? []).map((file) => [file.path, file]));
  const skipped = new Set((index?.skipped ?? []).map((entry) => entry.path));
  let added = 0;
  let changed = 0;
  const present = new Set<string>();
  for (const candidate of enumeration.candidates) {
    throwIfAborted(signal);
    present.add(candidate.path);
    const file = known.get(candidate.path);
    if (!file) {
      if (!skipped.has(candidate.path)) added += 1;
      continue;
    }
    const info = await lstat(candidate.absolute).then(() => stat(candidate.absolute)).catch(() => undefined);
    if (!info || info.size !== file.size || info.mtimeMs !== file.mtimeMs) changed += 1;
  }
  let removed = 0;
  for (const path of known.keys()) if (!present.has(path)) removed += 1;
  return { added, changed, removed };
}
