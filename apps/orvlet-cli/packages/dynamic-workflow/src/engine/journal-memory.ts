/**
 * In-memory implementation of {@link JournalStorePort}: used in Stage 1 for fake-driver testing and replay/resume.
 * Pure memory, synchronous; deep-copies input to eliminate caller-held references and accidental subsequent writes (simulating storage boundaries).
 * Production is implemented by the orvlet session store with node:sqlite (DatabaseSync), sharing JournalStorePort;
 * not on the port, but on the driver, combining journal+session writes.
 */

import type {
  ActorRecord,
  JournalStorePort,
  ListEventsOptions,
  NodeRecord,
  RunEvent,
  RunRecord,
  RunSettlementRecord,
  RunStatus,
  StoredEvent,
} from "./types.js";

/** Structured deep copy: isolates references on both sides of the storage boundary for JSON-compatible or PersonaSpec and other pure data. */
function clone<T>(value: T): T {
  return structuredClone(value);
}

/** Composite key of actor / node. */
function key(siteId: string, ordinal: number): string {
  return `${siteId}@${ordinal}`;
}

export class InMemoryJournalStore implements JournalStorePort {
  // using runId Sweaters, to fit"a store can be carried multiple run"The storage language.
  private readonly runs = new Map<string, RunRecord>();
  private readonly actors = new Map<string, Map<string, ActorRecord>>();
  private readonly nodes = new Map<string, Map<string, NodeRecord>>();
  private readonly events = new Map<string, StoredEvent[]>();

  createRun(record: RunRecord): void {
    if (this.runs.has(record.runId)) {
      throw new Error(`journal: run ${record.runId} already exists`);
    }
    this.runs.set(record.runId, clone(record));
    this.actors.set(record.runId, new Map());
    this.nodes.set(record.runId, new Map());
    this.events.set(record.runId, []);
  }

  getRun(runId: string): RunRecord | undefined {
    const r = this.runs.get(runId);
    return r === undefined ? undefined : clone(r);
  }

  updateRunStatus(runId: string, status: RunStatus, settlement?: RunSettlementRecord): void {
    const r = this.runs.get(runId);
    if (r === undefined) throw new Error(`journal: unknown run ${runId}`);
    r.status = status;
    if (status === "pending" || status === "running") {
      // Unfinished = none settlement: resume the run Turn back running The remains of the past life must be removed, otherwise
      // The orphan is written failure_json will be with running and to be ( journal Read the story “On the Run” and
      // "Disadvantaged settlement bags (not end-to-end but carrying failure/result)It is also processed in a clean space.
      delete r.failure;
      delete r.result;
      delete r.stopReason;
      delete r.supersededBy;
      return;
    }
    // Three of them failed failure / stopReason / supersededBy)**The whole rewrite**: The billing bag failed at this moment
    // All the truth, the absence is no failure = Not touching, in the word, externally written failed + Interrupted
    // Overwrite failure state completely so later completion does not retain stale error status.
    // (SQLite The side is the same coalesce, Two of them are equal).
    if (settlement?.stopReason === undefined) delete r.stopReason;
    else r.stopReason = settlement.stopReason;
    if (settlement?.supersededBy === undefined) delete r.supersededBy;
    else r.supersededBy = settlement.supersededBy;
    if (settlement?.failure === undefined) delete r.failure;
    else r.failure = clone(settlement.failure);
    // Results behave conversely: missing key means untouched, so re-settling without results will not delete previously settled artifacts.
    // `result: null` It is a legal product undefined It is the absence.
    if (settlement?.result !== undefined) r.result = clone(settlement.result);
  }

  updateRunUsage(runId: string, spentTokens: number): void {
    const r = this.runs.get(runId);
    if (r === undefined) throw new Error(`journal: unknown run ${runId}`);
    r.spentTokens = spentTokens;
  }

  putActor(record: ActorRecord): void {
    const bucket = this.requireActorBucket(record.runId);
    bucket.set(key(record.siteId, record.ordinal), clone(record));
  }

  getActor(runId: string, siteId: string, ordinal: number): ActorRecord | undefined {
    const a = this.actors.get(runId)?.get(key(siteId, ordinal));
    return a === undefined ? undefined : clone(a);
  }

  listActors(runId: string): ActorRecord[] {
    const bucket = this.actors.get(runId);
    return bucket === undefined ? [] : [...bucket.values()].map(clone);
  }

  putNode(record: NodeRecord): void {
    const bucket = this.requireNodeBucket(record.runId);
    bucket.set(key(record.siteId, record.ordinal), clone(record));
  }

  getNode(runId: string, siteId: string, ordinal: number): NodeRecord | undefined {
    const n = this.nodes.get(runId)?.get(key(siteId, ordinal));
    return n === undefined ? undefined : clone(n);
  }

  listNodes(runId: string): NodeRecord[] {
    const bucket = this.nodes.get(runId);
    return bucket === undefined ? [] : [...bucket.values()].map(clone);
  }

  appendEvent(runId: string, event: RunEvent): StoredEvent {
    // The orphanage ( run not yet createRun)and putActor/putNode The same is the contract breach: Silent Build Bar
    // It will write a group that will never belong to anything run of the event; SQLite The side is FK At the bottom, the memory is based on this word.
    const list = this.events.get(runId);
    if (list === undefined) throw new Error(`journal: unknown run ${runId}`);
    // Event timestamp matches SQLite dwf_event.time_created semantics;
          // calculating elapsed time from this ensures consistent age reporting across reloads.
    const stored: StoredEvent = {
      sequence: list.length,
      event: clone(event),
      timeCreated: Date.now(),
    };
    list.push(stored);
    return clone(stored);
  }

  listEvents(runId: string, opts?: ListEventsOptions): StoredEvent[] {
    const list = this.events.get(runId);
    if (list === undefined) return [];
    // sequence The number of subjects in the memory is achieved (e.g appendEvent using list.length Distributed, but here is still
    // sequence Comparing instead of pushing the following: cursor The meaning is"Strictly greater than that sequence", SQLite The side also
    // `where sequence > ?`. The two sides share the same contract test, and the word must be the same in the same letter.
    const after = opts?.afterSequence;
    const filtered = after === undefined ? list : list.filter((e) => e.sequence > after);
    const limited = opts?.limit === undefined ? filtered : filtered.slice(0, Math.max(0, opts.limit));
    return limited.map(clone);
  }

  private requireActorBucket(runId: string): Map<string, ActorRecord> {
    const bucket = this.actors.get(runId);
    if (bucket === undefined) throw new Error(`journal: unknown run ${runId}`);
    return bucket;
  }

  private requireNodeBucket(runId: string): Map<string, NodeRecord> {
    const bucket = this.nodes.get(runId);
    if (bucket === undefined) throw new Error(`journal: unknown run ${runId}`);
    return bucket;
  }
}
