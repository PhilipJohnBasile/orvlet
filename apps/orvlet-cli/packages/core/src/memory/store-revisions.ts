// Corrections, permanent deletion and exclusions on the file memory store
// (specs/memory-review-corrections.md). Every change goes through FileMemoryStore, so it stays inside
// the memory folder, and each one increments the folder's revision so running tasks refresh.

import { mergedSectionNames, stripMergedSections } from "./consolidation.js";
import {
  MEMORY_EXCLUSION_LIMIT,
  MemoryExclusionError,
  deletedExclusionFor,
  newExclusionId,
  newFingerprintSalt,
  normalizeExclusionPhrase,
  normalizeExclusionTaskId,
  type MemoryExclusion,
  type MemoryExclusionInput,
} from "./exclusions.js";
import { classifySensitive } from "./sensitive.js";
import { dropMemoryVectors } from "./hybrid-recall.js";
import { parseMemoryFile, toMemorySlug, updateMemoryFileContent, type MemoryRecord } from "./record.js";
import { MEMORY_ARCHIVE_DIRECTORY, MemoryStoreError, type FileMemoryStore } from "./store.js";
import { purgeUndoJournals } from "./undo-journal.js";

export const MEMORY_DELETE_LIMIT = 200;

/**
 * Replaces corrected memories with `by` (MemoryRetain `supersedes`): each is marked
 * `supersededBy`/`supersededAt` and moved to the archive. Returns the archived names.
 */
export async function supersedeMemories(store: FileMemoryStore, input: { by: string; names: readonly string[] }): Promise<string[]> {
  const names = [...new Set(input.names)].filter((name) => name !== input.by);
  for (const name of names) {
    if (!(await store.get(name))) throw new MemoryStoreError(`There is no memory named "${name}" to replace.`);
  }
  const archived: string[] = [];
  const at = new Date(store.now()).toISOString();
  for (const name of names) {
    await store.edit(name, { supersededBy: { name: input.by, at } });
    archived.push(await store.archive(name, "supersede"));
  }
  if (names.length > 0) await store.appendLog({ at: store.now(), action: "supersede", names: [input.by, ...names] });
  return archived;
}

/** Brings a replaced memory back as current (reversible preference changes). */
export async function restoreReplacedMemory(store: FileMemoryStore, name: string): Promise<MemoryRecord> {
  const restored = await store.restore(name);
  return restored.supersededBy ? store.edit(restored.name, { supersededBy: null }) : restored;
}

/** The user's own edit of a memory's summary and text in Settings. */
export async function editMemoryByUser(
  store: FileMemoryStore,
  name: string,
  input: { description?: string; body?: string },
): Promise<MemoryRecord> {
  if (input.description === undefined && input.body === undefined) {
    throw new MemoryStoreError("Change the summary or the text of the memory.");
  }
  const record = await store.edit(name, {
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.body !== undefined ? { body: input.body } : {}),
    userEdit: { at: new Date(store.now()).toISOString() },
  });
  await store.appendLog({ at: store.now(), action: "edit", names: [name] });
  return record;
}

export async function addMemoryExclusion(store: FileMemoryStore, input: MemoryExclusionInput): Promise<MemoryExclusion> {
  const exclusion: MemoryExclusion =
    input.kind === "phrase"
      ? { id: newExclusionId(), kind: "phrase", phrase: normalizeExclusionPhrase(input.phrase), createdAt: store.now() }
      : { id: newExclusionId(), kind: input.kind, taskId: normalizeExclusionTaskId(input.taskId), createdAt: store.now() };
  let result: MemoryExclusion = exclusion;
  await store.updateState((state) => {
    const existing = state.exclusions.find((candidate) =>
      candidate.kind === "phrase" && exclusion.kind === "phrase"
        ? candidate.phrase.toLowerCase() === exclusion.phrase.toLowerCase()
        : candidate.kind === exclusion.kind && "taskId" in candidate && "taskId" in exclusion && candidate.taskId === exclusion.taskId,
    );
    if (existing) {
      result = existing;
      return;
    }
    if (state.exclusions.length >= MEMORY_EXCLUSION_LIMIT) {
      throw new MemoryExclusionError(`A project keeps at most ${MEMORY_EXCLUSION_LIMIT} exclusions; remove one first.`);
    }
    state.exclusions.push(exclusion);
    state.revision += 1;
    state.consolidationLog.push({ at: store.now(), action: "exclude", names: [] });
  });
  return result;
}

export async function removeMemoryExclusion(store: FileMemoryStore, exclusionId: string): Promise<MemoryExclusion> {
  let removed: MemoryExclusion | undefined;
  await store.updateState((state) => {
    const index = state.exclusions.findIndex((candidate) => candidate.id === exclusionId);
    if (index < 0) return;
    removed = state.exclusions.splice(index, 1)[0];
    state.revision += 1;
    state.consolidationLog.push({ at: store.now(), action: "include", names: [] });
  });
  if (!removed) throw new MemoryStoreError("That exclusion no longer exists.");
  return removed;
}

export interface DeleteMemoriesResult {
  deleted: string[];
  missing: string[];
  /** Memories whose merged sections from a deleted memory were removed. */
  strippedFrom: string[];
  journalsRemoved: number;
  vectorsRemoved: number;
}

const FRONTMATTER_NAME = /^---\n[\s\S]*?^name:\s*["']?([A-Za-z0-9_-]+)["']?\s*$[\s\S]*?^---$/mu;

async function archivedCopies(store: FileMemoryStore, name: string): Promise<string[]> {
  const copies: string[] = [];
  for (const record of await store.list({ archived: true })) {
    if (record.name === name) {
      copies.push(record.name);
      continue;
    }
    if (!new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}-\\d+$`, "u").test(record.name)) continue;
    const loaded = await store.readOptional(store.pathFor(record.name, { archived: true }));
    if (loaded && FRONTMATTER_NAME.exec(loaded.content.replace(/\r\n/gu, "\n"))?.[1] === name) copies.push(record.name);
  }
  return copies;
}

/** Removes merged sections and traces of deleted memories from one file (shown or archived). */
async function stripDeletedSources(store: FileMemoryStore, record: MemoryRecord, archived: boolean, deleted: ReadonlySet<string>): Promise<boolean> {
  const mentions =
    mergedSectionNames(record.body).some((name) => deleted.has(name)) || record.mergedFrom.some((trace) => deleted.has(trace.name));
  if (!mentions) return false;
  const path = store.pathFor(record.name, { archived });
  const loaded = await store.readOptional(path);
  if (!loaded) return false;
  const current = parseMemoryFile(record.name, loaded.content, 0);
  const body = stripMergedSections(current.body, (name) => deleted.has(name));
  const mergedFrom = current.mergedFrom.filter((trace) => !deleted.has(trace.name));
  const content = updateMemoryFileContent(loaded.content, {
    name: record.name,
    patch: {
      ...(body !== current.body ? { body: body || "(The merged text came only from deleted memories.)" } : {}),
      ...(mergedFrom.length !== current.mergedFrom.length ? { mergedFrom } : {}),
    },
  });
  if (content === loaded.content) return false;
  await store.write(path, content, loaded);
  return true;
}

/**
 * Deletes memories permanently and every copy derived from them (specs/memory-review-corrections.md,
 * "Permanent deletion with propagation"). Not undoable; a `deleted` exclusion is written first so a
 * partial deletion is already hidden, and every step can run again.
 */
export async function deleteMemories(store: FileMemoryStore, input: readonly string[]): Promise<DeleteMemoriesResult> {
  const names = [...new Set(input.map((name) => name.trim()))];
  if (names.length === 0 || names.length > MEMORY_DELETE_LIMIT) {
    throw new MemoryStoreError(`Delete between 1 and ${MEMORY_DELETE_LIMIT} memories at a time.`);
  }
  for (const name of names) store.pathFor(name);
  const found: Array<{ name: string; record: MemoryRecord; copies: string[] }> = [];
  const missing: string[] = [];
  for (const name of names) {
    const current = await store.get(name);
    const copies = await archivedCopies(store, name);
    const source = current ?? (copies[0] ? await store.get(copies[0], { archived: true }) : undefined);
    if (!source) missing.push(name);
    else found.push({ name, record: { ...source, name }, copies });
  }
  const deleted = new Set(found.map((entry) => entry.name));
  await store.updateState((state) => {
    const salt = state.exclusions.find((exclusion) => exclusion.kind === "deleted")?.salt ?? newFingerprintSalt();
    for (const entry of found) {
      state.exclusions = state.exclusions.filter((exclusion) => !(exclusion.kind === "deleted" && exclusion.name === entry.name));
      state.exclusions.push(deletedExclusionFor(entry.record, store.now(), salt));
      delete state.usage[entry.name];
    }
    if (state.exclusions.length > MEMORY_EXCLUSION_LIMIT) state.exclusions.splice(0, state.exclusions.length - MEMORY_EXCLUSION_LIMIT);
    state.consolidationLog = state.consolidationLog
      .map((logged) => ({ ...logged, names: logged.names.filter((name) => !deleted.has(name)) }))
      .filter((logged) => logged.names.length > 0 || logged.action !== "merge");
    state.consolidationLog.push({ at: store.now(), action: "delete", names: [] });
    state.revision += 1;
  });
  for (const entry of found) {
    await store.remove(store.pathFor(entry.name));
    for (const copy of entry.copies) await store.remove(store.pathFor(copy, { archived: true }));
    await store.removeIndexLine(entry.name);
  }
  const strippedFrom: string[] = [];
  if (deleted.size > 0) {
    for (const record of await store.list()) {
      if (await stripDeletedSources(store, record, false, deleted)) strippedFrom.push(record.name);
    }
    for (const record of await store.list({ archived: true })) {
      if (await stripDeletedSources(store, record, true, deleted)) strippedFrom.push(`${MEMORY_ARCHIVE_DIRECTORY}/${record.name}`);
    }
  }
  const vectorsRemoved = await dropMemoryVectors(store.fileSystemPort, store.rootDir, [...deleted]).catch(() => 0);
  const journalsRemoved = await purgeUndoJournals(store.fileSystemPort, store.rootDir, [...deleted]);
  await store.bumpRevision();
  return { deleted: [...deleted], missing, strippedFrom, journalsRemoved, vectorsRemoved };
}

/** Turns "Include sensitive topics" on. Turning it off removes the entries (below). */
export async function enableSensitiveTopics(store: FileMemoryStore): Promise<void> {
  await store.updateState((state) => {
    if (state.includeSensitive) return;
    state.includeSensitive = true;
    state.revision += 1;
  });
}

export interface DisableSensitiveResult {
  removed: string[];
  alreadyOff: boolean;
}

/**
 * Turns "Include sensitive topics" off and removes every sensitive memory (flagged when saved, or
 * found sensitive by the rules now), with the notices (row 1765, specs/memory-sensitive-topics.md).
 * Deleted like a user deletion, so no derived copy stays; the `deleted` fingerprints are dropped
 * again so the topic can be saved later if the user turns the setting back on.
 */
export async function disableSensitiveTopics(store: FileMemoryStore): Promise<DisableSensitiveResult> {
  const before = await store.readState();
  const names = new Set<string>();
  for (const record of [...(await store.list()), ...(await store.list({ archived: true }))]) {
    if (record.sensitive.length > 0 || classifySensitive(`${record.description}\n${record.body}`).length > 0) names.add(record.name);
  }
  const toDelete = [...names];
  const removed: string[] = [];
  for (let index = 0; index < toDelete.length; index += MEMORY_DELETE_LIMIT) {
    const result = await deleteMemories(store, toDelete.slice(index, index + MEMORY_DELETE_LIMIT));
    removed.push(...result.deleted);
  }
  await store.updateState((state) => {
    state.includeSensitive = false;
    state.sensitiveNotices = [];
    state.exclusions = state.exclusions.filter((exclusion) => !(exclusion.kind === "deleted" && toDelete.includes(exclusion.name)));
    state.revision += 1;
  });
  return { removed, alreadyOff: !before.includeSensitive && removed.length === 0 };
}

/** Marks notices reviewed (the user kept those memories). `"all"` marks every notice. */
export async function reviewSensitiveNotices(store: FileMemoryStore, ids: readonly string[] | "all"): Promise<number> {
  let marked = 0;
  await store.updateState((state) => {
    for (const notice of state.sensitiveNotices) {
      if (!notice.reviewed && (ids === "all" || ids.includes(notice.id))) {
        notice.reviewed = true;
        marked += 1;
      }
    }
    if (marked > 0) state.revision += 1;
  });
  return marked;
}

export interface MemoryImportEntryInput {
  description: string;
  content: string;
  type?: "user" | "feedback" | "project" | "reference";
}

export interface MemoryImportOutcome {
  saved: string[];
  skipped: Array<{ description: string; reason: string }>;
}

export const MEMORY_IMPORT_ENTRY_LIMIT = 100;

/**
 * Saves the entries the user accepted from an imported memory export (row 1878,
 * specs/memory-import-export.md). Each goes through the same store rules as any memory: secrets,
 * government ID numbers and financial account numbers are never saved, and sensitive topics are
 * saved only while "Include sensitive topics" is on. A refused entry is reported, the rest are
 * saved. The entries are the user's own (author: user); a memory with the same text is not saved twice.
 */
export async function importMemoryEntries(store: FileMemoryStore, entries: readonly MemoryImportEntryInput[]): Promise<MemoryImportOutcome> {
  if (entries.length === 0 || entries.length > MEMORY_IMPORT_ENTRY_LIMIT) {
    throw new MemoryStoreError(`Import between 1 and ${MEMORY_IMPORT_ENTRY_LIMIT} memories at a time.`);
  }
  const outcome: MemoryImportOutcome = { saved: [], skipped: [] };
  const known = new Set((await store.list()).map((record) => record.body.trim().toLowerCase()));
  for (const entry of entries) {
    const content = entry.content.trim();
    if (known.has(content.toLowerCase())) {
      outcome.skipped.push({ description: entry.description, reason: "A memory with the same text already exists." });
      continue;
    }
    try {
      const base = toMemorySlug(entry.description) || "imported-memory";
      let name = base;
      for (let suffix = 2; await store.get(name); suffix += 1) name = `${base.slice(0, 60)}-${suffix}`;
      const { record } = await store.retain({
        name,
        description: entry.description,
        content,
        ...(entry.type ? { type: entry.type } : {}),
      });
      known.add(content.toLowerCase());
      outcome.saved.push(record.name);
    } catch (error) {
      if (!(error instanceof MemoryStoreError || error instanceof MemoryExclusionError)) throw error;
      outcome.skipped.push({ description: entry.description, reason: error.message });
    }
  }
  return outcome;
}
