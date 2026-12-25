// Persistent-safe versioned ReadonlyMap / ReadonlySet backing stores for O(1) incremental
// thread indexing (specs/runtime-and-ui-performance.md §3). Tip appends mutate only the shared
// append-only lineage store while older snapshot views stay strictly immutable at their version.

const MISSING = Symbol("versioned-missing");

interface VersionHistoryEntry<V> {
  readonly version: number;
  value: V;
}

interface VersionedSlot<V> {
  version: number;
  value: V;
  history?: VersionHistoryEntry<V>[];
}

function resolveSlotValue<V>(slot: VersionedSlot<V>, targetVersion: number): V | typeof MISSING {
  if (slot.version <= targetVersion) {
    return slot.value;
  }
  const history = slot.history;
  if (!history || history.length === 0 || history[0]!.version > targetVersion) {
    return MISSING;
  }
  let lo = 0;
  let hi = history.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (history[mid]!.version <= targetVersion) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return history[lo]!.value;
}

export class VersionedMapStore<K, V> {
  version = 1;
  readonly entries = new Map<K, VersionedSlot<V>>();

  hasAtTip(key: K): boolean {
    return this.entries.has(key);
  }

  getAtTip(key: K): V | undefined {
    return this.entries.get(key)?.value;
  }

  setAtTip(key: K, value: V): void {
    const existing = this.entries.get(key);
    if (!existing) {
      this.entries.set(key, { version: this.version, value });
      return;
    }
    if (existing.version === this.version) {
      existing.value = value;
      if (existing.history) {
        existing.history[existing.history.length - 1]!.value = value;
      }
      return;
    }
    if (!existing.history) {
      existing.history = [{ version: existing.version, value: existing.value }];
    }
    existing.version = this.version;
    existing.value = value;
    existing.history.push({ version: this.version, value });
  }

  beginNextVersion(): number {
    this.version += 1;
    return this.version;
  }

  snapshot(): VersionedMapView<K, V> {
    return new VersionedMapView(this, this.version, this.entries.size);
  }
}

export class VersionedMapView<K, V> implements ReadonlyMap<K, V> {
  constructor(
    private readonly store: VersionedMapStore<K, V>,
    readonly version: number,
    readonly size: number,
  ) {}

  isTip(): boolean {
    return this.version === this.store.version;
  }

  get(key: K): V | undefined {
    const slot = this.store.entries.get(key);
    if (!slot) return undefined;
    const resolved = resolveSlotValue(slot, this.version);
    return resolved === MISSING ? undefined : resolved;
  }

  has(key: K): boolean {
    const slot = this.store.entries.get(key);
    if (!slot) return false;
    return resolveSlotValue(slot, this.version) !== MISSING;
  }

  forEach(callbackfn: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown): void {
    for (const [key, value] of this.entries()) {
      callbackfn.call(thisArg, value, key, this);
    }
  }

  *entries(): MapIterator<[K, V]> {
    if (this.version === this.store.version) {
      for (const [key, slot] of this.store.entries) {
        yield [key, slot.value];
      }
      return;
    }
    for (const [key, slot] of this.store.entries) {
      const value = resolveSlotValue(slot, this.version);
      if (value !== MISSING) {
        yield [key, value];
      }
    }
  }

  *keys(): MapIterator<K> {
    for (const [key] of this.entries()) {
      yield key;
    }
  }

  *values(): MapIterator<V> {
    for (const [, value] of this.entries()) {
      yield value;
    }
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.entries();
  }
}

export class VersionedSetStore<T> {
  version = 1;
  readonly entries = new Map<T, number>();

  addAtTip(value: T): void {
    if (!this.entries.has(value)) {
      this.entries.set(value, this.version);
    }
  }

  beginNextVersion(): number {
    this.version += 1;
    return this.version;
  }

  snapshot(): VersionedSetView<T> {
    return new VersionedSetView(this, this.version, this.entries.size);
  }
}

export class VersionedSetView<T> implements ReadonlySet<T> {
  constructor(
    private readonly store: VersionedSetStore<T>,
    readonly version: number,
    readonly size: number,
  ) {}

  isTip(): boolean {
    return this.version === this.store.version;
  }

  has(value: T): boolean {
    const addedAt = this.store.entries.get(value);
    return addedAt !== undefined && addedAt <= this.version;
  }

  forEach(callbackfn: (value: T, value2: T, set: ReadonlySet<T>) => void, thisArg?: unknown): void {
    for (const value of this.values()) {
      callbackfn.call(thisArg, value, value, this);
    }
  }

  *values(): SetIterator<T> {
    if (this.version === this.store.version) {
      yield* this.store.entries.keys();
      return;
    }
    for (const [value, addedAt] of this.store.entries) {
      if (addedAt <= this.version) {
        yield value;
      }
    }
  }

  keys(): SetIterator<T> {
    return this.values();
  }

  *entries(): SetIterator<[T, T]> {
    for (const value of this.values()) {
      yield [value, value];
    }
  }

  [Symbol.iterator](): SetIterator<T> {
    return this.values();
  }

  union<U>(other: ReadonlySetLike<U>): Set<T | U> {
    return new Set(this.values()).union(other);
  }

  intersection<U>(other: ReadonlySetLike<U>): Set<T & U> {
    return new Set(this.values()).intersection(other);
  }

  difference<U>(other: ReadonlySetLike<U>): Set<T> {
    return new Set(this.values()).difference(other);
  }

  symmetricDifference<U>(other: ReadonlySetLike<U>): Set<T | U> {
    return new Set(this.values()).symmetricDifference(other);
  }

  isSubsetOf(other: ReadonlySetLike<unknown>): boolean {
    for (const value of this.values()) {
      if (!other.has(value)) {
        return false;
      }
    }
    return true;
  }

  isSupersetOf(other: ReadonlySetLike<unknown>): boolean {
    const iter = other.keys();
    for (let next = iter.next(); !next.done; next = iter.next()) {
      if (!this.has(next.value as T)) {
        return false;
      }
    }
    return true;
  }

  isDisjointFrom(other: ReadonlySetLike<unknown>): boolean {
    for (const value of this.values()) {
      if (other.has(value)) {
        return false;
      }
    }
    return true;
  }
}
