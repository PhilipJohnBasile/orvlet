// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 JetBrains s.r.o.
// Modified by Orvlet contributors, 2026: rewritten from the upstream synchronous node:fs store into an
// asynchronous index over an injected SpecFileSystem (no *Sync calls); frontmatter-less specs under
// specs/ and SPEC.md files are indexed as implicit nodes (specs/spec-graph.md); file text is read on
// demand for search instead of being cached.
// Modified by Orvlet: changes are listed in third-party/copied-components.json and specs/spec-graph.md.
import { buildGraph, type SpecFileEntry, type SpecGraph } from "./graph.js";
import {
  firstHeading,
  implicitFrontmatter,
  implicitSpecId,
  isImplicitCandidate,
  markdownLinkTargets,
  resolveRelativeLink,
} from "./implicit.js";
import { FIELDS, type Frontmatter, isSpec, parseFile, scalar } from "./parse.js";
import type { SpecContentEntry, SpecFilters } from "./query.js";

export const IGNORED_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".claude",
  ".superpowers",
  ".gsd",
  ".mockups",
  ".playwright-mcp",
  ".orvlet",
]);

export const SPEC_FILE_EXTENSION = ".md";
const READ_CONCURRENCY = 16;
/** A larger file is not indexed (specs/spec-graph.md, "Bounds and safety"). */
export const MAX_SPEC_FILE_BYTES = 4_000_000;

export interface SpecDirEntry {
  readonly name: string;
  readonly kind: "file" | "directory" | "symlink" | "other";
}

/** The file access the index needs; the agent runtime and the Host each adapt their own. */
export interface SpecFileSystem {
  /** Entries of a directory, or null when it cannot be listed. */
  listDirectory(path: string): Promise<readonly SpecDirEntry[] | null>;
  /** Modification time and size of a file, or null when it is missing. */
  stat(path: string): Promise<{ mtimeMs: number; sizeBytes: number } | null>;
  readText(path: string): Promise<string>;
}

export interface SpecFileRecord {
  rel: string;
  frontmatter: Frontmatter;
  implicit: boolean;
}

interface CacheEntry {
  rel: string;
  mtimeMs: number;
  sizeBytes: number;
  /** Parsed frontmatter when the file is an explicit spec (id and type). */
  explicit: Frontmatter | null;
  /** Set for candidates without usable frontmatter. */
  title: string | undefined;
  linkTargets: string[];
  candidate: boolean;
}

function joinPath(base: string, name: string): string {
  const separator = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return base.endsWith(separator) ? `${base}${name}` : `${base}${separator}${name}`;
}

function compareNames(a: string, b: string): number {
  const x = a.normalize("NFC");
  const y = b.normalize("NFC");
  if (x !== y) return x < y ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

async function mapPool<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, items.length) }, worker));
  return results;
}

/** What an index remembers between scans; keep one per workspace to avoid re-reading unchanged files. */
export class SpecIndexState {
  readonly cache = new Map<string, CacheEntry>();
  graphCache: SpecGraph | null = null;
  recordsCache: SpecFileRecord[] = [];
  signature = "";
}

export class SpecIndex {
  private readonly cache: Map<string, CacheEntry>;

  constructor(
    readonly root: string,
    private readonly fs: SpecFileSystem,
    private readonly state: SpecIndexState = new SpecIndexState(),
  ) {
    this.cache = state.cache;
  }

  absPath(rel: string): string {
    return rel.split("/").reduce((base, segment) => joinPath(base, segment), this.root);
  }

  private async walk(dirAbs: string, dirRel: string, out: { abs: string; rel: string }[]): Promise<void> {
    const entries = await this.fs.listDirectory(dirAbs);
    if (entries === null) return;
    const sorted = [...entries].sort((a, b) => compareNames(a.name, b.name));
    for (const entry of sorted) {
      const rel = dirRel === "" ? entry.name : `${dirRel}/${entry.name}`;
      if (entry.kind === "directory") {
        if (!IGNORED_DIRS.has(entry.name)) await this.walk(joinPath(dirAbs, entry.name), rel, out);
      } else if (entry.kind === "file" && entry.name.endsWith(SPEC_FILE_EXTENSION)) {
        out.push({ abs: joinPath(dirAbs, entry.name), rel });
      }
    }
  }

  private async load(abs: string, rel: string): Promise<CacheEntry | null> {
    const stat = await this.fs.stat(abs);
    if (stat === null || stat.sizeBytes > MAX_SPEC_FILE_BYTES) return null;
    const cached = this.cache.get(rel);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.sizeBytes === stat.sizeBytes) return cached;
    let content: string;
    try {
      content = await this.fs.readText(abs);
    } catch {
      return null;
    }
    const { frontmatter } = parseFile(content);
    const explicit = isSpec(frontmatter) ? frontmatter : null;
    const candidate = explicit === null && isImplicitCandidate(rel);
    const entry: CacheEntry = {
      rel,
      mtimeMs: stat.mtimeMs,
      sizeBytes: stat.sizeBytes,
      explicit,
      title: candidate ? firstHeading(parseFile(content).body) : undefined,
      linkTargets: candidate ? markdownLinkTargets(content) : [],
      candidate,
    };
    this.cache.set(rel, entry);
    return entry;
  }

  /** Re-scans the root; unchanged files (same mtime and size) are not read again. */
  async refresh(): Promise<SpecFileRecord[]> {
    const files: { abs: string; rel: string }[] = [];
    await this.walk(this.root, "", files);
    const loaded = await mapPool(files, (file) => this.load(file.abs, file.rel));
    const live = new Set(files.map((f) => f.rel));
    let changed = false;
    for (const rel of [...this.cache.keys()]) {
      if (!live.has(rel)) {
        this.cache.delete(rel);
        changed = true;
      }
    }
    const entries = loaded.filter((e): e is CacheEntry => e !== null);
    const signature = entries.map((e) => `${e.rel}\u0000${e.mtimeMs}\u0000${e.sizeBytes}`).join("\n");
    const state = this.state;
    if (changed || signature !== state.signature || state.graphCache === null) {
      state.signature = signature;
      state.recordsCache = this.toRecords(entries);
      state.graphCache = buildGraph(state.recordsCache.map(toEntry));
    }
    return state.recordsCache;
  }

  private toRecords(entries: readonly CacheEntry[]): SpecFileRecord[] {
    const records: SpecFileRecord[] = [];
    const explicitIds = new Set<string>();
    for (const entry of entries) {
      if (entry.explicit) {
        explicitIds.add(scalar(entry.explicit, FIELDS.id) ?? "");
        records.push({ rel: entry.rel, frontmatter: entry.explicit, implicit: false });
      }
    }
    const idByPath = new Map<string, string>();
    for (const record of records) idByPath.set(record.rel, scalar(record.frontmatter, FIELDS.id) ?? "");
    const implicit = entries.filter((e) => e.candidate && !explicitIds.has(implicitSpecId(e.rel)));
    for (const entry of implicit) idByPath.set(entry.rel, implicitSpecId(entry.rel));
    for (const entry of implicit) {
      const references = new Set<string>();
      for (const target of entry.linkTargets) {
        const resolved = resolveRelativeLink(entry.rel, target);
        const id = resolved === undefined ? undefined : idByPath.get(resolved);
        if (id !== undefined && id !== implicitSpecId(entry.rel)) references.add(id);
      }
      records.push({ rel: entry.rel, frontmatter: implicitFrontmatter(entry.rel, entry.title, [...references]), implicit: true });
    }
    return records;
  }

  async graph(): Promise<SpecGraph> {
    await this.refresh();
    return this.state.graphCache ?? buildGraph([]);
  }

  async records(): Promise<SpecFileRecord[]> {
    return this.refresh();
  }

  /** Files that pass the metadata filters, with their text, for search. */
  async contentEntries(filters: SpecFilters = {}): Promise<SpecContentEntry[]> {
    const records = (await this.refresh()).filter((r) => matches(r.frontmatter, filters));
    const withText = await mapPool(records, async (record) => {
      try {
        return { path: record.rel, content: await this.fs.readText(this.absPath(record.rel)), frontmatter: record.frontmatter };
      } catch {
        return null;
      }
    });
    return withText.filter((e): e is SpecContentEntry => e !== null);
  }

  async recordForId(id: string): Promise<SpecFileRecord | undefined> {
    return (await this.refresh()).find((r) => scalar(r.frontmatter, FIELDS.id) === id);
  }
}

function matches(fm: Frontmatter, filters: SpecFilters): boolean {
  if (filters.type !== undefined && scalar(fm, FIELDS.type) !== filters.type) return false;
  if (filters.parent !== undefined && scalar(fm, FIELDS.parent) !== filters.parent) return false;
  const list = (key: string): string[] => {
    const value = fm[key];
    return Array.isArray(value) ? value : typeof value === "string" && value !== "" ? [value] : [];
  };
  if (filters.tag !== undefined && !list(FIELDS.tags).includes(filters.tag)) return false;
  if (filters.dependsOn !== undefined && !list(FIELDS.dependsOn).includes(filters.dependsOn)) return false;
  return true;
}

function toEntry(record: SpecFileRecord): SpecFileEntry {
  return { path: record.rel, frontmatter: record.frontmatter, implicit: record.implicit };
}

export type SpecPathResolution = { rel: string } | { error: string };

/** Checks a root-relative spec path as a tool input; the caller still resolves it inside the workspace. */
export function checkSpecPath(path: string): SpecPathResolution {
  if (path.trim() === "") return { error: "Path must not be empty." };
  if (path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:/u.test(path) || path.includes(":")) {
    return { error: `Path must be root-relative, not absolute: ${path}` };
  }
  const segments = path.replace(/\\/gu, "/").split("/").filter((s) => s !== "" && s !== ".");
  if (segments.includes("..")) return { error: `Path must stay inside the project root: ${path}` };
  if (segments.length === 0 || !path.endsWith(SPEC_FILE_EXTENSION)) {
    return { error: `Spec files must end in ${SPEC_FILE_EXTENSION}: ${path}` };
  }
  const ignored = segments.slice(0, -1).find((s) => IGNORED_DIRS.has(s));
  if (ignored !== undefined) return { error: `Path is inside an ignored directory ("${ignored}") and would not be indexed` };
  return { rel: segments.join("/") };
}
