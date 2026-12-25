// The file memory store (specs/agent-memory.md): the single owner of reads and writes the memory
// tools, the consolidation pass and Settings review make in a project's memory folder. Every path is
// derived from a validated name inside the folder; forget, merge, decay and corrections archive, and
// only a permanent deletion the user asked for removes files (store-revisions.ts,
// specs/memory-review-corrections.md).

import type { ReviewFeedbackBinding } from "@orvlet/shared/review-feedback-memory";
import { join } from "node:path";
import { isFileSystemPortError, type FileSystemLineEndings, type FileSystemPort, type FileSystemRevision } from "@orvlet/contracts";

import { planMemoryConsolidation, type MemoryConsolidationPlan } from "./consolidation.js";
import { valueIndexCandidates, type MemoryValueIndex } from "./value-index-port.js";
import { resolveSafeMemoryFilePath } from "./memory-file-path.js";
import type { MemoryValidationStatus } from "./workspace-probes.js";
import { MemoryStoreError, assertContainedPath, assertNoPersonalIdentifiers, assertNoSecrets, validMemoryBody, validMemoryDescription } from "./store-guards.js";
import { addSensitiveNotice, admitSensitiveMemory } from "./store-sensitive.js";
import type { SensitiveCategory } from "./sensitive.js";
import { removeMemoryIndexLine, upsertMemoryIndexLine } from "./store-index.js";
import { readMemoryState, updateMemoryState } from "./store-state.js";
import {
  MemoryChangeRecorder,
  applyUndoJournal,
  parseUndoJournal,
  pruneUndoJournals,
  undoJournalPath,
  type MemoryUndoJournal,
} from "./undo-journal.js";
import {
  CONSOLIDATION_LOG_LIMIT,
  type MemoryConsolidationLogEntry,
  type MemoryState,
} from "./state.js";
import { exclusionWriteRefusal, memoryHiddenBy } from "./exclusions.js";
import type { MemoryEvent } from "./temporal.js";
import {
  MEMORY_EXISTING_NAME_PATTERN,
  MEMORY_INDEX_FILE_NAME,
  MEMORY_NEW_NAME_PATTERN,
  createMemoryFileContent,
  parseMemoryFile,
  toMemorySlug,
  updateMemoryFileContent,
  type MemoryLayer,
  type MemoryRecord,
  type MemoryRecordPatch,
} from "./record.js";
import type { MemoryRecallType } from "./recall/types.js";

export const MEMORY_ARCHIVE_DIRECTORY = "archive";
const UNDO_JOURNAL_LIMIT = 50;

export { MemoryStoreError, assertNoSecrets } from "./store-guards.js";

export { MEMORY_STATE_FILE_NAME, type MemoryConsolidationLogEntry, type MemoryState } from "./state.js";


export interface LoadedFile {
  content: string;
  lineEndings?: FileSystemLineEndings;
  revision?: FileSystemRevision;
}

export class FileMemoryStore {
  private readonly fileSystem: FileSystemPort;
  readonly rootDir: string;
  readonly now: () => number;
  private readonly signal?: AbortSignal;
  private recorder?: MemoryChangeRecorder;

  constructor(options: { fileSystem: FileSystemPort; rootDir: string; now?: () => number; signal?: AbortSignal }) {
    this.fileSystem = options.fileSystem;
    this.rootDir = options.rootDir;
    this.now = options.now ?? Date.now;
    this.signal = options.signal;
  }

  /** The folder's file system port (store-revisions.ts and the vector cache use the same one). */
  get fileSystemPort(): FileSystemPort {
    return this.fileSystem;
  }

  /** Absolute path of `<name>.md` (or its archived copy); refuses anything that is not a plain name inside the folder. */
  pathFor(name: string, options: { archived?: boolean; forNewFile?: boolean } = {}): string {
    const pattern = options.forNewFile ? MEMORY_NEW_NAME_PATTERN : MEMORY_EXISTING_NAME_PATTERN;
    if (!pattern.test(name) || name.toUpperCase() === "MEMORY") {
      throw new MemoryStoreError(
        options.forNewFile
          ? `"${name}" is not a valid memory name. Use lowercase letters, digits and dashes (at most 64 characters).`
          : `"${name}" is not a memory name. Pass the name without ".md" and without folders.`,
      );
    }
    const relative = options.archived ? join(MEMORY_ARCHIVE_DIRECTORY, `${name}.md`) : `${name}.md`;
    const candidate = join(this.rootDir, relative);
    const safe = resolveSafeMemoryFilePath({
      filePath: candidate,
      rootDir: this.rootDir,
      workingDirectory: this.rootDir,
      workspaceRoot: this.rootDir,
    });
    if (safe !== candidate) throw new MemoryStoreError(`"${name}" would be outside the memory folder.`);
    return candidate;
  }

  async list(options: { archived?: boolean } = {}): Promise<MemoryRecord[]> {
    const directory = options.archived ? join(this.rootDir, MEMORY_ARCHIVE_DIRECTORY) : this.rootDir;
    let entries;
    try {
      entries = (await this.fileSystem.listDirectory({ path: directory }, { signal: this.signal })).entries;
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    const names = entries
      .filter((entry) => entry.kind === "file" && entry.name.endsWith(".md") && entry.name !== MEMORY_INDEX_FILE_NAME)
      .map((entry) => entry.name.slice(0, -3))
      .filter((name) => MEMORY_EXISTING_NAME_PATTERN.test(name) && name.toUpperCase() !== "MEMORY");
    const records = await Promise.all(
      names.map((name) => this.get(name, { archived: options.archived }).catch(() => undefined)),
    );
    return records.filter((record): record is MemoryRecord => record !== undefined);
  }

  async get(name: string, options: { archived?: boolean } = {}): Promise<MemoryRecord | undefined> {
    const path = this.pathFor(name, { archived: options.archived });
    const loaded = await this.readOptional(path);
    if (!loaded) return undefined;
    const mtimeMs = loaded.revision?.mtimeMs ?? (await this.fileSystem.stat({ path }, { signal: this.signal })).mtimeMs ?? 0;
    return parseMemoryFile(name, loaded.content, mtimeMs);
  }

  /** Creates or updates one memory and its index line. */
  async retain(input: {
    name?: string;
    description: string;
    content: string;
    type?: MemoryRecallType;
    layer?: MemoryLayer;
    salience?: number;
    /** The model made this change (specs/agent-memory.md, "Provenance"). */
    modelWrite?: { sessionId?: string };
    /** The user approved pinning it (only meaningful with `layer: pinned`). */
    pinApprovedByUser?: boolean;
    /** A dated memory (specs/memory-review-corrections.md, "Time awareness"). */
    event?: MemoryEvent;
    /** Memories this one corrects; written as `metadata.supersedes` (store-revisions.ts archives them). */
    supersedes?: string[];
    /** A resolved review comment bound to its commit and symbol (row 1714). */
    reviewFeedback?: ReviewFeedbackBinding;
    /** Sensitive categories the writer declares for this memory (row 1765); the text is checked too. */
    sensitive?: readonly string[];
    /** Workspace probe result to record (row 1993). */
    validation?: MemoryValidationStatus;
  }): Promise<{ record: MemoryRecord; created: boolean }> {
    const description = validMemoryDescription(input.description);
    const content = validMemoryBody(input.content, { required: true });
    assertNoSecrets([description, content]);
    assertNoPersonalIdentifiers([description, content]);
    const name = input.name?.trim() || toMemorySlug(description);
    if (!name) throw new MemoryStoreError("Give the memory a name of lowercase letters, digits and dashes.");
    const existingPath = this.pathFor(name);
    await this.assertAllowedByExclusions({
      name,
      description,
      body: content,
      ...(input.modelWrite?.sessionId ? { originSessionId: input.modelWrite.sessionId } : {}),
    });
    const sensitive = await this.admitSensitive(name, `${description}\n${content}`, input.sensitive);
    const existing = await this.readOptional(existingPath);
    const approvedPin = input.pinApprovedByUser === true && input.layer === "pinned";
    if (existing) {
      const previous = parseMemoryFile(name, existing.content, 0);
      const updated = updateMemoryFileContent(existing.content, {
        name,
        patch: {
          description,
          body: content,
          ...(input.type ? { type: input.type } : {}),
          ...(input.layer ? { layer: input.layer } : {}),
          ...(input.salience !== undefined ? { salience: input.salience } : {}),
          ...(input.modelWrite ? { modelWrite: input.modelWrite } : {}),
          ...(input.event ? { event: input.event } : {}),
          ...(input.supersedes?.length ? { supersedes: [...new Set([...previous.supersedes, ...input.supersedes])] } : {}),
          ...(input.reviewFeedback ? { reviewFeedback: input.reviewFeedback } : {}),
          sensitive,
          ...(input.validation ? { validation: input.validation } : {}),
          // New content needs a new approval before it is loaded as pinned.
          ...(approvedPin ? { pinApprovedByUser: true } : previous.pinApprovedByUser ? { pinApprovedByUser: false } : {}),
        },
      });
      await this.write(existingPath, updated, existing);
      await this.bumpRevision();
    } else {
      const path = this.pathFor(name, { forNewFile: true });
      await this.write(
        path,
        createMemoryFileContent({
          name,
          description,
          ...(input.type ? { type: input.type } : {}),
          ...(input.layer ? { layer: input.layer } : {}),
          ...(input.salience !== undefined ? { salience: input.salience } : {}),
          ...(input.modelWrite ? { modelWrite: input.modelWrite } : {}),
          ...(approvedPin ? { pinApprovedByUser: true } : {}),
          ...(input.event ? { event: input.event } : {}),
          ...(input.supersedes?.length ? { supersedes: input.supersedes } : {}),
          ...(input.reviewFeedback ? { reviewFeedback: input.reviewFeedback } : {}),
          ...(sensitive.length ? { sensitive } : {}),
          ...(input.validation ? { validation: input.validation } : {}),
          body: content,
        }),
      );
    }
    if (sensitive.length) await this.recordSensitiveSave(name, sensitive);
    await this.upsertIndexLine(name, description);
    const record = await this.get(name);
    if (!record) throw new MemoryStoreError(`${name}.md could not be read back after writing it.`);
    return { record, created: !existing };
  }

  /** Applies a patch to an existing memory. */
  async edit(name: string, patch: MemoryRecordPatch): Promise<MemoryRecord> {
    const path = this.pathFor(name);
    const existing = await this.readOptional(path);
    if (!existing) throw new MemoryStoreError(`There is no memory named "${name}".`);
    if (patch.description !== undefined) patch = { ...patch, description: validMemoryDescription(patch.description) };
    if (patch.body !== undefined) validMemoryBody(patch.body);
    assertNoSecrets([patch.description ?? "", patch.body ?? ""]);
    assertNoPersonalIdentifiers([patch.description ?? "", patch.body ?? ""]);
    const previous = parseMemoryFile(name, existing.content, 0);
    let editedSensitive: SensitiveCategory[] | undefined;
    if (patch.body !== undefined || patch.description !== undefined) {
      editedSensitive = await this.admitSensitive(
        name,
        `${patch.description ?? previous.description}\n${patch.body ?? previous.body}`,
        [...previous.sensitive, ...(patch.sensitive ?? [])],
      );
      patch = { ...patch, sensitive: editedSensitive };
    }
    if (patch.body !== undefined || patch.description !== undefined) {
      await this.assertAllowedByExclusions({
        name,
        description: patch.description ?? previous.description,
        body: patch.body ?? previous.body,
        ...(patch.modelWrite?.sessionId ? { originSessionId: patch.modelWrite.sessionId } : {}),
      });
    }
    const contentChange = patch.body !== undefined || patch.description !== undefined || patch.type !== undefined;
    const leavesPinned = patch.layer !== undefined && patch.layer !== "pinned";
    // A user edit keeps the user's own pin approval: the user is the approver.
    if (patch.pinApprovedByUser !== true && previous.pinApprovedByUser && !patch.userEdit && (contentChange || leavesPinned)) {
      patch = { ...patch, pinApprovedByUser: false };
    }
    await this.write(path, updateMemoryFileContent(existing.content, { name, patch }), existing);
    await this.bumpRevision();
    const record = await this.get(name);
    if (!record) throw new MemoryStoreError(`${name}.md could not be read back after writing it.`);
    if (patch.description !== undefined) await this.upsertIndexLine(name, record.description);
    if (editedSensitive?.length && !previous.sensitive.length) await this.recordSensitiveSave(name, editedSensitive);
    return record;
  }

  /** Refuses a sensitive memory unless the user turned the setting on (store-sensitive.ts). */
  async admitSensitive(name: string, text: string, declared: readonly string[] = []): Promise<SensitiveCategory[]> {
    return admitSensitiveMemory(await this.readState(), name, text, declared);
  }

  /** Leaves the reviewable notice of a sensitive save (store-sensitive.ts). */
  async recordSensitiveSave(name: string, categories: readonly SensitiveCategory[]): Promise<void> {
    await this.updateState((state) => addSensitiveNotice(state, name, categories, this.now()));
  }

  /**
   * Refuses a write that a phrase, task or deleted-memory exclusion forbids
   * (specs/memory-review-corrections.md, "Explicit exclusions").
   */
  async assertAllowedByExclusions(record: { name: string; description: string; body: string; originSessionId?: string }): Promise<void> {
    const { exclusions } = await this.readState();
    const refusal = exclusionWriteRefusal(record, exclusions);
    if (refusal) throw new MemoryStoreError(refusal);
  }

  /** Running tasks reload their memory context when this counter changes. */
  async bumpRevision(): Promise<void> {
    await this.updateState((state) => {
      state.revision += 1;
    });
  }

  /** Moves a memory to `archive/` (copy first, then remove) and drops its index line. */
  async archive(name: string, action: MemoryConsolidationLogEntry["action"] = "forget"): Promise<string> {
    const path = this.pathFor(name);
    const existing = await this.readOptional(path);
    if (!existing) throw new MemoryStoreError(`There is no memory named "${name}".`);
    const archivedName = await this.freeArchiveName(name);
    const archivedPath = this.pathFor(archivedName, { archived: true });
    await this.write(archivedPath, existing.content, undefined, existing.lineEndings);
    await this.remove(path);
    await this.removeIndexLine(name);
    if (action === "forget") await this.appendLog({ at: this.now(), action, names: [name] });
    await this.bumpRevision();
    return archivedName;
  }

  /** Moves an archived memory back and restores its index line. */
  async restore(name: string): Promise<MemoryRecord> {
    const archivedPath = this.pathFor(name, { archived: true });
    const archived = await this.readOptional(archivedPath);
    if (!archived) throw new MemoryStoreError(`There is no archived memory named "${name}".`);
    const targetName = (await this.readOptional(this.pathFor(name))) ? `${name}-restored` : name;
    const targetPath = this.pathFor(targetName);
    if (await this.readOptional(targetPath)) {
      throw new MemoryStoreError(`Both ${name}.md and ${targetName}.md exist; rename one first.`);
    }
    await this.write(targetPath, archived.content, undefined, archived.lineEndings);
    await this.remove(archivedPath);
    const record = await this.get(targetName);
    if (!record) throw new MemoryStoreError(`${targetName}.md could not be read back.`);
    await this.upsertIndexLine(targetName, record.description);
    await this.appendLog({ at: this.now(), action: "restore", names: [targetName] });
    await this.bumpRevision();
    return record;
  }

  /** Runs one change and returns its undo journal (the files it changed, before and after). */
  async recordChange<T>(changeId: string, names: (result: T) => readonly string[], run: () => Promise<T>): Promise<{ result: T; journal: MemoryUndoJournal }> {
    const recorder = new MemoryChangeRecorder(async (path) => (await this.readOptional(path))?.content);
    this.recorder = recorder;
    try {
      const result = await run();
      return { result, journal: await recorder.finish(this.rootDir, changeId, names(result), this.now()) };
    } finally {
      this.recorder = undefined;
    }
  }

  async saveUndoJournal(journal: MemoryUndoJournal): Promise<void> {
    const path = undoJournalPath(this.rootDir, journal.changeId);
    await assertContainedPath(this.fileSystem, this.rootDir, path, this.signal);
    await this.fileSystem.writeTextFile(
      { path, content: `${JSON.stringify(journal)}\n`, createParents: true, atomic: true },
      { signal: this.signal },
    );
    await pruneUndoJournals(this.fileSystem, this.rootDir, UNDO_JOURNAL_LIMIT, this.signal);
  }

  /** Restores the files a change touched; refuses when any changed since. Returns the journal. */
  async undoChange(changeId: string): Promise<MemoryUndoJournal> {
    const path = undoJournalPath(this.rootDir, changeId);
    const loaded = await this.readOptional(path);
    if (!loaded) throw new MemoryStoreError("This memory change was already undone or its undo record is gone.");
    const journal = parseUndoJournal(loaded.content);
    await applyUndoJournal({
      fileSystem: this.fileSystem,
      rootDir: this.rootDir,
      journal,
      read: async (file) => (await this.readOptional(file))?.content,
      ...(this.signal ? { signal: this.signal } : {}),
    });
    await this.fileSystem.removeFile({ path, missingOk: true }, { signal: this.signal });
    await this.bumpRevision();
    return journal;
  }

  /** The state file; one that exists but cannot be read throws (fail closed, state.ts). */
  async readState(): Promise<MemoryState> {
    return readMemoryState(this);
  }


  async recordRecall(names: readonly string[]): Promise<void> {
    if (names.length === 0) return;
    await this.updateState((state) => {
      const at = this.now();
      for (const name of names) {
        const previous = state.usage[name];
        state.usage[name] = { recallCount: (previous?.recallCount ?? 0) + 1, lastRecalledAt: at };
      }
    });
  }

  /** The consolidation plan over the memories no exclusion hides (hidden ones are never merged). */
  async plan(options: { valueIndex?: MemoryValueIndex } = {}): Promise<{ records: MemoryRecord[]; state: MemoryState; plan: MemoryConsolidationPlan }> {
    const [all, state] = await Promise.all([this.list(), this.readState()]);
    const records = all.filter((record) => !memoryHiddenBy(record, state.exclusions));
    // Rebuilt from the same Markdown rows each pass, so deleting the cache changes no decision.
    const expiryCandidates = options.valueIndex ? valueIndexCandidates(records, state.usage, this.now(), options.valueIndex) : undefined;
    return { records, state, plan: planMemoryConsolidation({ records, usage: state.usage, nowMs: this.now(), ...(expiryCandidates ? { expiryCandidates } : {}) }) };
  }

  private async freeArchiveName(name: string): Promise<string> {
    if (!(await this.readOptional(this.pathFor(name, { archived: true })))) return name;
    for (let suffix = 2; suffix < 1000; suffix += 1) {
      const candidate = `${name}-${suffix}`;
      if (!MEMORY_EXISTING_NAME_PATTERN.test(candidate)) break;
      if (!(await this.readOptional(this.pathFor(candidate, { archived: true })))) return candidate;
    }
    throw new MemoryStoreError(`The archive already holds too many copies of ${name}.md.`);
  }

  async appendLog(entry: MemoryConsolidationLogEntry): Promise<void> {
    await this.updateState((state) => {
      state.consolidationLog.push(entry);
      if (state.consolidationLog.length > CONSOLIDATION_LOG_LIMIT) {
        state.consolidationLog.splice(0, state.consolidationLog.length - CONSOLIDATION_LOG_LIMIT);
      }
    });
  }

  /**
   * Read-modify-write of the state with its revision; serialized per folder in this process
   * (store-state.ts), so no exclusion or revision step is lost.
   */
  async updateState(mutate: (state: MemoryState) => void): Promise<void> {
    await updateMemoryState(this, mutate, this.signal);
  }

  /** Memory module only (store-revisions.ts). */
  async upsertIndexLine(name: string, description: string): Promise<void> {
    await upsertMemoryIndexLine(this, name, description);
  }

  /** Memory module only (store-revisions.ts). */
  async removeIndexLine(name: string): Promise<void> {
    await removeMemoryIndexLine(this, name);
  }

  /** Memory module only (store-revisions.ts). */
  async remove(path: string): Promise<void> {
    await assertContainedPath(this.fileSystem, this.rootDir, path, this.signal);
    await this.recorder?.remember(path);
    await this.fileSystem.removeFile({ path, missingOk: true }, { signal: this.signal });
  }

  /** Memory module only (store-revisions.ts). */
  async write(path: string, content: string, previous?: LoadedFile, lineEndings?: FileSystemLineEndings): Promise<void> {
    await assertContainedPath(this.fileSystem, this.rootDir, path, this.signal);
    await this.recorder?.remember(path);
    await this.fileSystem.writeTextFile(
      {
        path,
        content,
        ...((previous?.lineEndings ?? lineEndings) ? { lineEndings: previous?.lineEndings ?? lineEndings } : {}),
        ...(previous?.revision ? { expectedRevision: previous.revision } : {}),
        createParents: true,
        atomic: true,
      },
      { signal: this.signal },
    );
  }

  /** Memory module only (store-revisions.ts). */
  async readOptional(path: string): Promise<LoadedFile | undefined> {
    await assertContainedPath(this.fileSystem, this.rootDir, path, this.signal);
    try {
      const read = await this.fileSystem.readTextFile({ path }, { signal: this.signal });
      return {
        content: read.content,
        ...(read.lineEndings ? { lineEndings: read.lineEndings } : {}),
        ...(read.revision ? { revision: read.revision } : {}),
      };
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }
}

export { memoryTitle } from "./store-index.js";

function isNotFound(error: unknown): boolean {
  if (isFileSystemPortError(error)) return error.code === "not_found";
  const code = (error as { code?: unknown } | undefined)?.code;
  return code === "not_found" || code === "ENOENT";
}
