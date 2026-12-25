// ============================================================
// `amend-resume` import construction: read the front drive journal → ImportedRunCache
// ============================================================
//
// This module is `amend-resume`'s only **front drive reader**; three call sites share it:
//   1. **Preflight** of `port.amend` ({@link preflightAmendImport}): stop before the run
//      `run_not_found` / `missing_boundaries` — rejected before driving the old run, without building a single line;
//   2. `port.amend` after advance-drive settlement, the cache ({@link buildImportedCache});
//   3. `port.resume` see `record.resumedFrom` presence: repair the same table after the collapse.
//
// Both places must be **the same pure function**: a modified journal run only contains unconsumed imports on the "already applied prefix"
// Acceptance is a precondition for determinism, not a style preference — it is a presupposition of correctness: the same journal state must produce the same table.
// (No time, no randomness; all ordering comes from the journal's entry order).
//
// The only I/O is reading the journal and recording the number of lines read (both injected through the narrow port); this module itself does not touch session storage.

import type { Logger, SessionId } from "@orvlet/contracts";
import type {
  ActorRecord,
  ImportedActorCandidate,
  ImportedAskEntry,
  ImportedRunCache,
  ImportedWorldEntry,
  NodeRecord,
  RunRecord,
} from "@orvlet/dynamic-workflow";
import { TERMINAL_RUN_STATUSES } from "./dynamic-workflow-run-observation.js";
import type { ActorTranscriptStore } from "./workflow-actor-transcript.js";

/**
 * The import cache only needs journal reads: three read methods, all by runId.
 *
 * This structure is narrowed from the engine's `JournalStorePort` (the production implementation is the journal itself) for the same reason as
 * {@link ActorTranscriptStore}: the builder is read-only; declaring the entire port would make it true that "import build depends on"
 * all journal capabilities (including writing) — yet it never writes a byte. **Read-only front** stays unchanged and lets the type say so.
 */
interface ImportedCacheJournalReader {
  getRun(runId: string): RunRecord | undefined;
  listActors(runId: string): ActorRecord[];
  listNodes(runId: string): NodeRecord[];
}

/**
 * Three reasons a run construction can be refused. **The key, not the document**: the model uses it to choose the next action (change the run / resume once it is settled /
 * discard the repair and start a new run), so the three must be distinguishable. The document can be passed down to the tool layer.
 *
 * Written together with the port `DynamicWorkflowRunSubmitRefusalReason` (contracts): the service emits it here
 * as the reason it is delivered, so that if the two places ever drift apart it is a compile error, not one silently becoming an `undefined` discriminator key.
 * Deliberately not importing contracts: this module is the field-side building, and the port dictionary in turn depends on it in the correct direction.
 */
type ImportedCacheRefusalReason =
  /** The journal has no preceding run. */
  | "run_not_found"
  /** The preceding run is still in flight (not terminal); **ending it arbitrarily** is a legal run and counts as completed. */
  | "not_amendable"
  /** The front line has been completed but lacks the news boundaries ask: none marker The front drive is completely rejected (no return down level). */
  | "missing_boundaries";

/** Construction results: Success tables and lineage The insight, failure, only takes the key to judging. */
type BuildImportedCacheResult =
  | { ok: true; cache: ImportedRunCache; resumedFrom: string }
  | { ok: false; reason: ImportedCacheRefusalReason };

/**
 * amend Two reasons for refusal: with the port `DynamicWorkflowRunAmendRefusalReason` Written by letter.
 * no `not_amendable` — the flight in front amend stop and not reject.
 */
type AmendPreflightRefusalReason = Exclude<ImportedCacheRefusalReason, "not_amendable">;

type AmendPreflightResult =
  | { ok: true; run: RunRecord }
  | { ok: false; reason: AmendPreflightRefusalReason };

/**
 * amend of **pre-examination**: the advance exists ∧ each is finished
 * ask there are news boundaries. **Not to see the state** — both are the
 * advance
 * journal The nature of the stop will not change them, so before the stop can be judged; the pre-examination passed again, the refusal amend only
 * I will not leave one that is stopped run. in flight run It has finished ask The boundaries have already been shut down, so the flight is on the front
 * Pre-examination is equally decisive as to the previously calculated driver.
 */
export function preflightAmendImport(
  journal: Pick<ImportedCacheJournalReader, "getRun" | "listNodes">,
  predecessorRunId: string,
): AmendPreflightResult {
  const run = journal.getRun(predecessorRunId);
  if (run === undefined) return { ok: false, reason: "run_not_found" };
  if (!completedAsksHaveBoundaries(journal.listNodes(predecessorRunId))) {
    return { ok: false, reason: "missing_boundaries" };
  }
  return { ok: true, run };
}

/**
 * The door 3 the word, pre-examination and construction shared: no marker
 * there are only two causes — marker written before introduction journal,
 * and driver
 * failure of accounting — both means “this run the border accounting is
 * unreliable,” so strictly to the full table and not just looking will be
 * imported
 * Unfinished – Unfinished ask No boundaries are**Normal**they never enter the import prefix), so inspect only completed and yeah.
 */
function completedAsksHaveBoundaries(nodes: readonly NodeRecord[]): boolean {
  for (const node of nodes) {
    if (node.kind !== "ask" || node.status !== "completed") continue;
    if (node.messageBoundary === undefined) return false;
  }
  return true;
}

/**
 * Three dependency types for building the import cache. The field names and shape mirror `DynamicWorkflowRunServiceDeps`,
 * so the run service's two call sites can pass `deps` directly — one fewer layer of transformation, one fewer
 * divergence link; the symptom of such divergence is a silent degradation like "the interface is clearly connected but no integrity check is performed".
 */
interface AmendImportDeps {
  journal: ImportedCacheJournalReader;
  /**
   * The session transcribes the page. Make one more in the room**Source of Honesty Check**(see {@link honorsBoundary}); when the absence
   * The candidate receives — driver the side seed fulfillment will still
   * fail, that is, corruption the bottom of class.
   */
  actorTranscriptStore?: ActorTranscriptStore;
  logger?: Logger;
}

/**
 * Read the front drive journal, Building {@link ImportedRunCache}.**pure certainty**: The same part journal The state constitutes the same table.
 *
 * Three doors in order (the front door after the building: the door is not a line when it is not necessary to read):
 *   1. There is no advance → `run_not_found`;
 *   2. The endless advance → `not_amendable`;
 *   3. The advance is completed but no `messageBoundary` of ask → `missing_boundaries`.
 *
 * The door 3 the reason **strictly to the full table** (and not just
 * checking those that will be actually imported: no marker there are only
 * two causes —
 * marker written before introduction journal, and driver failure of
 * accounting — both means “this run the border is not reliable.”
 * Instead of “this article is not recorded.” the release of a letter is equal to the fact that a half-bad account has been predestined to produce a seemingly complete table,
 * When the difference is cut to a wrong location (the model sees the above and journal The boundary is silent). dwf not published,
 * none marker of journal Only exists in the developer (totally rejected, not made synthetic seed return).
 * Unfinished ask No boundaries are**Normal**(They never enter the front sheet), so the door only looks completed and yeah.
 */
export async function buildImportedCache(
  deps: AmendImportDeps,
  predecessorRunId: string,
): Promise<BuildImportedCacheResult> {
  const { actorTranscriptStore: transcripts, journal, logger } = deps;

  const run = journal.getRun(predecessorRunId);
  if (run === undefined) return { ok: false, reason: "run_not_found" };
  // can be modified = The final arbitrary,**intentionally not reused** plain resume of isResumableRecord: That word is
  // byte-identical resume The door ( stopped), The two types of amendments that are excluded
  // The most useful — the script failed bug cache) and completed (heat
  // start expansion analysis.) two collections each say each.
  if (!TERMINAL_RUN_STATUSES.has(run.status)) return { ok: false, reason: "not_amendable" };

  const nodes = journal.listNodes(predecessorRunId);
  if (!completedAsksHaveBoundaries(nodes)) return { ok: false, reason: "missing_boundaries" };

  const actors = new Map<string, ImportedActorCandidate>();
  for (const record of namedUniqueActors(journal.listActors(predecessorRunId), logger)) {
    const name = record.name!;
    const candidate = await buildActorCandidate({
      actor: record,
      journal,
      ...(logger === undefined ? {} : { logger }),
      nodes,
      predecessorRunId,
      ...(transcripts === undefined ? {} : { transcripts }),
    });
    if (candidate !== undefined) actors.set(name, candidate);
  }

  return {
    ok: true,
    cache: { actors, world: buildWorldQueues(nodes) },
    resumedFrom: predecessorRunId,
  };
}

/**
 * In the frontmatter, an actor name **can be a candidate** if: non-empty ∧ the name is unique within this run.
 *
 * Anonymous names are not accepted (the name is the cache ID key; without a name there are no comparable coordinates); duplicate names are **also not accepted** —
 * the engine's `DuplicateActorName` is added at runtime. It does not change the journal, where duplicate name rows can really exist,
 * and a "name-based candidate" from such frontmatter is a guess. Choosing one is better than choosing none: the cost is that these two actors all
 * start a new run, while choosing wrong costs treating another actor's session prefix as this actor's.
 */
function namedUniqueActors(records: ActorRecord[], logger?: Logger): ActorRecord[] {
  const byName = new Map<string, ActorRecord[]>();
  for (const record of records) {
    const name = record.name;
    if (name === undefined || name === "") continue;
    const bucket = byName.get(name);
    if (bucket === undefined) byName.set(name, [record]);
    else bucket.push(record);
  }
  const unique: ActorRecord[] = [];
  for (const [name, bucket] of byName) {
    if (bucket.length === 1) {
      unique.push(bucket[0]!);
      continue;
    }
    logger?.warn?.("Dynamic workflow amend: duplicate actor name in predecessor, skipped", {
      actorName: name,
      count: bucket.length,
      event: "dynamic_workflow.amend.duplicate_actor_name",
      module: "bootstrap.app",
    });
  }
  return unique;
}

/**
 * A candidate actor can be imported if frontmatter + source are both present. If any line is missing, return `undefined` (the actor starts a whole new run).
 *
 * **Degrade, don't fail** is the general principle (in contrast to the gate's "totally rejected"): missing frontmatter, missing persona, no meeting on the chain,
 * or a cleaned-up source session all just mean "this actor has no cache" — journal has no cache line that lies.
 * The only thing totally rejected is unreliable boundary accounting, because it would allow a **received** candidate to be set in the wrong place.
 */
async function buildActorCandidate(input: {
  actor: ActorRecord;
  journal: ImportedCacheJournalReader;
  logger?: Logger;
  nodes: NodeRecord[];
  predecessorRunId: string;
  transcripts?: ActorTranscriptStore;
}): Promise<ImportedActorCandidate | undefined> {
  const { actor, journal, logger, nodes, predecessorRunId, transcripts } = input;
  const name = actor.name!;

  // persona The engine is there createActor The time is synchronized with the freezing identity, so normal must be present; the absence may only be by the external force
  // The time of operation is less than the time of no object persona
  // consistency — leave the candidate instead of taking `{}` top.
  if (actor.persona === undefined) return undefined;

  const entries = completedAskPrefix(nodes, actor);
  if (entries.length === 0) return undefined;

  const source = resolveTranscriptSource({
    actorName: name,
    journal,
    startRunId: predecessorRunId,
  });
  if (source === undefined) {
    // No ancestors in the chain had it actor Meeting (not ever built, or the meeting has been cleaned)
    // No judgment, no translation, no follow-up — down to new actor.
    logger?.info?.("Dynamic workflow amend: no transcript source for actor, import dropped", {
      actorName: name,
      event: "dynamic_workflow.amend.transcript_source_missing",
      module: "bootstrap.app",
      runId: predecessorRunId,
    });
    return undefined;
  }

  const boundary = entries[entries.length - 1]!.messageBoundary;
  if (
    transcripts !== undefined &&
    !(await honorsBoundary(transcripts, source.sessionId, boundary))
  ) {
    logger?.warn?.(
      "Dynamic workflow amend: transcript source shorter than boundary, import dropped",
      {
        actorName: name,
        event: "dynamic_workflow.amend.transcript_source_short",
        messageBoundary: boundary,
        module: "bootstrap.app",
        sessionId: source.sessionId,
      },
    );
    return undefined;
  }

  return {
    persona: actor.persona,
    entries,
    transcriptSourceSessionId: source.sessionId,
    ...(source.resolvedModel === undefined ? {} : { resolvedModel: source.resolvedModel }),
  };
}

/**
 * to be actor of**The longest completed ask The Preview**(by actorSeq 0..k and continuously).
 *
 * The first is not in the completed Three types of death stops, three types of law stops: failure, collapse running), The number is empty.
 * Failed ask to the new run **No binding**(The model is random, and it is often modified to pass through a failure), so it itself
 * Not imported; but jumping it to import the post article will be
 * trafficking the following article — the question that was jumped over
 * that round remains in the source session translation,
 * The cache says it did not happen. stops at the first non completed It is the only self-reading method.
 */
function completedAskPrefix(nodes: NodeRecord[], actor: ActorRecord): ImportedAskEntry[] {
  const bySeq = new Map<number, NodeRecord>();
  for (const node of nodes) {
    if (node.kind !== "ask") continue;
    if (node.actorSiteId !== actor.siteId || node.actorOrdinal !== actor.ordinal) continue;
    if (node.actorSeq === undefined) continue;
    bySeq.set(node.actorSeq, node);
  }

  const entries: ImportedAskEntry[] = [];
  for (let seq = 0; ; seq++) {
    const node = bySeq.get(seq);
    if (node === undefined || node.status !== "completed") break;
    // The border must be present: the door 3 It has been closed to the whole front drive, so here is not an optimistic reading but an unchanged fulfillment.
    const entry: ImportedAskEntry = {
      inputHash: node.inputHash,
      result: node.result,
      messageBoundary: node.messageBoundary!,
    };
    if (node.stats !== undefined) entry.stats = node.stats;
    entries.push(entry);
  }
  return entries;
}

/**
 * along the `resumed_from` The chain back**Last one**holding the name actor The ancestor of the session run.
 *
 * Why do we need a chain: run B in some actor Full hit, cache ⇒ B He has never created a meeting (inertity created), so
 * B→C The amendment must continue actor The translation only exists A. count The boundary cross the front sheet is copied unchanged, so any on the chain
 * ♪ Hold the session ♪ B copied limit values are available directly —
 * this is the basis for the chain reform.
 *
 * `resolvedModel` From Session**The same line**: pin The meaning is “do not change the model when continuing this translation”, take from the other line
 * It is a promise for a part that does not belong to its translation.
 *
 * The Defence ( seen)It is pure defence: supersede It is only to indicate that has ended earlier run, It cannot be built, but this while if true
 * Data damage is a dead cycle, and the cost of defense is a Set.
 */
function resolveTranscriptSource(input: {
  actorName: string;
  journal: ImportedCacheJournalReader;
  startRunId: string;
}): { sessionId: string; resolvedModel?: string } | undefined {
  const { actorName, journal, startRunId } = input;
  const seen = new Set<string>();
  let runId: string | undefined = startRunId;

  while (runId !== undefined && !seen.has(runId)) {
    seen.add(runId);
    const matches = journal.listActors(runId).filter((actor) => actor.name === actorName);
    // 0 = This generation does not have this actor (The chain is broken to the name;>1 = The name of the meeting, according to the name, is the name of the session.
    // Both are here instead of going back: the previous generation’s session is not**This section**The source of transfer.
    if (matches.length !== 1) return undefined;
    const actor = matches[0]!;
    if (actor.sessionId !== undefined) {
      return {
        sessionId: actor.sessionId,
        ...(actor.resolvedModel === undefined ? {} : { resolvedModel: actor.resolvedModel }),
      };
    }
    runId = journal.getRun(runId)?.resumedFrom;
  }
  return undefined;
}

/**
 * Whether the boundary is actually satisfied by the source session (source session boundary ≥ the boundary).
 *
 * This check connects the driver's **loud failure** semantics with the build-time **degrade** semantics: the driver's
 * `seedActorTranscript` on a short session throws `DriverError` (corruption, see class 3); at build time, missing transfer degrades to a whole new run. Both are correct, but the domains differ — for **predictable** missing material (session cleaned / cut off)
 * the candidate must be dismissed during build time, whereas a driver-side fault then degrades into the bottom of the real state where it shouldn't happen.
 *
 * Read failure (session does not exist, etc.) is also handled as "no fulfillment": builders are not responsible for the error classification stored in the session, and any
 * source that cannot be read is unavailable.
 */
async function honorsBoundary(
  transcripts: ActorTranscriptStore,
  sessionId: string,
  boundary: number,
): Promise<boolean> {
  try {
    const messages = await transcripts.messages({ sessionID: sessionId as SessionId });
    return messages.length >= boundary;
  } catch {
    return false;
  }
}

/**
 * world Content of the nodes:`inputHash` → by journal The recording of the recording line (the n The next appearance n The article).
 *
 * Use the key directly**The front record inputHash**, Not counted: the engine `{op,args}` The Hathaway ( engine.ts of
 * worldRead)That’s the value that’s written in this column. Recalculating is like copying a Hashi contract here, and once it’s drifting
 * On the surface is “cache unnamed.”
 *
 * Only receiving completed: The Failed World Read Re-Execution (Failed to New) run without any obligation, running Not to say more.
 * world-run and world-read the table — introduction world-run is **safety
 * characteristics** instead of optimization: repair continuation is never
 * silent
 * Replaced once journal The effect (setting the script run twice).
 */
function buildWorldQueues(nodes: NodeRecord[]): ReadonlyMap<string, ImportedWorldEntry[]> {
  const world = new Map<string, ImportedWorldEntry[]>();
  for (const node of nodes) {
    if (node.kind !== "world-read" && node.kind !== "world-run") continue;
    if (node.status !== "completed") continue;
    const queue = world.get(node.inputHash);
    const entry: ImportedWorldEntry = {
      inputHash: node.inputHash,
      kind: node.kind,
      result: node.result,
    };
    if (queue === undefined) world.set(node.inputHash, [entry]);
    else queue.push(entry);
  }
  return world;
}

/**
 * resume-side entry: rebuild the run import cache. **Any failure only degrades; resume is never rejected**.
 *
 * Shares the same {@link buildImportedCache} as the submission side — this is not reuse for its own sake but a correctness precondition: the amended run's
 * journal is included only on the "already-applied prefix"; unconsumed imports are repaired by this rebuild; if the two sides compute different tables,
 * then "rebuilding" becomes "another build".
 *
 * Three reasons make "rebuild failure" different from "build failure at submission":
 *   - The amended run already exists; rejecting resume is like turning a running run into a permanently dead run;
 *   - The consumption fate in the run's journal is **authoritative**; replay does not need this table — the run's self-consistency does not depend on it;
 *   - Unconsumed imports just re-execute; the result is correct, only spending tokens that could have been saved.
 *
 * There are three reasons not to distinguish: in resume terms, `run_not_found` (frontmatter was cleaned) and
 * `missing_boundaries` are the same thing — "this time there is no cache available." journal is therefore a **continuation
 * dependency, but just an accelerator, of the amended run**: it is not an error; it is info that is easy to explain later.
 */
export async function rebuildImportedCacheForResume(
  deps: AmendImportDeps,
  /** being resume The amendment run with it `resumed_from`(The calling party has confirmed that the latter is present). */
  run: { runId: string; predecessorRunId: string },
): Promise<ImportedRunCache | undefined> {
  const { predecessorRunId, runId } = run;
  const built = await buildImportedCache(deps, predecessorRunId);
  if (built.ok) return built.cache;
  deps.logger?.info?.("Dynamic workflow amend cache rebuild skipped; resuming without it", {
    event: "dynamic_workflow.amend.rebuild_skipped",
    module: "bootstrap.app",
    reason: built.reason,
    resumedFrom: predecessorRunId,
    runId,
  });
  return undefined;
}
