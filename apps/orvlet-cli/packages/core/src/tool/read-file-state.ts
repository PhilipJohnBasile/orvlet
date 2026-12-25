// ============================================================
// Read File State Helpers
// ============================================================
// O(1) canonical-path + range index, bounded LRU eviction,
// UTF-16LE lone-surrogate-exact SHA-256 hashing, and monotonic
// snapshot sequencing for deterministic parallel replay.

import { createHash } from "node:crypto";
import { platform as currentPlatform } from "node:process";
import { normalizeToolPathForComparison } from "./path-normalization.js";
import type { ReadFileStateEntry, ReadFileStateMap } from "./types.js";

type ReadFileStatePlatform = NodeJS.Platform;

/** Maximum entries retained in a ReadFileStateMap before oldest unused entries are evicted. */
export const DEFAULT_READ_FILE_STATE_MAX_ENTRIES = 512;

export function createReadFileStatePathKey(
  filePath: string,
  platform: ReadFileStatePlatform = currentPlatform,
): string {
  return normalizeToolPathForComparison(filePath, platform);
}

export function createReadFileStateRangeKey(
  offset: number | undefined,
  limit: number | undefined,
): string {
  return [String(offset ?? 1), limit === undefined ? "" : String(limit)].join("\0");
}

export function createReadFileStateKey(
  filePath: string,
  offset: number | undefined,
  limit: number | undefined,
  platform: ReadFileStatePlatform = currentPlatform,
): string {
  return `${createReadFileStatePathKey(filePath, platform)}\0${createReadFileStateRangeKey(offset, limit)}`;
}

/**
 * Computes the lowercase hex SHA-256 digest of `content` encoded as UTF-16LE.
 * Using `Buffer.from(content, "utf16le")` preserves raw JS code units including lone surrogates,
 * whereas UTF-8 replaces lone surrogates with U+FFFD and could collide distinct strings.
 */
export function hashReadFileStateContent(content: string): string {
  return createHash("sha256").update(Buffer.from(content, "utf16le")).digest("hex");
}

/**
 * Checks whether a live or hash-only ReadFileState entry matches `content`.
 * Live entries compare raw strings directly; hydrated hash-only entries short-circuit on
 * UTF-16 code-unit length when present and then compare UTF-16LE SHA-256 digests.
 */
export function readFileStateContentMatches(entry: ReadFileStateEntry, content: string): boolean {
  if (entry.content !== undefined) return entry.content === content;
  if (entry.contentSha256 === undefined) return false;
  if (entry.contentLength !== undefined && entry.contentLength !== content.length) return false;
  return entry.contentSha256 === hashReadFileStateContent(content);
}

/** Preserves the raw tool-input path only when it differs from the normalized path. */
export function requestedPathField(
  requestedPath: string | undefined,
  path: string,
): Pick<ReadFileStateEntry, "requestedPath"> {
  return requestedPath === undefined || requestedPath === path ? {} : { requestedPath };
}

export function normalizeReadFileStateMtimeMs(mtimeMs: number | undefined): number | undefined {
  if (mtimeMs === undefined) return undefined;
  return Math.floor(mtimeMs);
}

interface IndexedRangeSlot {
  entry: ReadFileStateEntry;
  key: string;
}

interface SecondaryIndex {
  byPath: Map<string, Map<string, IndexedRangeSlot>>;
  keyToPathRange: Map<string, { pathKey: string; rangeKey: string }>;
}

interface PlainMapBookkeeping extends SecondaryIndex {
  lastKnownSize: number;
  maxEntries: number;
  platform: ReadFileStatePlatform;
  snapshotCounter: number;
}

const plainMapBookkeeping = new WeakMap<ReadFileStateMap, PlainMapBookkeeping>();

/**
 * Map implementation backed by an O(1) `Map<canonicalPath, Map<rangeKey, Slot>>` secondary index,
 * bounded LRU eviction, and a monotonic `snapshotIndex` counter.
 */
export class IndexedReadFileStateMap extends Map<string, ReadFileStateEntry> {
  private readonly secondary: SecondaryIndex = {
    byPath: new Map(),
    keyToPathRange: new Map(),
  };
  readonly maxEntries: number;
  private readonly platform: ReadFileStatePlatform;
  private snapshotCounter = 0;

  constructor(options: { maxEntries?: number; platform?: ReadFileStatePlatform } = {}) {
    super();
    this.maxEntries = normalizeMaxEntries(options.maxEntries);
    this.platform = options.platform ?? currentPlatform;
  }

  nextSnapshotIndex(): number {
    this.snapshotCounter += 1;
    return this.snapshotCounter;
  }

  override set(key: string, entry: ReadFileStateEntry): this {
    if (super.has(key)) {
      removeKeyFromSecondary(this.secondary, key);
      super.delete(key);
    }
    super.set(key, entry);
    indexEntryInSecondary(this.secondary, key, entry, this.platform);
    evictOverflowEntries(super.entries(), this.size, this.maxEntries, (candidateKey) => {
      this.delete(candidateKey);
    });
    return this;
  }

  override delete(key: string): boolean {
    removeKeyFromSecondary(this.secondary, key);
    return super.delete(key);
  }

  override clear(): void {
    this.secondary.byPath.clear();
    this.secondary.keyToPathRange.clear();
    super.clear();
  }

  deleteEntriesForPath(filePath: string, platform: ReadFileStatePlatform = this.platform): void {
    deletePathFromSecondary(
      this.secondary,
      createReadFileStatePathKey(filePath, platform),
      (primaryKey) => {
        super.delete(primaryKey);
      },
    );
  }

  findRange(
    filePath: string,
    offset: number | undefined,
    limit: number | undefined,
    platform: ReadFileStatePlatform = this.platform,
  ): ReadFileStateEntry | undefined {
    const pathKey = createReadFileStatePathKey(filePath, platform);
    const rangeKey = createReadFileStateRangeKey(offset, limit);
    const slot = this.secondary.byPath.get(pathKey)?.get(rangeKey);
    if (!slot) return undefined;
    if (super.has(slot.key)) {
      // Touch LRU position in O(1) without altering the path/range bucket.
      super.delete(slot.key);
      super.set(slot.key, slot.entry);
    }
    return slot.entry;
  }

  findLatest(
    filePath: string,
    platform: ReadFileStatePlatform = this.platform,
  ): ReadFileStateEntry | undefined {
    const bucket = this.secondary.byPath.get(createReadFileStatePathKey(filePath, platform));
    return bucket && bucket.size > 0 ? selectLatestSlot(bucket.values()) : undefined;
  }

  rangeCountForPath(filePath: string, platform: ReadFileStatePlatform = this.platform): number {
    return this.secondary.byPath.get(createReadFileStatePathKey(filePath, platform))?.size ?? 0;
  }
}

export function createReadFileStateMap(
  options: { maxEntries?: number; platform?: ReadFileStatePlatform } = {},
): IndexedReadFileStateMap {
  return new IndexedReadFileStateMap(options);
}

export function nextReadFileStateSnapshotIndex(readFileState: ReadFileStateMap): number {
  if (readFileState instanceof IndexedReadFileStateMap) {
    return readFileState.nextSnapshotIndex();
  }
  const book = ensurePlainBookkeeping(readFileState, currentPlatform);
  book.snapshotCounter += 1;
  return book.snapshotCounter;
}

export function setReadFileStateEntry(
  readFileState: ReadFileStateMap,
  entry: ReadFileStateEntry,
  options: {
    assignSnapshotIndex?: boolean;
    maxEntries?: number;
    platform?: ReadFileStatePlatform;
    replacePathEntries?: boolean;
  } = {},
): ReadFileStateEntry {
  const platform = options.platform ?? currentPlatform;
  const shouldReplacePath =
    options.replacePathEntries ?? (entry.sourceTool === "Edit" || entry.sourceTool === "Write");
  const snapshotIndex =
    entry.snapshotIndex !== undefined
      ? entry.snapshotIndex
      : options.assignSnapshotIndex === false
        ? undefined
        : nextReadFileStateSnapshotIndex(readFileState);
  const stored: ReadFileStateEntry =
    snapshotIndex === entry.snapshotIndex ? entry : { ...entry, snapshotIndex };
  const key = createReadFileStateKey(stored.path, stored.offset, stored.limit, platform);

  if (readFileState instanceof IndexedReadFileStateMap) {
    if (shouldReplacePath) readFileState.deleteEntriesForPath(stored.path, platform);
    readFileState.set(key, stored);
    return stored;
  }

  const book = syncPlainBookkeeping(readFileState, platform, options.maxEntries);
  if (shouldReplacePath) {
    deletePathFromSecondary(book, createReadFileStatePathKey(stored.path, platform), (primaryKey) => {
      readFileState.delete(primaryKey);
    });
  }
  if (readFileState.has(key)) {
    removeKeyFromSecondary(book, key);
    readFileState.delete(key);
  }
  readFileState.set(key, stored);
  indexEntryInSecondary(book, key, stored, platform);
  evictOverflowEntries(
    readFileState.entries(),
    readFileState.size,
    normalizeMaxEntries(options.maxEntries ?? book.maxEntries),
    (candidateKey) => {
      removeKeyFromSecondary(book, candidateKey);
      readFileState.delete(candidateKey);
    },
  );
  book.lastKnownSize = readFileState.size;
  return stored;
}

export function findReadFileStateEntry(
  readFileState: ReadFileStateMap | undefined,
  filePath: string,
  offset: number | undefined,
  limit: number | undefined,
  platform: ReadFileStatePlatform = currentPlatform,
): ReadFileStateEntry | undefined {
  if (!readFileState || readFileState.size === 0) return undefined;
  if (readFileState instanceof IndexedReadFileStateMap) {
    return readFileState.findRange(filePath, offset, limit, platform);
  }
  const book = syncPlainBookkeeping(readFileState, platform);
  const pathKey = createReadFileStatePathKey(filePath, platform);
  const rangeKey = createReadFileStateRangeKey(offset, limit);
  const slot = book.byPath.get(pathKey)?.get(rangeKey);
  const lookupKey = slot?.key ?? `${pathKey}\0${rangeKey}`;
  const live = readFileState.get(lookupKey);
  if (live !== undefined) {
    if (live !== slot?.entry) indexEntryInSecondary(book, lookupKey, live, platform);
    return live;
  }
  return slot?.entry;
}

export function findEditableReadFileState(
  readFileState: ReadFileStateMap | undefined,
  filePath: string,
  platform: ReadFileStatePlatform = currentPlatform,
): ReadFileStateEntry | undefined {
  return findLatestReadFileState(readFileState, filePath, platform);
}

export function findLatestReadFileState(
  readFileState: ReadFileStateMap | undefined,
  filePath: string,
  platform: ReadFileStatePlatform = currentPlatform,
): ReadFileStateEntry | undefined {
  if (!readFileState || readFileState.size === 0) return undefined;
  if (readFileState instanceof IndexedReadFileStateMap) {
    return readFileState.findLatest(filePath, platform);
  }
  const book = syncPlainBookkeeping(readFileState, platform);
  const bucket = book.byPath.get(createReadFileStatePathKey(filePath, platform));
  if (!bucket || bucket.size === 0) return undefined;

  for (const [rangeKey, slot] of [...bucket.entries()]) {
    const live = readFileState.get(slot.key);
    if (live !== undefined && live !== slot.entry) {
      bucket.set(rangeKey, { entry: live, key: slot.key });
    }
  }
  return selectLatestSlot(bucket.values());
}

/** Exposes the canonical-path bucket size for O(1) index diagnostics and tests. */
export function getReadFileStateRangeCountForPath(
  readFileState: ReadFileStateMap,
  filePath: string,
  platform: ReadFileStatePlatform = currentPlatform,
): number {
  if (readFileState instanceof IndexedReadFileStateMap) {
    return readFileState.rangeCountForPath(filePath, platform);
  }
  const book = syncPlainBookkeeping(readFileState, platform);
  return book.byPath.get(createReadFileStatePathKey(filePath, platform))?.size ?? 0;
}

function selectLatestSlot(slots: Iterable<IndexedRangeSlot>): ReadFileStateEntry | undefined {
  let latest: ReadFileStateEntry | undefined;
  for (const { entry } of slots) {
    if (!latest) {
      latest = entry;
      continue;
    }
    if (entry.snapshotIndex !== undefined && latest.snapshotIndex !== undefined) {
      if (entry.snapshotIndex >= latest.snapshotIndex) latest = entry;
      continue;
    }
    const entryTime = entry.readAt.getTime();
    const latestTime = latest.readAt.getTime();
    if (
      entryTime > latestTime ||
      (entryTime === latestTime && (entry.snapshotIndex !== undefined || latest.snapshotIndex === undefined))
    ) {
      latest = entry;
    }
  }
  return latest;
}

function normalizeMaxEntries(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) {
    return DEFAULT_READ_FILE_STATE_MAX_ENTRIES;
  }
  return Math.floor(value);
}

function ensurePlainBookkeeping(
  readFileState: ReadFileStateMap,
  platform: ReadFileStatePlatform,
  maxEntries?: number,
): PlainMapBookkeeping {
  let book = plainMapBookkeeping.get(readFileState);
  if (!book) {
    book = {
      byPath: new Map(),
      keyToPathRange: new Map(),
      lastKnownSize: -1,
      maxEntries: normalizeMaxEntries(maxEntries),
      platform,
      snapshotCounter: 0,
    };
    plainMapBookkeeping.set(readFileState, book);
    rebuildPlainBookkeeping(readFileState, book, platform);
  } else if (maxEntries !== undefined) {
    book.maxEntries = normalizeMaxEntries(maxEntries);
  }
  return book;
}

function syncPlainBookkeeping(
  readFileState: ReadFileStateMap,
  platform: ReadFileStatePlatform,
  maxEntries?: number,
): PlainMapBookkeeping {
  const book = ensurePlainBookkeeping(readFileState, platform, maxEntries);
  if (book.lastKnownSize !== readFileState.size || book.platform !== platform) {
    rebuildPlainBookkeeping(readFileState, book, platform);
  }
  return book;
}

function rebuildPlainBookkeeping(
  readFileState: ReadFileStateMap,
  book: PlainMapBookkeeping,
  platform: ReadFileStatePlatform,
): void {
  book.byPath.clear();
  book.keyToPathRange.clear();
  book.platform = platform;
  for (const [key, entry] of readFileState.entries()) {
    indexEntryInSecondary(book, key, entry, platform);
    if (entry.snapshotIndex !== undefined && entry.snapshotIndex > book.snapshotCounter) {
      book.snapshotCounter = entry.snapshotIndex;
    }
  }
  book.lastKnownSize = readFileState.size;
}

function indexEntryInSecondary(
  index: SecondaryIndex,
  key: string,
  entry: ReadFileStateEntry,
  platform: ReadFileStatePlatform,
): void {
  const pathKey = createReadFileStatePathKey(entry.path, platform);
  const rangeKey = createReadFileStateRangeKey(entry.offset, entry.limit);
  let bucket = index.byPath.get(pathKey);
  if (!bucket) {
    bucket = new Map();
    index.byPath.set(pathKey, bucket);
  }
  bucket.delete(rangeKey);
  bucket.set(rangeKey, { entry, key });
  index.keyToPathRange.set(key, { pathKey, rangeKey });
}

function removeKeyFromSecondary(index: SecondaryIndex, key: string): void {
  const loc = index.keyToPathRange.get(key);
  if (!loc) return;
  index.keyToPathRange.delete(key);
  const bucket = index.byPath.get(loc.pathKey);
  if (!bucket || bucket.get(loc.rangeKey)?.key !== key) return;
  bucket.delete(loc.rangeKey);
  if (bucket.size === 0) index.byPath.delete(loc.pathKey);
}

function deletePathFromSecondary(
  index: SecondaryIndex,
  pathKey: string,
  removeFromPrimary: (primaryKey: string) => void,
): void {
  const bucket = index.byPath.get(pathKey);
  if (!bucket) return;
  for (const slot of bucket.values()) {
    index.keyToPathRange.delete(slot.key);
    removeFromPrimary(slot.key);
  }
  index.byPath.delete(pathKey);
}

function evictOverflowEntries(
  entries: Iterable<[string, ReadFileStateEntry]>,
  currentSize: number,
  maxEntries: number,
  removeKey: (key: string) => void,
): void {
  if (currentSize <= maxEntries) return;
  let remaining = currentSize - maxEntries;
  const seededFallback: string[] = [];
  for (const [candidateKey, candidateEntry] of entries) {
    if (remaining <= 0) break;
    if (candidateEntry.seededFromContext) {
      seededFallback.push(candidateKey);
      continue;
    }
    removeKey(candidateKey);
    remaining -= 1;
  }
  for (const candidateKey of seededFallback) {
    if (remaining <= 0) break;
    removeKey(candidateKey);
    remaining -= 1;
  }
}
