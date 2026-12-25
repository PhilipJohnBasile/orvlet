// ============================================================
// AgentRuntime-backed WorkflowDriver (Boundary B)
// ============================================================
// Implements the dynamic-workflow engine core's low-level side-effect port WorkflowDriver on top of the real Orvlet AgentRuntime:
// for each actor a **persistent** child runtime (which reuses the messageHistory accumulated by executeTurn), asked once per
// executeTurn; the typed ask result is bridged back to the engine through the session-level WorkflowSubmitPort.
//
// The other two halves of Boundary B —`executeWorldRead` and `executeArtifactPublish`— live separately
// workflow-world-read.ts and workflow-artifact-publish.ts are only referenced here; neither is included in this document
// Common status (does not touch session, turn, or submit bridge connections), so after separation this file retains only "session and turn arrangement."
// This thing.
//
// Three timelines (core unchanged in this document):
//   1. accept: model calls submit_result → handler is blocked in port.respond → this driver reports
//      askSubmitAttempted → engine check passes → respondToSubmit(accept) → deferred released with {accept:true}
//      → handler returns to Success (turnControl stopped the turn) → executeTurn resolves → only askStats is reported (no more reports
//      askTurnEnded, because the ask should already be settled by the engine).
//   2. reject (internal repair in the same turn): respondToSubmit(reject, violations) → deferred released with
//      {accept:false, violations} → handler gets error → error tool_result (no turnControl) → the same turn continues
//      → Re-tests of the model → Again once respond → Again once deferred. repair The engine changes when the budget expires cancelAsk.
//   3. nudge (turn The end is not submitted): executeTurn resolve and not accept → Reported askTurnEnded → The engine decides nudge
//      → respondToSubmit(nudge)(at this time**none** parked deferred, turn finished)→ in the same permanent runtime Started up
//      once**all new** executeTurn (nudge the tip).
//
// Three Values→Second value judgment shooting (engine) SubmitVerdict Three values; contracts WorkflowSubmitPort The second value:
//   accept → {accept:true}; reject → {accept:false, violations}(Violation 1:1 The shooting; nudge → none deferred,
//   start new turn. see respondToSubmit.
//
// Article 4 (upgrade questions) and above 3 articles**The same level**:
//   4. escalate: Models calls escalate → handler blocked in escalatePort → driver The casting qid, stoped deferred,
//      Register the problem into the upgrade registration and send the double track escalation-raised (journal + emit)→ the main agent through run
//      service of resolveQuestion checking tables → driver.respondToEscalation Released deferred and send
//      escalation-resolved → Results of the tool = Answer text → actor The rotating continues, ask as usual settle.
//      The engine is at the core**Zero perception**: Upgrades occur driver Execution ask within the border (and repair/nudge at the same level as the turn),
//      Not to write dwf_node the escape class is cancelAsk — it is
//      accompanied by the upgrade deferred rejected together.
//
// amend-resume Added two items to this document driver Private, both of them only
// It is about the session transfer, so the mechanism lives in workflow-actor-transcript.ts, There is only a set of works (three set of works)
// workflow-driver-transcript.ts):
//   - **ask Border Accounting**: A single exchange (including repair / nudge The Round and submit After the end of the report, take it actor
//     I’m sorry, session, but I’ve got a message note in this ask of journal
//     every one ask it is written — any of run it is all modified in the future
//     the potential advance.
//   - **Closed transfer**: `createActorSession` Take the seed before the source meeting N A message is copied into the newly shaped session and rehydrated.

import type {
  SessionId,
  SubmitResultRequest,
  SubmitVerdict as ContractsSubmitVerdict,
  WorkflowEscalatePort,
  WorkflowSubmitPort,
} from "@orvlet/contracts";
import type { TurnResult } from "@orvlet/core";
import {
  GENERIC_SUBMIT_PROFILE,
  refToString,
  WorkflowError,
  type ActorRef,
  type ActorSessionSeed,
  type ArtifactPublishRequest,
  type ArtifactVersionRecord,
  type AskMessage,
  type InstanceRef,
  type JournalStorePort,
  type PersonaSpec,
  type RunEvent,
  type SessionRef,
  type SubmitVerdict as EngineSubmitVerdict,
  type WorkflowDriver,
  type WorkflowReportSink,
  type WorldReadOp,
} from "@orvlet/dynamic-workflow";
import { executeArtifactPublish } from "./workflow-artifact-publish.js";
import { qualityEpilogue } from "./workflow-ask-epilogue.js";
import { ensureSubmitProfileFits } from "./workflow-driver-submit-profile.js";
import { actorWebFetchReceipts, executeWorldRead } from "./workflow-world-read.js";
import {
  createActorModelActivity,
  createRunStallClock,
  type RunStallClock,
} from "./workflow-driver-concurrency.js";
import { handleModelTurnFailure, type ModelFailureHost } from "./workflow-driver-model-failure.js";
import { executeActorTurn } from "./workflow-driver-memory.js";
import {
  makeSessionEscalatePort,
  respondToParkedEscalation,
  withdrawSessionEscalations,
  type EscalationHost,
} from "./workflow-driver-escalation.js";
import {
  NUDGE_PROMPT,
  TYPED_TOOL_EPILOGUE,
  defer,
  effectiveActorName,
  isTurnCancelled,
  mapViolations,
  mintActorSessionId,
  rejectWith,
  reportTurnObservations,
  schemaEpilogue,
  toWorkflowError,
} from "./workflow-driver-helpers.js";
import {
  countSessionTranscript,
  journalAskMessageBoundary,
  seedActorSession,
} from "./workflow-driver-transcript.js";
import type { AgentRuntimeWorkflowDriverDeps, SessionState } from "./workflow-driver-types.js";

/**
 * WorkflowDriver The real realization. building {@link createAgentRuntimeWorkflowDriver}(connected deps, filling back sink).
 */
class AgentRuntimeWorkflowDriver implements WorkflowDriver {
  readonly journal: JournalStorePort;
  readonly emit: (event: RunEvent) => void;

  private readonly sink: WorkflowReportSink;
  private readonly deps: AgentRuntimeWorkflowDriverDeps;
  private readonly sessions = new Map<string, SessionState>();
  /** Actor session id → actor name of this run, for `web.fetchReceipts()` after the actor ends. */
  private readonly actorNames = new Map<string, string>();
  /** refToString(instance) → The session to which it belongs, respondToSubmit / cancelAsk to re-check. */
  private readonly instanceToSession = new Map<string, SessionState>();
  /** qid → Suspend its session for respondToEscalation Reviews ( and instanceToSession of the people). */
  private readonly qidToSession = new Map<string, SessionState>();
  /** per-run Single upgrade number; qid Part 2 and runId Together to be untouched id. */
  private escalationSeq = 0;
  /** dispose The waiting door (the engine contract is right once, but the door here is cheaper and more stable). */
  private disposed = false;
  /** this run to the governor cap Changes in subscription ( run A class once, dispose Time to withdraw). */
  private readonly concurrencyUnsubscribe?: () => void;
  /**
   * Upgrade to the bridge ( workflow-driver-escalation.ts)The host page: two tables shared by reference, serial number and record
   * Back to this category — private status is not revealed, and the bridge
   * connection function does not need to know the form of the class.
   */
  private readonly escalationHost: EscalationHost;
  /** The model failed to accept ( workflow-driver-model-failure.ts)The host side: the same set of ideas shared according to quotes. */
  private readonly modelFailureHost: ModelFailureHost;
  /** run grade stall The Clock: All actor The Success / Repeat the test to this table. */
  private readonly stallClock: RunStallClock;

  constructor(deps: AgentRuntimeWorkflowDriverDeps, sink: WorkflowReportSink) {
    this.deps = deps;
    this.sink = sink;
    this.journal = deps.journal;
    this.emit = deps.emit;
    this.escalationHost = {
      deps,
      sessions: this.sessions,
      qidToSession: this.qidToSession,
      nextEscalationSeq: () => ++this.escalationSeq,
      record: (event) => this.record(event),
    };
    this.modelFailureHost = {
      deps,
      sink,
      isDisposed: () => this.disposed,
      runTurn: (state, instance, input, epilogueStart) =>
        this.runTurn(state, instance, input, epilogueStart),
    };
    this.stallClock = createRunStallClock({
      ...(deps.clock?.now === undefined ? {} : { now: deps.clock.now }),
      ...(deps.clock?.schedule === undefined ? {} : { schedule: deps.clock.schedule }),
      ...(deps.clock?.stallAfterMs === undefined ? {} : { afterMs: deps.clock.stallAfterMs }),
      onStalled: (info) => this.sink.runStalled(info),
    });
    if (deps.concurrency !== undefined) {
      // It only comes to that key It is flying/Requested in line run, So the subscription itself can be done once in construction.
      this.concurrencyUnsubscribe = deps.concurrency.subscribe(deps.runId ?? "run", (change) => {
        this.stallClock.noteCap(change.next);
        this.sink.concurrencyChanged(change);
      });
    }
  }

  async createActorSession(
    actor: ActorRef,
    persona: PersonaSpec,
    seed?: ActorSessionSeed,
  ): Promise<SessionRef> {
    const sessionId = mintActorSessionId(this.deps.runId ?? "run", actor);
    // resume Session ID: journal of dwf_actor.session_id is**Recorded**, The function is authority
    // (by (runId, actorRef) It is clear that when it comes to the same, it is necessary to make the same id). The two are not in line with the rules of casting
    // Changing the name (changing the name) / the second place) — the
    // consequence is the heavy-watered reading of the wrong session, the
    // details of the page open the no-existing session, far from the cause,
    // So in the first step of rebound, it fails loudly, carrying structured mismatch (The two hashes do not match the error equality).
    const journaled = this.journal.getActor(
      this.deps.runId ?? "run",
      actor.siteId,
      actor.ordinal,
    )?.sessionId;
    if (journaled !== undefined && journaled !== sessionId) {
      throw new WorkflowError(
        "DriverError",
        `Subagent session identity mismatch for ${refToString(actor)}: the journaled session ` +
          `id and the minted one differ.`,
        { mismatch: { expected: journaled, got: sessionId } },
      );
    }
    const ref: SessionRef = { id: sessionId };
    // Session Level submit The port: closure Connect this session, the model cannot cover the router identity ( instance taken from currentInstance).
    const submitPort = this.makeSubmitPort(sessionId);
    // Upgrade port homogeneity: press Session as well closure Connected and injected (see ActorRuntimeFactory The field note).
    // persona joining closure: The effective name is**Colded**The engine is createActor It is time and no change afterwards
    // So here count one more than every time escalate It is cheap and will not change the name.
    const escalatePort = this.makeEscalatePort(sessionId, actor, persona);
    // Model Activity: Access Port runtime deps The Downloader ( runner Every time I try to go through the door,
    // waiting / executing the observation is only flying ask, it has not yet
    // been calculated by the engine / reported at the time of cancellation —
    // late observation of one
    // has finished ask No sense, the engine side will also stop again. state It was built below, so that closure Late connected.
    let state: SessionState | undefined;
    const live = (): InstanceRef | undefined =>
      state === undefined ||
      state.currentInstance === undefined ||
      state.accepted ||
      state.cancelled
        ? undefined
        : state.currentInstance;
    const modelActivity = createActorModelActivity({
      port: this.deps.concurrency,
      runId: this.deps.runId ?? "run",
      live,
      handlers: {
        // The first step of the sub-agent’s workspace writing ⇒ The engine is imported into cache.
        onMutating: (instance) => this.sink.askMutating(instance),
        onWaiting: (info) => {
          const instance = live();
          if (instance !== undefined) this.sink.askWaiting(instance, info);
        },
        onExecuting: () => {
          const instance = live();
          if (instance !== undefined) this.sink.askExecuting(instance);
        },
        // run grade stall Two screens of the clock: No one actor Success to zero, no attempt.
        onRequestCompleted: () => this.stallClock.noteSuccess(),
        onRetryScheduled: (reason) => this.stallClock.noteRetryScheduled(reason),
      },
    });
    // submit profile: by actor **the site** checked — the same site
    // of each ordinal (fan-out of each lane)Running is the same group ask The site, profile Nature is the same. absence = generic.
    const submitProfile =
      this.deps.actorSubmitProfiles?.get(actor.siteId) ?? GENERIC_SUBMIT_PROFILE;
    // await: Production plant to store session before returning task link (FK Requirements session It exists first).
    // The engine ensureSession will await This method, for the first time ask Pre-distribution persistence completed.
    const runtime = await this.deps.runtimeFactory({
      sessionId,
      actor,
      persona,
      submitPort,
      submitProfile,
      escalatePort,
      ...(seed === undefined ? {} : { seed }),
      ...(modelActivity.admission === undefined
        ? {}
        : { modelRequestAdmission: modelActivity.admission }),
    });
    if (seed !== undefined) {
      await seedActorSession(this.deps, { journaledSessionId: journaled, runtime, seed, sessionId });
    }
    state = {
      ref,
      sessionId,
      runtime,
      submitProfile,
      currentTyped: false,
      accepted: false,
      cancelled: false,
      turnGeneration: 0,
      pendingEscalations: new Map(),
      escalationsUsed: 0,
      modelActivity,
      actor,
      actorName: effectiveActorName(persona),
      transientAttempts: 0,
    };
    modelActivity.observe(runtime, sessionId);
    this.sessions.set(sessionId, state);
    this.actorNames.set(sessionId, persona.name ?? "");
    return ref;
  }

  startAsk(session: SessionRef, instance: InstanceRef, message: AskMessage): void {
    const state = this.sessions.get(session.id);
    if (state === undefined) {
      // Theory will not happen (engine first building session again) ask); to one DriverError Reporting rather than silence.
      this.sink.askFailed(
        instance,
        new WorkflowError("DriverError", `Unknown subagent session: ${session.id}`),
      );
      return;
    }
    // The last one ask If you have a stop on an unusual route ( turn being abort The way outside is interrupted), here together withdrawn:
    // The new ask Once they run, those questions will never be read again, and the remaining in the register will only let the quick picture lie.
    this.withdrawEscalations(state);
    state.currentInstance = instance;
    state.currentTyped = message.typed;
    state.accepted = false;
    state.cancelled = false;
    state.pendingSubmit = undefined;
    // per-ask the budget is zero (nudge going is runTurn, without here —
    // nudge still the same ask by R).
    state.escalationsUsed = 0;
    state.abortController = new AbortController();
    // The last one ask of waiting / executing The number and the number of tools cannot be brought to this ask Up; instant redirect count is equal.
    state.modelActivity.reset();
    state.transientAttempts = 0;
    state.cancelRedrive?.();
    state.cancelRedrive = undefined;
    this.instanceToSession.set(refToString(instance), state);

    // The quality point typed / untyped to the same; schema Only the note typed Yes, the two are scheduler Finished
    // inputHash After adding, so don’t enter cache identity.
    // typed ask of schema Following the submit profile The split: mono The child agent schema In the tool statement, the end is left
    // A word; generic The child is the whole of old schema Writing in the end note. guards run first: static profile with this time ask If it does not match it
    // Lower Session to generic (or give ask Failure), what is read below is the form after correction.
    if (message.typed && !ensureSubmitProfileFits(this.deps, this.sink, state, instance, message)) {
      return;
    }
    const input = message.typed
      ? `${message.instructions}${qualityEpilogue(message.schema)}${
          state.submitProfile.kind === "mono" ? TYPED_TOOL_EPILOGUE : schemaEpilogue(message.schema)
        }`
      : `${message.instructions}${qualityEpilogue(undefined)}`;
    // Following the boundaries: GUI This is the end of the discovery. instructions
    // After all the engine text, the boundary is the original text length; the model received is still the full text, permanent text part also .
    // fire-and-forget: Never in startAsk within await turn The completion ( Boundary B the contract).
    this.runTurn(state, instance, input, message.instructions.length);
  }

  respondToSubmit(instance: InstanceRef, verdict: EngineSubmitVerdict): void {
    const state = this.instanceToSession.get(refToString(instance));
    if (state === undefined) return;
    switch (verdict.kind) {
      case "accept": {
        // Signs accept: to be ask of turn resolve No longer reporting askTurnEnded (The engine is settleOk).
        state.accepted = true;
        const deferred = state.pendingSubmit;
        state.pendingSubmit = undefined;
        deferred?.resolve({ accept: true });
        return;
      }
      case "reject": {
        // same turn The internal repair: handler received {accept:false} will be wrong → error tool_result → Re-examination of the model.
        const deferred = state.pendingSubmit;
        state.pendingSubmit = undefined;
        deferred?.resolve({ accept: false, violations: mapViolations(verdict.violations) });
        return;
      }
      case "nudge": {
        // turn Ended, No parked deferred: in the same permanent runtime Starting a new one turn encourage them to submit.
        // nudge The whole article is engine text: boundaries 0.
        this.runTurn(state, instance, NUDGE_PROMPT, 0);
        return;
      }
    }
  }

  cancelAsk(instance: InstanceRef): void {
    const state = this.instanceToSession.get(refToString(instance));
    if (state === undefined) return;
    // The engine is canceled ( repair/nudge The budget is exhausted run cancel/Failure: Stop Flying turn, and dissolve that may be hanged submit
    // deferred, avoid handler Permanent blocking; mark cancelled to make turn reject No more reports askFailed.
    state.cancelled = true;
    const deferred = state.pendingSubmit;
    state.pendingSubmit = undefined;
    deferred?.reject(new WorkflowError("Cancelled", "The ask was cancelled by the engine."));
    // Upgrading in the standing and submit deferred **with treatment**: Rejected, otherwise `escalate` handler will be one
    // Cancelled ask tools unblock cleanly without timing out.
    // run cancel and CLI the process of death is therefore consistent with
    // today’s byte — ask rejected cancelled, run to turn
    // Interrupted, resume After that should ask to run, actor Request and get a new qid.
    this.withdrawEscalations(state);
    // Avoid the reboot in waiting and withdraw: ask The engine has been fixed, and another round will only burn against a nod that no one hears token.
    state.cancelRedrive?.();
    state.cancelRedrive = undefined;
    state.abortController?.abort(new Error("workflow ask cancelled"));
  }

  /**
   * run Release of resources after payment (the engine is run-settled Then just change once, see WorkflowDriver.dispose).
   *
   * to each actor runtime running app off the session **the same one** the
   * chain — `closeBrowserSession` inside on
   * beginShutdown, node_repl Session releases, browser session is closed; without a subset of agencies to close the chain, it will be moving.
   * Not related execution / MCP / session store: The subcontinent does not have them. there is flying turn The session will be closed when it lands
   * (see SessionState.turn); Closing failure only warn, It is not due to it.Three tables followed empty.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stallClock.dispose();
    for (const state of this.sessions.values()) {
      state.modelActivity.unsubscribe();
      state.cancelRedrive?.();
      state.cancelRedrive = undefined;
      const close = (): void => this.closeActorRuntime(state);
      if (state.turn === undefined) close();
      else state.turn.then(close, close);
    }
    this.concurrencyUnsubscribe?.();
    this.sessions.clear();
    this.instanceToSession.clear();
    this.qidToSession.clear();
  }

  private closeActorRuntime(state: SessionState): void {
    // Promise.resolve().then(...): Remove the synchronization to the same warn The Route (Minimum) stub runtime There is no method).
    void Promise.resolve()
      .then(() => state.runtime.closeBrowserSession())
      .catch((error: unknown) => {
        this.deps.logger?.warn?.("Dynamic workflow actor runtime close failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "dynamic_workflow.actor_runtime.close_failed",
          module: "bootstrap.app",
          sessionId: state.sessionId,
        });
      });
  }

  /**
   * The answer to an upgrading post ( run service Registered by the registration)
   * workflow-driver-escalation.ts ({@link respondToParkedEscalation}), Here we are only committed.
   */
  respondToEscalation(qid: string, answer: string): boolean {
    return respondToParkedEscalation(this.escalationHost, qid, answer);
  }

  /** Remove all up-to-date questions and answers on a session {@link withdrawSessionEscalations}. */
  private withdrawEscalations(state: SessionState): void {
    withdrawSessionEscalations(this.escalationHost, state);
  }

  /**
   * The World Read: The whole section committed to {@link executeWorldRead}(workflow-world-read.ts).
   *
   * This is only transmitted here, because the world read with the rest of this document**No common state**: It does not touch actor Session,
   * Not touching turn, Not touching submit The bridges need only three things (two ports plus one) cwd). The document after separation
   * Only left"Session with turn The arrangement"This matter, and op Number, maximum execution, git The fixed argv Focus on one place.
   */
  async executeWorldRead(op: WorldReadOp, args: unknown[]): Promise<unknown> {
    // web.fetchReceipts (specs/dynamic-workflows.md, "WebFetch receipts"): only this run's actors.
    return await executeWorldRead({ ...this.deps, webFetchReceipts: () => actorWebFetchReceipts(this.actorNames) }, op, args);
  }

  /**
   * Publishing of the product on the user: The whole section assigned to {@link executeArtifactPublish}(workflow-artifact-publish.ts),
   * The reason for reading is the same as the world above — it does not
   * have a common status with this file, it requires only two ports, one
   * cwd and
   * A session id.
   *
   * Method is Boundary B Up is**Optional**The (`executeArtifactPublish?`), and Ben driver It is accomplished:
   * "Is there any storage” is the installation of the fact, by deps in `artifactStore` expressing and failing on that side, it should not be
   * "The second channel is expressed once again (two channels will give the same thing two forms of failure).
   */
  async executeArtifactPublish(request: ArtifactPublishRequest): Promise<ArtifactVersionRecord> {
    return await executeArtifactPublish(this.deps, request);
  }

  // ——————————————————————————————— Internal: turn scheduling ———————————————————————————————

  private runTurn(
    state: SessionState,
    instance: InstanceRef,
    input: string,
    epilogueStart: number,
  ): void {
    state.turnGeneration++;
    // Waits for memory first when the actor's model is served from this Mac.
    state.turn = executeActorTurn({ deps: this.deps, sink: this.sink, state, instance, input, epilogueStart })
      .then(
        (result) => this.onTurnResolved(state, instance, result),
        (error) => this.onTurnRejected(state, instance, error),
      );
  }

  private onTurnResolved(state: SessionState, instance: InstanceRef, result: TurnResult): void {
    // once turn The two returns of the analysis (the progress is before the dose), the order and the load are both reportTurnObservations and R.
    reportTurnObservations(this.sink, state, instance, result);
    if (this.deps.actorTranscriptStore === undefined) {
      // Untold access page: the original synchronization route, one await Not too much debt (the border account total absence, see deps The field notes).
      this.reportTurnOutcome(state, instance, result);
      return;
    }
    void this.settleExchange(state, instance, result);
  }

  /**
   * Report one turn The end and the answer: “This time ask The exchange has ended.”
   *
   * accept There’s only one way: send the final text to the engine ( typed → nudge or failure; untyped → according to this calculation).
   * nudge the engine will **in this call** by respondToSubmit starting a
   * new round turn, so the turnGeneration changed —
   * That is exactly"The exchange is not over"the criterion ( repair Not here: They are in the same turn This method will not be applied at all).
   */
  private reportTurnOutcome(
    state: SessionState,
    instance: InstanceRef,
    result: TurnResult,
  ): boolean {
    // Submitted and engineed accept: ask has been calculated, turn It is only confirmed, no more reported askTurnEnded.
    if (state.accepted) return true;
    const generation = state.turnGeneration;
    this.sink.askTurnEnded(instance, result.response);
    return state.turnGeneration === generation;
  }

  /**
   * The end of the exchange: a number of news → The final newspaper → The exchange ends and the boundaries are written ask of journal and yeah.
   *
   * **The first number of reports**, The order is loadable: the engine may immediately send this on the same session after the report is out actor The next
   * ask (per-actor FIFO Only guaranteed a series, not guaranteed there is a gap between), that round of message will fall into the same meeting, put this time
   * First count, what I read is the length of the exchange that ended the moment.
   */
  private async settleExchange(
    state: SessionState,
    instance: InstanceRef,
    result: TurnResult,
  ): Promise<void> {
    const boundary = await countSessionTranscript(this.deps, state, instance);
    const ended = this.reportTurnOutcome(state, instance, result);
    if (!ended || boundary === undefined) return;
    journalAskMessageBoundary(this.deps, state, instance, boundary);
  }

  private onTurnRejected(state: SessionState, instance: InstanceRef, error: unknown): void {
    // turn After the death, no one will read the result of the tool: the upgrade queries in the stop must be withdrawn together, otherwise they will remain forever
    // Imagine quickly pendingQuestions Re, ask the master agent to answer a question without the listener.
    this.withdrawEscalations(state);
    if (state.cancelled || isTurnCancelled(error)) {
      // The engine has been cancelled ( abort): The engine is fixed ask, driver Not repeating the report.
      return;
    }
    // The model side of the error is accepted workflow-driver-model-failure.ts (Strategy of judgment stop / context_exceeded /
    // It’s not a model layer error driver side failure.
    if (handleModelTurnFailure(this.modelFailureHost, state, instance, error)) return;
    this.sink.askFailed(instance, toWorkflowError(error));
  }

  // ——————————————————————————————— Internal: submit bridge ———————————————————————————————

  /** Create a session level submit The port: submit_result handler mid-turn Call it and block the judgment. */
  private makeSubmitPort(sessionId: SessionId): WorkflowSubmitPort {
    return {
      respond: (request: SubmitResultRequest): Promise<ContractsSubmitVerdict> => {
        const state = this.sessions.get(sessionId);
        const instance = state?.currentInstance;
        if (state === undefined || instance === undefined) {
          // No to fly ask But received submit: It is not directed to the engine, directly rejected (evite hanging).
          return Promise.resolve(rejectWith("no active ask is awaiting a submitted result"));
        }
        // Untyped ask Designed by “All” untyped of actor not registered submit_result",
        // but driver in createActorSession Time cannot actor The reunion typed Information (Required site graph, not communicated, so
        // All is registered. for not relying on the engine submitAttempted Yes untyped The action of early retirement (it will be deferred permanently suspended,
        // here is driver Internal interruption: untyped ask received submit Return to a synthesis rejection Replace the model with pure text
        // Never to report askSubmitAttempted. The following version is available actor-graph Projects to per-actor typed The information comes in,
        // It is true untyped-only actor Up to the registration (related to prompt-cache of frozen-tools No change).
        if (!state.currentTyped) {
          return Promise.resolve(
            rejectWith(
              "this ask does not accept submit_result; provide your answer as your final message",
            ),
          );
        }
        // Uninterrupted single instance: up to one hanging deferred. If there is (not to happen), then the old refusal is avoided.
        state.pendingSubmit?.reject(
          new WorkflowError("DriverError", "This submit was superseded by a newer submit."),
        );
        const deferred = defer<ContractsSubmitVerdict>();
        state.pendingSubmit = deferred;
        // Sync report: the engine is tested in this call stack and respondToSubmit Return to the decision (Synchronized dissolving) deferred).
        this.sink.askSubmitAttempted(instance, request.result);
        return deferred.promise;
      },
    };
  }

  // ——————————————————————————————— Internal: escalation bridge ———————————————————————————————

  /**
   * Create a session level upgrade port; realization is in workflow-driver-escalation.ts ({@link makeSessionEscalatePort}),
   * and {@link makeSubmitPort} The argument of the paragraph by paragraph is also written on that side.
   */
  private makeEscalatePort(
    sessionId: SessionId,
    actor: ActorRef,
    persona: PersonaSpec,
  ): WorkflowEscalatePort {
    return makeSessionEscalatePort(this.escalationHost, sessionId, actor, persona);
  }

  /**
   * one one driver The two-way landing of the side incident: durable entered `dwf_event`, in real time emit and out.
   *
   * with the engine `record()`(engine.ts)It is similar by byte, and the order cannot be changed: launch on the side sequence and relied
   * appendEvent synchronously assigns sequence numbers and emits stored events.
   * emit (dynamic-workflow-run-launch.ts of createJournalSequenceCapture).
   */
  private record(event: RunEvent): void {
    this.journal.appendEvent(this.deps.runId ?? "run", event);
    this.emit(event);
  }
}

/**
 * Create a link deps of driver Factory is directly operating harness of makeDriver. journal and emit by deps to provide,
 * The Call (Test)/(a) holding its reference to make statements and Boundary C and out.
 */
export function createAgentRuntimeWorkflowDriver(
  deps: AgentRuntimeWorkflowDriverDeps,
): (sink: WorkflowReportSink) => WorkflowDriver {
  return (sink) => new AgentRuntimeWorkflowDriver(deps, sink);
}

export { mintActorSessionId } from "./workflow-driver-helpers.js";
export type { ActorRuntimeFactory } from "./workflow-driver-types.js";
