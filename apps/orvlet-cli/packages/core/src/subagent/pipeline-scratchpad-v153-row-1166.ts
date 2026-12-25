import { randomUUID } from "node:crypto";
import { parsePipelineScratchpadCheckpoint, validatePipelineScratchpadBoundary, type PipelineScratchpadCheckpoint } from "./pipeline-scratchpad-checkpoint.js";

import type { SessionEntryInfo, SessionId, SessionStorePort } from "@orvlet/contracts";
import { findSecretSpans } from "@orvlet/shared/privacy-filter";

export const PIPELINE_SCRATCHPAD_ENTRY_TYPE = "runtime/pipeline_scratchpad";
export const PIPELINE_SCRATCHPAD_MAX_ENTRIES = 64;
export const PIPELINE_SCRATCHPAD_MAX_VALUE_BYTES = 8 * 1024;

export interface PipelineScratchpadValue {
  key: string;
  value: string;
  writer: string;
  updatedAt: number;
}

export interface PipelineScratchpadSnapshot {
  ownerSessionId: string;
  snapshotId?: string;
  revision: number;
  recordedAt: number;
  entries: Record<string, PipelineScratchpadValue>;
}

export interface PipelineScratchpadBoundary {
  /** The timestamp of the conversation boundary. Use -Infinity for the initial empty state. */
  time: number;
}

export interface PreparedScratchpadTransition {
  prior?: PipelineScratchpadCheckpoint;
  target?: PipelineScratchpadCheckpoint;
  entry?: SessionEntryInfo;
  expectedEntries: SessionEntryInfo[];
  assertCurrent: () => void;
}
export interface PreparedScratchpadFork {
  expectedEntries: SessionEntryInfo[];
  entries: SessionEntryInfo[];
  references: Map<string, PipelineScratchpadCheckpoint>;
  assertCurrent: () => void;
}
export const scratchpadCheckpointKey = (checkpoint: PipelineScratchpadCheckpoint): string => JSON.stringify(checkpoint);

export interface PipelineScratchpadStore {
  withCheckpointTransition<T>(checkpoint: unknown, operation: (prepared: PreparedScratchpadTransition) => Promise<T>): Promise<T>;
  withForkCheckpoints<T>(childSessionId: SessionId, checkpoints: readonly PipelineScratchpadCheckpoint[], operation: (prepared: PreparedScratchpadFork) => Promise<T>): Promise<T>;
  withAbortSignal(abortSignal?: AbortSignal): PipelineScratchpadStore;
  read(key?: string): Promise<PipelineScratchpadValue | undefined>;
  list(): Promise<PipelineScratchpadValue[]>;
  write(input: { key: string; value: string; writer: string }): Promise<PipelineScratchpadValue>;
  delete(key: string): Promise<boolean>;
  snapshotAt(boundary: PipelineScratchpadBoundary): Promise<PipelineScratchpadSnapshot>;
  restoreAt(boundary: PipelineScratchpadBoundary): Promise<SessionEntryInfo>;
  checkpointAt(boundary: PipelineScratchpadBoundary): Promise<PipelineScratchpadCheckpoint>;
  restoreCheckpoint(checkpoint: unknown): Promise<SessionEntryInfo>;
  restoreSnapshot(snapshot: PipelineScratchpadSnapshot): Promise<SessionEntryInfo>;
  forkEntry(input: {
    childSessionId: SessionId;
    boundary: PipelineScratchpadBoundary;
  }): Promise<SessionEntryInfo | undefined>;
}

interface PersistedSnapshot extends PipelineScratchpadSnapshot {
  version: 1;
  parentSnapshotId?: string;
}

const writeQueues = new Map<SessionId, Promise<void>>();

function serializeByRoot<T>(rootSessionId: SessionId, operation: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(rootSessionId) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  const settled = current.then(
    () => undefined,
    () => undefined,
  );
  writeQueues.set(rootSessionId, settled);
  void settled.then(() => {
    if (writeQueues.get(rootSessionId) === settled) writeQueues.delete(rootSessionId);
  });
  return current;
}

export function isPipelineScratchpadKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u.test(value);
}

function isValueRecord(value: unknown, key: string): value is PipelineScratchpadValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Partial<PipelineScratchpadValue>;
  return (
    record.key === key &&
    typeof record.value === "string" &&
    Buffer.byteLength(record.value, "utf8") <= PIPELINE_SCRATCHPAD_MAX_VALUE_BYTES &&
    isValidWriter(record.writer) &&
    typeof record.updatedAt === "number" &&
    Number.isSafeInteger(record.updatedAt) && record.updatedAt >= 0 &&
    findSecretSpans(record.value).length === 0
  );
}

function isValidWriter(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 120 &&
    !/\p{Cc}/u.test(value)
  );
}

function parseSnapshot(entry: SessionEntryInfo, ownerSessionId: SessionId): PersistedSnapshot {
  const value = entry.data as Partial<PersistedSnapshot> | null;
  if (
    entry.type !== PIPELINE_SCRATCHPAD_ENTRY_TYPE ||
    entry.sessionID !== ownerSessionId ||
    !value ||
    typeof value !== "object" ||
    value.version !== 1 ||
    typeof value.snapshotId !== "string" ||
    value.snapshotId.length === 0 ||
    value.snapshotId.length > 200 ||
    /\p{Cc}/u.test(value.snapshotId) ||
    entry.id !== `pipeline-scratchpad:${value.snapshotId}` ||
    (value.ownerSessionId !== undefined && value.ownerSessionId !== String(ownerSessionId)) ||
    typeof value.revision !== "number" ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0 ||
    typeof value.recordedAt !== "number" ||
    !Number.isSafeInteger(value.recordedAt) ||
    value.recordedAt < 0 ||
    entry.time.created !== value.recordedAt ||
    !value.entries ||
    typeof value.entries !== "object" ||
    Array.isArray(value.entries)
  ) {
    throw new Error("The pipeline scratchpad contains an invalid saved snapshot.");
  }
  const entries = value.entries as Record<string, unknown>;
  const keys = Object.keys(entries);
  if (keys.length > PIPELINE_SCRATCHPAD_MAX_ENTRIES) {
    throw new Error("The pipeline scratchpad snapshot exceeds its entry limit.");
  }
  const normalized: Record<string, PipelineScratchpadValue> = {};
  for (const key of keys) {
    if (!isPipelineScratchpadKey(key) || !isValueRecord(entries[key], key)) {
      throw new Error("The pipeline scratchpad contains an invalid saved entry.");
    }
    normalized[key] = entries[key];
  }
  return {
    version: 1,
    ownerSessionId: String(ownerSessionId),
    snapshotId: value.snapshotId,
    revision: value.revision,
    recordedAt: value.recordedAt,
    entries: normalized,
    ...(typeof value.parentSnapshotId === "string" ? { parentSnapshotId: value.parentSnapshotId } : {}),
  };
}

function emptySnapshot(ownerSessionId: SessionId): PipelineScratchpadSnapshot {
  return { ownerSessionId: String(ownerSessionId), revision: 0, recordedAt: 0, entries: {} };
}

function snapshotOrder(left: SessionEntryInfo, right: SessionEntryInfo): number {
  const leftData = left.data as Partial<PersistedSnapshot>;
  const rightData = right.data as Partial<PersistedSnapshot>;
  return (
    left.time.created - right.time.created ||
    (leftData.revision ?? 0) - (rightData.revision ?? 0) ||
    left.id.localeCompare(right.id)
  );
}

export function createPipelineScratchpadStore(
  sessionStore: SessionStorePort | undefined,
  rootSessionId: SessionId,
  options: { now?: () => number; createId?: () => string; beforeOperation?: (write: boolean) => Promise<void>; assertCurrent?: (write: boolean) => void; abortSignal?: AbortSignal } = {},
): PipelineScratchpadStore | undefined {
  if (!sessionStore?.sessionEntries || !sessionStore.saveSessionEntry) return undefined;
  const now = options.now ?? Date.now;
  const createId = options.createId ?? randomUUID;
  parsePipelineScratchpadCheckpoint({ version: 1, ownerSessionId: String(rootSessionId), snapshotId: null, revision: 0 }, String(rootSessionId));
  const assertActive = (write = false): void => {
    if (options.abortSignal?.aborted) throw new Error("The scratchpad operation was cancelled.");
    options.assertCurrent?.(write);
  };
  const run = <T>(operation: () => Promise<T>, write = false): Promise<T> => serializeByRoot(rootSessionId, async () => {
    assertActive(write);
    await options.beforeOperation?.(write);
    assertActive(write);
    return operation();
  });

  const readRawSnapshots = async (): Promise<Array<{ entry: SessionEntryInfo; snapshot: PersistedSnapshot }>> => {
    const persisted = await sessionStore.sessionEntries!({
      sessionID: rootSessionId,
      type: PIPELINE_SCRATCHPAD_ENTRY_TYPE,
    });
    assertActive();
    return persisted
      .map((entry) => ({ entry, snapshot: parseSnapshot(entry, rootSessionId) }));
  };

  const readSnapshots = async () => (await readRawSnapshots()).sort((left, right) => snapshotOrder(left.entry, right.entry));

  const currentSnapshot = async (): Promise<PersistedSnapshot | PipelineScratchpadSnapshot> => {
    const snapshots = await readSnapshots();
    return snapshots.at(-1)?.snapshot ?? emptySnapshot(rootSessionId);
  };

  const writeSnapshot = async (input: {
    entries: Record<string, PipelineScratchpadValue>;
    parentSnapshotId?: string;
    revision: number;
    recordedAt?: number;
  }): Promise<SessionEntryInfo> => {
    const previous = await currentSnapshot();
    const recordedAt = input.recordedAt ?? Math.max(now(), previous.recordedAt);
    const snapshot: PersistedSnapshot = {
      version: 1,
      ownerSessionId: String(rootSessionId),
      snapshotId: createId(),
      revision: input.revision,
      recordedAt,
      entries: input.entries,
      ...(input.parentSnapshotId ? { parentSnapshotId: input.parentSnapshotId } : {}),
    };
    const saved: SessionEntryInfo = {
      id: `pipeline-scratchpad:${snapshot.snapshotId}`,
      sessionID: rootSessionId,
      type: PIPELINE_SCRATCHPAD_ENTRY_TYPE,
      touchSession: false,
      time: { created: recordedAt, updated: recordedAt },
      data: snapshot,
    };
    parseSnapshot(saved, rootSessionId);
    assertActive(true);
    await sessionStore.saveSessionEntry!(saved);
    return saved;
  };

  const snapshotAtInternal = async (boundary: PipelineScratchpadBoundary): Promise<PipelineScratchpadSnapshot> => {
    validatePipelineScratchpadBoundary(boundary.time);
    if (boundary.time === Number.NEGATIVE_INFINITY) return emptySnapshot(rootSessionId);
    const snapshots = await readSnapshots();
    const selected = snapshots.filter(({ entry }) => entry.time.created <= boundary.time).at(-1)?.snapshot;
    return selected ?? emptySnapshot(rootSessionId);
  };

  const checkpointFor = (snapshot: PipelineScratchpadSnapshot): PipelineScratchpadCheckpoint => ({
    version: 1, ownerSessionId: String(rootSessionId), snapshotId: snapshot.snapshotId ?? null, revision: snapshot.revision,
  });
  const resolveCheckpoint = async (value: unknown): Promise<PipelineScratchpadSnapshot> => {
    const checkpoint = parsePipelineScratchpadCheckpoint(value, String(rootSessionId));
    if (checkpoint.snapshotId === null) return emptySnapshot(rootSessionId);
    const selected = (await readSnapshots()).find(({ snapshot }) => snapshot.snapshotId === checkpoint.snapshotId)?.snapshot;
    if (!selected || selected.revision !== checkpoint.revision) throw new Error("The scratchpad checkpoint is no longer available or its revision changed.");
    return selected;
  };
  const restoreSelected = async (selected: PipelineScratchpadSnapshot): Promise<SessionEntryInfo> => writeSnapshot({
    entries: selected.entries, ...(selected.snapshotId ? { parentSnapshotId: selected.snapshotId } : {}),
    revision: (await currentSnapshot()).revision + 1,
  });

  return {
    withCheckpointTransition: (checkpoint, operation) => run(async () => {
      const expected = await readRawSnapshots();
      const prior = [...expected].sort((left, right) => snapshotOrder(left.entry, right.entry)).at(-1)?.snapshot ?? emptySnapshot(rootSessionId);
      if (checkpoint === undefined) {
        if (expected.length > 0) throw new Error("The conversation has no exact scratchpad checkpoint; saved history cannot be guessed.");
        assertActive();
        return operation({expectedEntries: [], assertCurrent: () => assertActive()});
      }
      const selected = checkpoint === undefined ? emptySnapshot(rootSessionId) : await resolveCheckpoint(checkpoint);
      const recordedAt = Math.max(now(), prior.recordedAt);
      const snapshot: PersistedSnapshot = {
        version: 1, ownerSessionId: String(rootSessionId), snapshotId: createId(),
        revision: prior.revision + 1, recordedAt, entries: selected.entries,
        ...(selected.snapshotId ? { parentSnapshotId: selected.snapshotId } : {}),
      };
      const entry: SessionEntryInfo = {
        id: `pipeline-scratchpad:${snapshot.snapshotId}`, sessionID: rootSessionId,
        type: PIPELINE_SCRATCHPAD_ENTRY_TYPE, touchSession: false,
        time: { created: recordedAt, updated: recordedAt }, data: snapshot,
      };
      parseSnapshot(entry, rootSessionId);
      assertActive();
      return operation({ prior: checkpointFor(prior), target: checkpointFor(selected), entry,
        expectedEntries: expected.map(({ entry }) => entry), assertCurrent: () => assertActive() });
    }),
    withForkCheckpoints: (childSessionId, checkpoints, operation) => run(async () => {
      parsePipelineScratchpadCheckpoint({version: 1, ownerSessionId: String(childSessionId), snapshotId: null, revision: 0}, String(childSessionId));
      if (childSessionId === rootSessionId) throw new Error("A scratchpad fork needs a different child session.");
      const expectedEntries = (await readRawSnapshots()).map(({entry}) => entry);
      const ordered = new Map(checkpoints.map((checkpoint) => [scratchpadCheckpointKey(checkpoint), checkpoint]));
      // The final retained boundary must also be the child's current snapshot, including after an earlier rewind.
      const final = checkpoints.at(-1);
      if (final) { ordered.delete(scratchpadCheckpointKey(final)); ordered.set(scratchpadCheckpointKey(final), final); }
      if (checkpoints.length === 0 && (await readSnapshots()).length > 0) throw new Error("The retained fork boundary has no exact scratchpad checkpoint.");
      const references = new Map<string, PipelineScratchpadCheckpoint>();
      const entries: SessionEntryInfo[] = [];
      const recordedAt = Math.max(now(), (await currentSnapshot()).recordedAt);
      for (const [key, checkpoint] of ordered) {
        const selected = await resolveCheckpoint(checkpoint);
        if (checkpoint.snapshotId === null) {
          references.set(key, {version: 1, ownerSessionId: String(childSessionId), snapshotId: null, revision: 0});
          // Explicit final empty state needs an immutable row when older copied boundaries exist.
          if (key !== (final && scratchpadCheckpointKey(final)) || entries.length === 0) continue;
        }
        const snapshot: PersistedSnapshot = {version: 1, ownerSessionId: String(childSessionId),
          snapshotId: createId(), revision: entries.length, recordedAt, entries: selected.entries,
          ...(selected.snapshotId ? {parentSnapshotId: selected.snapshotId} : {})};
        const entry: SessionEntryInfo = {id: `pipeline-scratchpad:${snapshot.snapshotId}`, sessionID: childSessionId,
          type: PIPELINE_SCRATCHPAD_ENTRY_TYPE, touchSession: false,
          time: {created: recordedAt, updated: recordedAt}, data: snapshot};
        parseSnapshot(entry, childSessionId); entries.push(entry);
        references.set(key, {version: 1, ownerSessionId: String(childSessionId), snapshotId: snapshot.snapshotId!, revision: snapshot.revision});
      }
      assertActive();
      return operation({entries, references, expectedEntries, assertCurrent: () => assertActive()});
    }),
    withAbortSignal: (abortSignal) => createPipelineScratchpadStore(sessionStore, rootSessionId, { ...options, abortSignal })!,
    read: (key) =>
      run(async () => {
        if (key === undefined) return undefined;
        if (!isPipelineScratchpadKey(key)) throw new Error("The scratchpad key is invalid.");
        const snapshot = await currentSnapshot();
        return Object.hasOwn(snapshot.entries, key) ? snapshot.entries[key] : undefined;
      }),
    list: () =>
      run(async () =>
        Object.values((await currentSnapshot()).entries).sort((left, right) => left.key.localeCompare(right.key)),
      ),
    write: (input) =>
      run(async () => {
        if (!isPipelineScratchpadKey(input.key)) {
          throw new Error("Use a key with 1-64 letters, numbers, dots, underscores or hyphens.");
        }
        if (typeof input.value !== "string" || Buffer.byteLength(input.value, "utf8") > PIPELINE_SCRATCHPAD_MAX_VALUE_BYTES) {
          throw new Error("Scratchpad values must be text no larger than 8 KiB.");
        }
        if (findSecretSpans(input.value).length > 0) {
          throw new Error("The value looks like it contains a secret. Remove the secret before saving it.");
        }
        // eslint-disable-next-line no-control-regex -- Persisted writer labels must not contain control characters.
        const writer = input.writer.replace(/[\u0000-\u001f\u007f]/gu, "").trim().slice(0, 120);
        if (!writer) throw new Error("The writing agent could not be identified.");
        const current = await currentSnapshot();
        if (!Object.hasOwn(current.entries, input.key) && Object.keys(current.entries).length >= PIPELINE_SCRATCHPAD_MAX_ENTRIES) {
          throw new Error("The pipeline scratchpad is full (64 entries). Delete an entry before adding another.");
        }
        const updatedAt = Math.max(now(), current.recordedAt);
        const value: PipelineScratchpadValue = { key: input.key, value: input.value, writer, updatedAt };
        await writeSnapshot({
          entries: { ...current.entries, [input.key]: value },
          ...(current.snapshotId ? { parentSnapshotId: current.snapshotId } : {}),
          revision: current.revision + 1,
          recordedAt: updatedAt,
        });
        return value;
      }, true),
    delete: (key) =>
      run(async () => {
        if (!isPipelineScratchpadKey(key)) throw new Error("The scratchpad key is invalid.");
        const current = await currentSnapshot();
        if (!Object.hasOwn(current.entries, key)) return false;
        const entries = { ...current.entries };
        delete entries[key];
        const recordedAt = Math.max(now(), current.recordedAt);
        await writeSnapshot({
          entries,
          ...(current.snapshotId ? { parentSnapshotId: current.snapshotId } : {}),
          revision: current.revision + 1,
          recordedAt,
        });
        return true;
      }, true),
    snapshotAt: (boundary) =>
      run(() => snapshotAtInternal(boundary)),
    restoreAt: (boundary) =>
      run(async () => {
        const selected = await snapshotAtInternal(boundary);
        return writeSnapshot({
          entries: selected.entries,
          ...(selected.snapshotId ? { parentSnapshotId: selected.snapshotId } : {}),
          revision: (await currentSnapshot()).revision + 1,
        });
      }, true),
    checkpointAt: (boundary) => run(async () => checkpointFor(await snapshotAtInternal(boundary))),
    restoreCheckpoint: (checkpoint) => run(async () => restoreSelected(await resolveCheckpoint(checkpoint)), true),
    restoreSnapshot: (snapshot) => run(async () => {
      const selected = await resolveCheckpoint(snapshot && { version: 1, ownerSessionId: snapshot.ownerSessionId, snapshotId: snapshot.snapshotId ?? null, revision: snapshot.revision });
      const canonical = (value: PipelineScratchpadSnapshot) => JSON.stringify(Object.keys(value.entries).sort().map((key) => value.entries[key]));
      if (selected.recordedAt !== snapshot.recordedAt || canonical(selected) !== canonical(snapshot)) {
        throw new Error("The scratchpad snapshot does not match its saved checkpoint.");
      }
      return restoreSelected(selected);
    }, true),
    forkEntry: ({ childSessionId, boundary }) =>
      run(async () => {
        parsePipelineScratchpadCheckpoint({ version: 1, ownerSessionId: String(childSessionId), snapshotId: null, revision: 0 }, String(childSessionId));
        if (childSessionId === rootSessionId) throw new Error("A scratchpad fork needs a different child session.");
        const selected = await snapshotAtInternal(boundary);
        if (Object.keys(selected.entries).length === 0 && selected.snapshotId === undefined) return undefined;
        const recordedAt = Number.isFinite(boundary.time) ? Math.max(0, boundary.time) : now();
        const snapshot: PersistedSnapshot = {
          version: 1,
          ownerSessionId: String(childSessionId),
          snapshotId: createId(),
          revision: 0,
          recordedAt,
          entries: selected.entries,
          ...(selected.snapshotId ? { parentSnapshotId: selected.snapshotId } : {}),
        };
        return {
          id: `pipeline-scratchpad:${snapshot.snapshotId}`,
          sessionID: childSessionId,
          type: PIPELINE_SCRATCHPAD_ENTRY_TYPE,
          touchSession: false,
          time: { created: recordedAt, updated: recordedAt },
          data: snapshot,
        } satisfies SessionEntryInfo;
      }),
  };
}
