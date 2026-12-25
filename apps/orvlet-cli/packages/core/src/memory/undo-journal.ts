// Undo of one memory change (specs/agent-memory.md, "Memory changes are visible and can be undone").
// While a change runs, the store remembers the content every file had before it was first touched;
// afterwards the journal holds the content before and after, and undo restores the "before" state
// only when every file still has the "after" content. A memory the change created is moved to
// archive/ rather than deleted.

import { join, relative, sep } from "node:path";
import type { FileSystemPort } from "@orvlet/contracts";

import { MEMORY_INDEX_FILE_NAME } from "./record.js";
import { MemoryStoreError, assertContainedPath } from "./store-guards.js";

export const MEMORY_UNDO_DIRECTORY = ".memory-undo";
const CHANGE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{7,63}$/u;
const ARCHIVE_DIRECTORY = "archive";

export interface MemoryUndoFile {
  /** Path relative to the memory folder (`name.md`, `archive/name.md` or `MEMORY.md`). */
  path: string;
  before: string | null;
  after: string | null;
}

export interface MemoryUndoJournal {
  version: 1;
  changeId: string;
  createdAt: number;
  names: string[];
  files: MemoryUndoFile[];
}

/** Remembers the first-seen content of every file a change touches. */
export class MemoryChangeRecorder {
  private readonly before = new Map<string, string | null>();

  constructor(private readonly read: (path: string) => Promise<string | undefined>) {}

  async remember(path: string): Promise<void> {
    if (this.before.has(path)) return;
    this.before.set(path, (await this.read(path)) ?? null);
  }

  async finish(rootDir: string, changeId: string, names: readonly string[], now: number): Promise<MemoryUndoJournal> {
    const files: MemoryUndoFile[] = [];
    for (const [path, before] of this.before) {
      const after = (await this.read(path)) ?? null;
      if (after === before) continue;
      files.push({ path: relative(rootDir, path).split(sep).join("/"), before, after });
    }
    return { version: 1, changeId, createdAt: now, names: [...names], files };
  }
}

export function assertChangeId(changeId: string): void {
  if (!CHANGE_ID_PATTERN.test(changeId)) throw new MemoryStoreError(`"${changeId}" is not a memory change id.`);
}

export function undoJournalPath(rootDir: string, changeId: string): string {
  assertChangeId(changeId);
  return join(rootDir, MEMORY_UNDO_DIRECTORY, `${changeId}.json`);
}

export function parseUndoJournal(content: string): MemoryUndoJournal {
  const parsed = JSON.parse(content) as Partial<MemoryUndoJournal>;
  if (parsed.version !== 1 || typeof parsed.changeId !== "string" || !Array.isArray(parsed.files)) {
    throw new MemoryStoreError("The undo record of this memory change is not readable.");
  }
  const files: MemoryUndoFile[] = [];
  for (const file of parsed.files) {
    if (
      !file ||
      typeof file.path !== "string" ||
      !isJournalPath(file.path) ||
      (file.before !== null && typeof file.before !== "string") ||
      (file.after !== null && typeof file.after !== "string")
    ) {
      throw new MemoryStoreError("The undo record of this memory change is not readable.");
    }
    files.push({ path: file.path, before: file.before, after: file.after });
  }
  return {
    version: 1,
    changeId: parsed.changeId,
    createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
    names: Array.isArray(parsed.names) ? parsed.names.filter((name): name is string => typeof name === "string") : [],
    files,
  };
}

/** Only the files the store itself writes can be in a journal. */
function isJournalPath(path: string): boolean {
  if (path === MEMORY_INDEX_FILE_NAME) return true;
  return /^(?:archive\/)?[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.md$/u.test(path);
}

/**
 * Restores the files of a journal. Refuses (and changes nothing) when any file no longer has the
 * content the change left.
 */
export async function applyUndoJournal(input: {
  fileSystem: FileSystemPort;
  rootDir: string;
  journal: MemoryUndoJournal;
  read: (path: string) => Promise<string | undefined>;
  signal?: AbortSignal;
}): Promise<void> {
  const { fileSystem, rootDir, journal, signal } = input;
  for (const file of journal.files) {
    const current = (await input.read(join(rootDir, file.path))) ?? null;
    if (current !== file.after) {
      throw new MemoryStoreError(
        `${file.path} changed after this memory change, so it was not undone. Edit the memory instead.`,
      );
    }
  }
  for (const file of journal.files) {
    const path = join(rootDir, file.path);
    await assertContainedPath(fileSystem, rootDir, path, signal);
    if (file.before !== null) {
      await fileSystem.writeTextFile({ path, content: file.before, createParents: true, atomic: true }, { signal });
      continue;
    }
    const isTopLevelMemory = file.path !== MEMORY_INDEX_FILE_NAME && !file.path.startsWith(`${ARCHIVE_DIRECTORY}/`);
    if (isTopLevelMemory && file.after !== null) {
      // A memory the change created goes to the archive, not away.
      const archivedPath = await freeArchivePath(rootDir,file.path.slice(0, -3), input.read);
      await assertContainedPath(fileSystem, rootDir, archivedPath, signal);
      await fileSystem.writeTextFile({ path: archivedPath, content: file.after, createParents: true, atomic: true }, { signal });
    }
    await fileSystem.removeFile({ path, missingOk: true }, { signal });
  }
}

/** Keeps the newest `keep` journals; older changes can no longer be undone from the conversation. */
export async function pruneUndoJournals(fileSystem: FileSystemPort, rootDir: string, keep: number, signal?: AbortSignal): Promise<void> {
  const directory = join(rootDir, MEMORY_UNDO_DIRECTORY);
  let entries;
  try {
    entries = (await fileSystem.listDirectory({ path: directory }, { signal })).entries;
  } catch {
    return;
  }
  const journals = entries.filter((entry) => entry.kind === "file" && entry.name.endsWith(".json"));
  if (journals.length <= keep) return;
  const dated = await Promise.all(
    journals.map(async (entry) => {
      const path = join(directory, entry.name);
      const info = await fileSystem.stat({ path }, { signal }).catch(() => undefined);
      return { path, mtimeMs: info?.mtimeMs ?? 0 };
    }),
  );
  dated.sort((left, right) => left.mtimeMs - right.mtimeMs);
  for (const old of dated.slice(0, dated.length - keep)) {
    await fileSystem.removeFile({ path: old.path, missingOk: true }, { signal });
  }
}

async function freeArchivePath(
  rootDir: string,
  name: string,
  read: (path: string) => Promise<string | undefined>,
): Promise<string> {
  for (let suffix = 1; suffix < 1000; suffix += 1) {
    const candidate = join(rootDir, ARCHIVE_DIRECTORY, `${suffix === 1 ? name : `${name}-${suffix}`}.md`);
    if ((await read(candidate)) === undefined) return candidate;
  }
  throw new MemoryStoreError(`The archive already holds too many copies of ${name}.md.`);
}

/** True when a journal holds a memory's content, index line or merged lines. */
export function journalMentionsMemory(raw: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const file = new RegExp(`^(?:archive/)?${escaped}(?:-\\d+)?\\.md$`, "u");
  const merged = `Merged from ${name} (`;
  const link = `](${name}.md)`;
  try {
    const journal = parseUndoJournal(raw);
    return (
      journal.names.includes(name) ||
      journal.files.some(
        (entry) =>
          file.test(entry.path) ||
          [entry.before, entry.after].some((content) => content !== null && (content.includes(merged) || content.includes(link))),
      )
    );
  } catch {
    return raw.includes(`${name}.md`) || raw.includes(merged);
  }
}

/**
 * Removes every undo journal that holds a deleted memory (specs/memory-review-corrections.md,
 * "Permanent deletion with propagation"), so neither Undo nor a file on disk brings it back.
 */
export async function purgeUndoJournals(
  fileSystem: FileSystemPort,
  rootDir: string,
  names: readonly string[],
  signal?: AbortSignal,
): Promise<number> {
  const directory = join(rootDir, MEMORY_UNDO_DIRECTORY);
  let entries;
  try {
    entries = (await fileSystem.listDirectory({ path: directory }, { signal })).entries;
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (entry.kind !== "file" || !entry.name.endsWith(".json")) continue;
    const path = join(directory, entry.name);
    await assertContainedPath(fileSystem, rootDir, path, signal);
    const raw = await fileSystem.readTextFile({ path }, { signal }).then((read) => read.content, () => undefined);
    if (raw === undefined || !names.some((name) => journalMentionsMemory(raw, name))) continue;
    await fileSystem.removeFile({ path, missingOk: true }, { signal });
    removed += 1;
  }
  return removed;
}
