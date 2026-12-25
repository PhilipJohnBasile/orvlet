/**
 * amend-resume imported cache **the consumer**.
 *
 * Injected {@link ImportedRunCache}: read-only data constructed by the caller — the run service reads the forward-drive journal to obtain it,
 * and after a crash resume rebuilds the same table with the same pure function. So "consuming to where" cannot be written back to the table; it must be the engine's
 * own state: this module is that state, and all the judgment around it (differences / seeds).
 *
 * The reason for splitting from scheduler.ts and engine.ts: scheduler was separated from engine; the three documents each
 * stay focused, readable, and meet the per-file max-lines limit.
 */

import { canonicalJson } from "./hash.js";
import type {
  ActorRef,
  ActorSessionSeed,
  ImportedActorCandidate,
  ImportedAskEntry,
  ImportedRunCache,
  ImportedWorldEntry,
  InstanceRef,
  NodeRecord,
  PersonaSpec,
} from "./types.js";

/**
 * One of the candidates actor Imported Consumer Mode: Consumer Track + Signs of Disputes.
 *
 * **Difference is**: `diverged` Once the truth never returns to check the cache, it is not possible to regain after the importation of the cache.
 */
export class ImportedActorState {
  /** Number of imported items = The next fate actorSeq (It is also the downline of the border cutting + 1). */
  private consumed = 0;
  private diverged = false;

  constructor(private readonly candidate: ImportedActorCandidate) {}

  /**
   * fresh ask in seq Question cache: the fate returns the item (and promotes the mark), otherwise disagreed and returns undefined.
   *
   * Two types of unfortunate equal treatment: Hash is not in accordance (the instructions are changed) and `seq >= entries.length`(The new script here actor on
   * expanded new ask). Differences **the union** free and dynamic — upward
   * ask to turn live get a new result, go down and add it to value
   * The instructions of the Hash will change, so downward automatic disputes, no need for any manifest dissemination.
   */
  take(seq: number, hash: string): ImportedAskEntry | undefined {
    if (this.diverged) return undefined;
    const entry = this.candidate.entries[seq];
    if (entry === undefined || entry.inputHash !== hash) {
      this.diverged = true;
      return undefined;
    }
    this.consumed = seq + 1;
    return entry;
  }

  /**
   * Question after cache closed: only **pure** posts (first recorded `worldToolCalls === 0`) can be answered purely. It is based on instructions and
   * preview translation — both are in the hashing chain — it is not about the workspace, so closing doors doesn't affect its answer. Touching the outside world, even with a hash,
   * doesn't matter either: it's workspace reads that may have been rewritten; this asks to turn live, actor. Therefore the discord is no longer consistent with the preceding
   * post and is not resuscitable. (no) stats, or stats. The old item that does not have this key is processed by "touched" (conservative).
   */
  takeIfPure(seq: number, hash: string): ImportedAskEntry | undefined {
    if (this.diverged) return undefined;
    const entry = this.candidate.entries[seq];
    if (entry === undefined || entry.inputHash !== hash || entry.stats?.worldToolCalls !== 0) {
      this.diverged = true;
      return undefined;
    }
    this.consumed = seq + 1;
    return entry;
  }

  /**
   * According to one line**recorded**of ask Repeat the dispute status (modified) run After the collapse resume and time use).
   *
   * Disagreement is not a disagreement, but a repair run of resume It will be rebuilt in the cache. if not journal and the discrepancy,
   * One in the original implementation seq k Differences actor, The seq k+n of fresh ask It may be in the importation
   * Hathaway was **errors of import** — it is a part of the Ben run the
   * actual recording of unrelated history is back seq take the record
   * inputHash In comparison with the import article, the original execution of the judgment at the time was properly rebuilt (access according to seq The order, hold Rules are guaranteed
   * This point), therefore, this repressure is accurate, not conservative.`wasLive` The one that Hathaway does not see live
   * (Cache with closed tools ask, see scheduler of tryImportedSettle).
   */
  reconcileRecorded(seq: number, recordedHash: string, wasLive: boolean): void {
    if (this.diverged) return;
    // After the cache is closed, a tool with actor of ask Even with import
    // It is also with Hash live running — “consumption” based on Hashi will
    // allow the seed boundary to be removed from the forward entry, which is
    // part of this session
    // The real record there is not the event itself: it records the fact that the event was live (node-queued), not its hash.
    // can be pushed out.
    if (wasLive) {
      this.diverged = true;
      return;
    }
    const entry = this.candidate.entries[seq];
    if (entry === undefined || entry.inputHash !== recordedHash) {
      this.diverged = true;
      return;
    }
    this.consumed = Math.max(this.consumed, seq + 1);
  }

  /**
   * Actor message torrent differences: source session + number of messages copied + the model pin.
   *
   * The boundary: **the last consumed** bookkeeping value of the imported entry; within seq k, differences mean that questions 0..k-1 are stored.
   * Settlement, new session. That is what is happening at position k after the complete exchange (including repair / nudge the wheel).
   * No seed without consumption — new session, new model resolution, no
   * pin: the pin is for "translation continued without silence."
   * The change of model exists; without continuation there is no use of its arms.
   */
  seed(): ActorSessionSeed | undefined {
    if (this.consumed === 0) return undefined;
    const last = this.candidate.entries[this.consumed - 1];
    if (last === undefined) return undefined;
    const seed: ActorSessionSeed = {
      sourceSessionId: this.candidate.transcriptSourceSessionId,
      messageCount: last.messageBoundary,
    };
    if (this.candidate.resolvedModel !== undefined) seed.resolvedModel = this.candidate.resolvedModel;
    return seed;
  }
}

/**
 * Workspace node import line consumption: each content has a tour mark (the n-th occurrence, n-th record).
 * As with {@link ImportedActorState}, the cursor is engine state and the inbound queue stays read-only.
 */
export class ImportedWorldQueue {
  private readonly cursors = new Map<string, number>();

  constructor(private readonly world: ReadonlyMap<string, ImportedWorldEntry[]>) {}

  /** Take the next record for the content hash; returns undefined if exhausted or never recorded (the call turns it live). */
  take(hash: string): ImportedWorldEntry | undefined {
    const queue = this.world.get(hash);
    if (queue === undefined) return undefined;
    const cursor = this.cursors.get(hash) ?? 0;
    const entry = queue[cursor];
    if (entry === undefined) return undefined;
    this.cursors.set(hash, cursor + 1);
    return entry;
  }
}

/**
 * For a newly built actor, search for candidates accepted by **effective name** match and normalized persona.
 *
 * persona should use `canonicalJson` — it skips undefined members and object key order, exactly what normalization needs
 * (`{name:"a"}` and `{name:"a", system: undefined}` mismatch = mismatch, **leave all candidates**, then run the actor
 * anew: the all-safety translation is doubly correct — the previous system prompt produced a new persona, which is identity confusion;
 * "I have given persona" was fixed, and the intention is to run back.
 *
 * Anonymous actors are never attached: the name is the cache identity key; without the name there is no comparable coordinate (the cost has been determined).
 * More importantly, compare at **runtime** rather than statically when submitted, against the two scripts: name and persona are both runtime
 * (the real reference of `agent()` can be a dynamic expression); static comparison is the second truth, and it is precisely what this package is meant to prevent.
 */
export function matchImportedActor(
  cache: ImportedRunCache | undefined,
  spec: PersonaSpec,
): ImportedActorState | undefined {
  if (cache === undefined) return undefined;
  const name = spec.name;
  if (name === undefined || name === "") return undefined;
  const candidate = cache.actors.get(name);
  if (candidate === undefined) return undefined;
  if (canonicalJson(spec) !== canonicalJson(candidate.persona)) return undefined;
  return new ImportedActorState(candidate);
}

/**
 * Once ask cache, you're going to miss **true** dwf_node (new) siteId, copy of result / stats / the boundary).
 *
 * The limit values must be clamped together; otherwise **this** run cannot
 * be modified again — the chain repair is count offset.
 * The reproduction of the front line is unchanged.
 */
export function importedAskRecord(
  runId: string,
  instance: InstanceRef,
  actor: ActorRef,
  seq: number,
  hash: string,
  entry: ImportedAskEntry,
): NodeRecord {
  const record: NodeRecord = {
    runId,
    siteId: instance.siteId,
    ordinal: instance.ordinal,
    kind: "ask",
    actorSiteId: actor.siteId,
    actorOrdinal: actor.ordinal,
    actorSeq: seq,
    inputHash: hash,
    status: "completed",
    result: entry.result,
    messageBoundary: entry.messageBoundary,
  };
  if (entry.stats !== undefined) record.stats = entry.stats;
  return record;
}
