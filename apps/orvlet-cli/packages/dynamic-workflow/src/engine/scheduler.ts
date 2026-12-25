/**
 * ask refactor: split "FIFO per actor + hold rules + upper limit + ask settlement" out of the engine body,
 * keeping both files focused and readable (and staying under the per-file line limit). {@link SchedulerHost} injects the
 * dependencies (driver, caps, dispatch count, run-level failure); the scheduler handles only the ask lifecycle, not the run lifecycle.
 *
 * For key rules see the description at the top of engine.ts: the short path in fate, the actorSeq access order, replay of hold rules and sequence actors.
 *
 * Internal types and SchedulerHost are in scheduler-types.ts; submit / turn upward rewards are handled in scheduler-submit.ts
 * (separated because the oxlint max-lines limit is 400, and SchedulerHost's export path is unchanged, so the import path is unchanged).
 */

import { inputHash } from "./hash.js";
import { importedAskRecord, type ImportedActorState } from "./imported-cache.js";
import { defer, type Actor, type AskNode, type Deferred, type SchedulerHost } from "./scheduler-types.js";
import { handleSubmitAttempted, handleTurnEnded, type SubmitSeam } from "./scheduler-submit.js";
import type {
  ActorId,
  ActorRef,
  AskMessage,
  AskSpec,
  AskStats,
  InstanceRef,
  JournalStorePort,
  NodeRecord,
  PersonaSpec,
  SessionRef,
} from "./types.js";
import {
  INSTRUCTIONS_HEAD_MAX_CHARS,
  NUDGE_ATTEMPTS,
  refToString,
  REPAIR_ATTEMPTS,
  WorkflowError,
} from "./types.js";

export type { SchedulerHost } from "./scheduler-types.js";

export class AskScheduler {
  private readonly actors = new Map<ActorId, Actor>();
  private readonly actorOrder: Actor[] = [];
  private readonly liveNodes = new Map<string, AskNode>();
  private activeAsks = 0;

  /** The free functions in scheduler-submit.ts check live nodes and act on the result (see {@link SubmitSeam}). */
  private readonly submitSeam: SubmitSeam;

  constructor(private readonly host: SchedulerHost) {
    this.submitSeam = {
      host,
      liveNode: (instance) => this.liveNodes.get(refToString(instance)),
      settleOk: (node, artifact) => this.settleOk(node, artifact),
      settleFailed: (node, error) => this.settleFailed(node, error),
    };
  }

  private get journal(): JournalStorePort {
    return this.host.driver.journal;
  }

  hasActor(id: ActorId): boolean {
    return this.actors.has(id);
  }

  /**
   * Registers one actor (creates a site × count). `imported` is an amend-resume imported candidate: the engine has already
   * validated createActor's name + normalized persona compatibility, so the scheduler only consumes it.
   */
  registerActor(
    ref: ActorRef,
    id: ActorId,
    name: string | undefined,
    persona: PersonaSpec,
    imported?: ImportedActorState,
  ): Actor {
    const recordedCount = this.journal
      .listNodes(this.host.runId)
      .filter((n) => n.kind === "ask" && n.actorSiteId === ref.siteId && n.actorOrdinal === ref.ordinal).length;
    const actor: Actor = {
      ref,
      id,
      persona,
      name,
      recordedCount,
      nextAdmitSeq: 0,
      pendingRecorded: new Map(),
      pendingLive: [],
      liveQueue: [],
      ...(imported === undefined ? {} : { imported }),
    };
    // must not pre-assign actor.session/sessionPromise from the sessionId recorded in the journal:
    // after ensureSession, resume skips driver.createActorSession. But the production driver's session table
    // is filled in **only** by createActorSession, and startAsk checks the table session — so on resume each re-issued
    // Both asks failed with "Unknown Session". Pure replay (0) and fake driver (`startAsk` not checked) all revealed
    // request is not so for all drivers (the production driver is a pure function of (runId, actorRef), so when suspended
    // it retrieves the same id); the journal's dwf_actor.session_id is a record, not an authority, so there is no
    // journal shortcut for Session — every first send calls driver.createActorSession (see ensureSession).
    this.actors.set(id, actor);
    this.actorOrder.push(actor);
    return actor;
  }

  /** Accepts one ask: the short path to the end of its lifecycle (hold rules), sent live whether running in fate or out of fate. */
  admitAsk(siteId: string, actorId: ActorId, instructions: string, spec: AskSpec): Promise<unknown> {
    const actor = this.actors.get(actorId)!;
    const ordinal = this.host.nextOrdinal(siteId);
    const instance: InstanceRef = { siteId, ordinal };
    const hash = inputHash(instructions);
    const deferred = defer<unknown>();

    const recorded = this.journal.getNode(this.host.runId, siteId, ordinal);
    if (recorded !== undefined) {
      // Defensive test of inputHash — an inconsistency means purity is broken and the run fails loudly.
      if (recorded.inputHash !== hash) {
        const err = hashMismatch(instance, recorded.inputHash, hash);
        this.host.failRun(err);
        return Promise.reject(err);
      }
      const seq = recorded.actorSeq ?? 0;
      if (recorded.status === "running") {
        // Reduced on execution: re-issue live according to the recorded actorSeq position (hold rules guarantee its access order).
        actor.pendingRecorded.set(seq, () => {
          actor.imported?.reconcileRecorded(seq, recorded.inputHash, this.host.wasLiveBeforeResume(instance));
          this.admitLive(instance, actor, seq, instructions, hash, spec, deferred);
        });
      } else {
        // completed / failed: short-circuit path, no driver to invoke.
        actor.pendingRecorded.set(seq, () => {
          actor.imported?.reconcileRecorded(seq, recorded.inputHash, this.host.wasLiveBeforeResume(instance));
          this.releaseCachedAsk(instance, recorded, deferred);
        });
      }
      this.drainAdmission(actor);
      return deferred.promise;
    }

    // Undispatched (fresh): registered to pendingLive; new nodes are allocated and dispatched on arrival, ordered by actorSeq.
    // Dispatched to seq: it can then enter the cache (`amend-resume`); the result is cached as settled, not live.
    actor.pendingLive.push(() => {
      const seq = actor.nextAdmitSeq++;
      if (this.tryImportedSettle(instance, actor, seq, hash, deferred)) return;
      this.admitLive(instance, actor, seq, instructions, hash, spec, deferred);
    });
    this.drainAdmission(actor);
    this.pumpAll();
    return deferred.promise;
  }

  /** Give one ask as live Node access: building node, access is down running recording, entering and recording events. */
  private admitLive(
    instance: InstanceRef,
    actor: Actor,
    seq: number,
    instructions: string,
    hash: string,
    spec: AskSpec,
    deferred: Deferred<unknown>,
  ): void {
    const node: AskNode = {
      instance,
      actor,
      actorSeq: seq,
      instructions,
      hash,
      spec,
      deferred,
      repairsRemaining: REPAIR_ATTEMPTS,
      nudgesRemaining: NUDGE_ATTEMPTS,
      settled: false,
      dispatched: false,
    };
    this.liveNodes.set(refToString(instance), node);
    // Access is down running (carrying actorSeq + inputHash): Collapse in the execution nodes resume can be re-sended according to this.
    this.journal.putNode({
      runId: this.host.runId,
      siteId: instance.siteId,
      ordinal: instance.ordinal,
      kind: "ask",
      actorSiteId: actor.ref.siteId,
      actorOrdinal: actor.ref.ordinal,
      actorSeq: seq,
      inputHash: hash,
      status: "running",
    });
    actor.liveQueue.push(node);
    // The order begins with the birth incident: here instructions or
    // The original author — driver the quality / schema the end startAsk
    // it is added, so the summary does not mix the engine.
    const instructionsHead = headOfInstructions(instructions);
    this.host.record({
      type: "node-queued",
      instance,
      kind: "ask",
      actor: actor.ref,
      actorSeq: seq,
      ...(instructionsHead === undefined ? {} : { instructionsHead }),
    });
    // to turn live **No**Off import cache. Used to close here: either ask live
    // It’s considered workspace that could be rewritten. It’s a clock
    // instead of dependency — the same Promise.all after the first unfortunate
    // Brothers ask They were all sentenced to failure, and there was no dependence between them 50 The road is lost 6 in the fate, 5 The road out
    // Lost the only one 1 Now the door is closed**The first writing**: driver Sub-agent reports when the rewrite tool is coming to be implemented
    // askMutating, or one world.run live Execution; the world before this is the same as the world left before, and is established in the cache life.
  }

  /**
   * fresh ask Ask for an entry in the cache ( amend-resume). The fate is **cached settle** and return true
   * (The caller no longer live); Dispute and judgment are all in account {@link ImportedActorState}.
   *
   * Write a line **true** dwf_node, only to `node-settled cached:true` —
   * and replay in life
   * {@link releaseCachedAsk} The same way: not out node-queued / node-dispatched,
   * not in liveQueue, No session, no take `actor.current`.
   */
  private tryImportedSettle(
    instance: InstanceRef,
    actor: Actor,
    seq: number,
    hash: string,
    deferred: Deferred<unknown>,
  ): boolean {
    // Cache is closed ⇒ Just put it**pure** ask (The front record toolCalls === 0): It relies only on command and transposition prefix, and workspace
    // No matter, so the answer to the old world is the same for the new
    // world; the articles with the tools are even translated to the hash
    // live — it has read
    // Workspace may have been rewritten live The one ask Let it be actor Differences (translated from here to here), the previously consumed sheet remains the seed
    // The basis of the border.
    const entry = this.host.importCacheClosed()
      ? actor.imported?.takeIfPure(seq, hash)
      : actor.imported?.take(seq, hash);
    if (entry === undefined) return false;
    this.journal.putNode(importedAskRecord(this.host.runId, instance, actor.ref, seq, hash, entry));
    this.host.record({ type: "node-settled", instance, outcome: "ok", cached: true });
    deferred.resolve(entry.result);
    return true;
  }

  // ——————————————————————————————— Submit and turn completion ———————————————————————————————

  /** submit_result Arrival: The method scheduler-submit.ts of handleSubmitAttempted. */
  submitAttempted(instance: InstanceRef, payload: unknown): void {
    handleSubmitAttempted(this.submitSeam, instance, payload);
  }

  /** turn The end (no submit): Method is scheduler-submit.ts of handleTurnEnded. */
  turnEnded(instance: InstanceRef, finalText: string): void {
    handleTurnEnded(this.submitSeam, instance, finalText);
  }

  noteStats(instance: InstanceRef, stats: AskStats): void {
    const node = this.liveNodes.get(refToString(instance));
    if (node !== undefined) {
      node.lastStats = stats;
      return;
    }
    // The nodes are gone liveNodes — typed-accept the leading path: submit
    // stoped turn and in settle time is true, and time is true
    // actor The quantity is turn After the analysis ( submit After that, I know, stats It is only after the reimbursement. reimbursements have been paid
    // journal Record: Added only/covered stats, retain status/result/actorSeq/inputHash/error/kind/actor The identity.
    // We are doing our best; the budget is reduced engine.askStats (Only supplement here journal and integrity).
    const recorded = this.journal.getNode(this.host.runId, instance.siteId, instance.ordinal);
    if (recorded === undefined) return;
    this.journal.putNode({ ...recorded, stats });
  }

  failed(instance: InstanceRef, error: WorkflowError): void {
    const node = this.liveNodes.get(refToString(instance));
    if (node === undefined || node.settled) return;
    this.settleFailed(node, error);
  }

  /** Is the instance still flying (accessed, unfinished) live ask — limit
   * flow observation events are only meaningful for such nodes. */
  isLive(instance: InstanceRef): boolean {
    const node = this.liveNodes.get(refToString(instance));
    return node !== undefined && !node.settled;
  }

  /** in flight ask The valid name of the affiliate agent (not used in the closing event); not flying undefined. */
  liveActorName(instance: InstanceRef): string | undefined {
    const node = this.liveNodes.get(refToString(instance));
    return node === undefined || node.settled ? undefined : node.actor.persona.name;
  }

  /** Stop all flying ask: run cancel/Use when failing. emitCancelled Replacement in real time node-settled(cancelled). */
  abortInFlight(error: WorkflowError, emitCancelled: boolean): void {
    for (const node of this.liveNodes.values()) {
      if (node.settled) continue;
      node.settled = true;
      if (node.dispatched) this.host.driver.cancelAsk(node.instance);
      if (emitCancelled) {
        this.host.record({ type: "node-settled", instance: node.instance, outcome: "cancelled" });
      }
      node.deferred.reject(error);
    }
    this.liveNodes.clear();
    this.activeAsks = 0;
  }

  // ——————————————————————————————— Internal: admission ———————————————————————————————

  private drainAdmission(actor: Actor): void {
    let progressed = true;
    while (progressed) {
      progressed = false;
      const release = actor.pendingRecorded.get(actor.nextAdmitSeq);
      if (release !== undefined) {
        actor.pendingRecorded.delete(actor.nextAdmitSeq);
        actor.nextAdmitSeq++;
        release();
        progressed = true;
        continue;
      }
      if (actor.nextAdmitSeq >= actor.recordedCount && actor.pendingLive.length > 0) {
        const admit = actor.pendingLive.shift()!;
        admit();
        progressed = true;
      }
    }
    this.pumpActor(actor);
  }

  /**
   * A recorded ask is released in the journal's first-life **settle order**. The hold rule fixes the
   * admission order within one actor; the completion order across actors needs this gate, because
   * every journal call a fan-out branch makes after an `await` is numbered by it (replay-order.ts).
   */
  private releaseCachedAsk(instance: InstanceRef, recorded: NodeRecord, deferred: Deferred<unknown>): void {
    this.host.holdForReplay(instance, () => this.settleCachedAsk(instance, recorded, deferred));
  }

  private settleCachedAsk(instance: InstanceRef, recorded: NodeRecord, deferred: Deferred<unknown>): void {
    if (recorded.status === "completed") {
      this.host.record({ type: "node-settled", instance, outcome: "ok", cached: true });
      deferred.resolve(recorded.result);
    } else {
      // The recorded failure must be short and recovered: the script may have been try/catch by it and according to this branch, replay Must be re-installed rejection.
      this.host.record({ type: "node-settled", instance, outcome: "failed", cached: true, error: recorded.error });
      deferred.reject(WorkflowError.fromJSON(recorded.error!));
    }
  }

  private pumpAll(): void {
    for (const actor of this.actorOrder) this.pumpActor(actor);
  }

  private pumpActor(actor: Actor): void {
    if (this.host.isRunSettled()) return;
    if (actor.current !== undefined) return;
    if (actor.liveQueue.length === 0) return;
    if (this.activeAsks >= this.host.caps.maxConcurrency) return;
    const node = actor.liveQueue.shift()!;
    actor.current = node;
    this.activeAsks++;
    void this.dispatch(node);
  }

  private async dispatch(node: AskNode): Promise<void> {
    let session: SessionRef;
    try {
      session = await this.ensureSession(node.actor);
    } catch (cause) {
      if (this.host.isRunSettled() || node.settled) return;
      // the cause The text is brought into message: WorkflowError.toJSON Only falling code/message, cause Not to enter journal also
      // No logs, so we create actor Session Failed” GUI / journal It is a black box that is undiagnosed
      // (The bottom line is actually session_task_link of FOREIGN KEY constraint failed).
      this.settleFailed(
        node,
        new WorkflowError(
          "DriverError",
          `Failed to create the subagent session: ${describeCause(cause)}`,
          { cause },
        ),
      );
      return;
    }
    if (this.host.isRunSettled() || node.settled) return;
    // node-dispatched Once the session is ready. Process level and door open
    // Not here: It is**Model Request**Access and Living driver below runtime deps R: The controller only keeps
    // per-run of ask level above.
    this.host.record({ type: "node-dispatched", instance: node.instance });
    node.dispatched = true;
    const message: AskMessage = {
      instructions: node.instructions,
      typed: node.spec.typed,
      schema: node.spec.schema,
    };
    this.host.driver.startAsk(session, node.instance, message);
  }

  private ensureSession(actor: Actor): Promise<SessionRef> {
    if (actor.sessionPromise !== undefined) return actor.sessionPromise;
    // The seed is known only to the difference point (operation time found),
    // so it must be delivered here, by the engine side driver — the engine
    // holds
    // the importation, driver Hold Session store, This signature is the smallest combination of the two.
    const seed = actor.imported?.seed();
    const promise = this.host.driver.createActorSession(actor.ref, actor.persona, seed).then((session) => {
      actor.session = session;
      // resolvedModel from the host side runtime The factory is createActorSession **within**Writing it (it knows it)
      // "lite" Which model is there.) putActor It is a replacement of the entire record, so this writing must read the value that was just written back
      // Take it away, otherwise it will be removed here — audit of archive
      // analysis and resume the basis is lost.
      const written = this.journal.getActor(this.host.runId, actor.ref.siteId, actor.ref.ordinal);
      const resolvedModel = written?.resolvedModel;
      this.journal.putActor({
        runId: this.host.runId,
        siteId: actor.ref.siteId,
        ordinal: actor.ref.ordinal,
        name: actor.name,
        persona: actor.persona,
        sessionId: session.id,
        resolvedModel,
        // The isolated actor's worktree is written by the driver too; keep it.
        ...(written?.worktree === undefined ? {} : { worktree: written.worktree }),
      });
      return session;
    });
    actor.sessionPromise = promise;
    return promise;
  }

  // ——————————————————————————————— Internal: settlement ———————————————————————————————

  private settleOk(node: AskNode, artifact: unknown): void {
    if (node.settled) return;
    node.settled = true;
    this.journal.putNode(this.nodeRecordFor(node, { status: "completed", result: artifact }));
    this.host.record({ type: "node-settled", instance: node.instance, outcome: "ok" });
    this.finishLiveNode(node);
    node.deferred.resolve(artifact);
  }

  private settleFailed(node: AskNode, error: WorkflowError): void {
    if (node.settled) return;
    node.settled = true;
    // The failure must fall journal (covered access time running): Failure is"Finished", The script may have noticed that rejection
    // And according to this branch, replay it must be recovered — journal
    // failure is the hard requirement of correctness to restore, not optional.
    this.journal.putNode(this.nodeRecordFor(node, { status: "failed", error: error.toJSON() }));
    this.host.record({ type: "node-settled", instance: node.instance, outcome: "failed", error: error.toJSON() });
    this.finishLiveNode(node);
    // The nod failure only reject to be ask, Not failing all run (The script can try/catch).
    node.deferred.reject(error);
  }

  private finishLiveNode(node: AskNode): void {
    this.liveNodes.delete(refToString(node.instance));
    if (node.actor.current === node) {
      node.actor.current = undefined;
      this.activeAsks--;
    }
    this.pumpAll();
  }

  private nodeRecordFor(
    node: AskNode,
    outcome: { status: "completed"; result: unknown } | { status: "failed"; error: NodeRecord["error"] },
  ): NodeRecord {
    const record: NodeRecord = {
      runId: this.host.runId,
      siteId: node.instance.siteId,
      ordinal: node.instance.ordinal,
      kind: "ask",
      actorSiteId: node.actor.ref.siteId,
      actorOrdinal: node.actor.ref.ordinal,
      actorSeq: node.actorSeq,
      inputHash: node.hash,
      status: outcome.status,
    };
    if (outcome.status === "completed") record.result = outcome.result;
    else record.error = outcome.error;
    if (node.lastStats !== undefined) record.stats = node.lastStats;
    return record;
  }
}

/** Replay the fate but inputHash unconformity — the purity contract was
 * destroyed run a loud failure. */
export function hashMismatch(instance: InstanceRef, expected: string, got: string): WorkflowError {
  return new WorkflowError(
    "InputHashMismatch",
    `Replay hit at ${refToString(instance)} but inputHash differs (expected ${expected}, got ` +
      `${got}): the script is not deterministic, so the journal cannot be replayed.`,
    // Structured mismatch and ScriptHashMismatch Co-ordination: Two hashes are unconformed mistakes in sharing the same field,
    // No need to read more message The text of Tencent Hash.
    { mismatch: { expected, got } },
  );
}

/** cause → A line of text ( Error take message, The rest String(); The place is empty). */
function describeCause(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : String(cause);
  const trimmed = text.trim();
  if (trimmed.length === 0) return "unknown error";
  return trimmed.length > 300 ? `${trimmed.slice(0, 300)}…` : trimmed;
}

/**
   * Head of instructions (capped at {@link INSTRUCTIONS_HEAD_MAX_CHARS} characters, trimmed).
   * Returns undefined for empty instructions so missing keys indicate unprovided instructions.
   */
function headOfInstructions(instructions: string): string | undefined {
  const trimmed = instructions.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length <= INSTRUCTIONS_HEAD_MAX_CHARS
    ? trimmed
    : trimmed.slice(0, INSTRUCTIONS_HEAD_MAX_CHARS);
}
