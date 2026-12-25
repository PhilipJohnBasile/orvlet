/**
 * The engine itself (Boundary A implementation + lower Boundary B driver + reward upward sink).
 *
 * The core does no I/O, does not read the clock or random numbers: every decision to change or to journal-record is made
 * from the fixed deterministic rules "ordinal per site + actorSeq FIFO per actor", so first execution and replay are literally consistent.
 *
 * Key invariants:
 * - Instance identity = site id × ordinal per site (the nth: ask#3 = ask#3@n). actor identity = creation site × ordinal.
 * - journal decision: on every host call, check (siteId, ordinal); the fast path (no driver call) and the defense
 *   validate inputHash—mismatch is a loud failure for the whole run (structured error, never silent disappearance).
 * - Every actor FIFO + actorSeq access order + replay hold rule: see scheduler.ts (this file assigns the ask lifecycle to it).
 *
 * This file focuses on the run lifecycle: host API entry and accounting, run accounting, and event logging. User-facing products, reports,
 * world nodes and import cache, and the run's three end-to-end methods each live in a sibling module (engine-artifacts.ts / engine-report.ts /
 * engine-world.ts / engine-settlement.ts), read via engine-state.ts's {@link EngineState} private
 * state here; this class only retains a small assignment (departure reason: oxlint max-lines upper limit 400).
 */

import { ImportedWorldQueue, matchImportedActor } from "./imported-cache.js";
import type { ArtifactContentOp, ArtifactPresetOp } from "../facade/registry.js";
import { AskScheduler, type SchedulerHost } from "./scheduler.js";
import type { ArtifactIdState, EngineState, RunSettlement } from "./engine-state.js";
import {
  declarePresetArtifact,
  publishContentArtifact,
  rememberArtifactRow,
} from "./engine-artifacts.js";
import { publishReport } from "./engine-report.js";
import { closeImportCache, readWorld, recoverImportClosure } from "./engine-world.js";
import { recoverSettleOrder, ReplaySettleOrder } from "./replay-order.js";
import { settleCompleted, settleFailed, settleStopped } from "./engine-settlement.js";
import type {
  ActorId,
  ArtifactRef,
  AskProgress,
  AskSpec,
  AskStats,
  AskWaitInfo,
  Caps,
  ConcurrencyChange,
  ImportedRunCache,
  InstanceRef,
  JournalStorePort,
  PersonaSpec,
  RunEvent,
  RunStallInfo,
  RunStatus,
  RunStopReason,
  ValidateFn,
  WorkflowDriver,
  WorkflowHostApi,
  WorkflowReportSink,
  WorldReadOp,
} from "./types.js";
import { refToString, WorkflowError } from "./types.js";
import { normalizePersona, personaIsolationError, personaModelError, personaToolsError } from "./persona.js";
import { runLaunchedEvent, type RunLaunchConfig } from "./engine-launch.js";

/** The engine's structural configuration. */
export interface EngineConfig {
  runId: string;
  driver: WorkflowDriver;
  caps: Caps;
  /**
   * Spec for every ask site (typed + schema). **It must cover every ask site in the script**—
   * site tables and schema are synthesized by the same compilation, so an absence can only be a link error, and the engine treats it as a hard error
   * (MissingAskSpec). Untyped sites should be explicitly recorded as `{ typed: false }`.
   */
  askSpecs: ReadonlyMap<string, AskSpec>;
  /** Injected schema loader (no built-in import schema implementation). */
  validate: ValidateFn;
  /** The run data (row) in dwf_run, written only at createRun time; resume does not overwrite the record. */
  scriptText?: string;
  /**
   * run the display name (`CreateWorkflow` The optional `input.name`). The engine does not read it, it is just building it run The time
   * `scriptText` together to shut down — the host's face is given to it
   * run start the label. See {@link RunRecord.name}.
   */
  name?: string;
  /**
   * The script of Hash. resume Time and journal The value in the record is equal: the two sides are both and the different is refusing this time resume
   * (V1 of resume It is valid only for the same script per byte).
   */
  scriptHash?: string;
  /**
   * This time run The engine does not read it, only building it run The time `scriptText` together in the shelf;
   * Injection on the side of the sandbox harness of spawn payload, No engine, see {@link RunRecord.args}.
   */
  args?: Record<string, unknown>;
  parentSessionId?: string;
  cwd?: string;
  /**
   * Started run of CreateWorkflow The tool calls id (see {@link RunRecord.toolCallId}).
   * The engine does not read it, only with the rest of the data createRun Time to shut.
   */
  toolCallId?: string;
  /**
   * This time run Repair from which front drive run (see {@link RunRecord.resumedFrom}). The engine does not read it
   * Only with the remaining data createRun the time is — imported cache is
   * built run service, not at the core.
   */
  resumedFrom?: string;
  /**
   * Started run The engine does not read it, it is just building it run that life
   * Follow the first `run-started` Write one `run-launched`; resume The fate is not remembered (the only point over the life cycle).
   * `phaseNames` The scripture declaration of the stage table, the engine does not read the same, only falls journal.`phaseAlongside`
   * Compatible with it according to the location (the bottom point indicates the same table), the same vehicle.
   * `subagentModel` the car: ben run selection of the sub-agent (standard)
   * picker the engine does not read the same — the whole model
   * On the side of the host ( bootstrap of workflow-actor-model.ts), The host read it from this event, zero SQL.
   * `scriptPath` The same car: Ben run The script from which file (absolute route), the engine does not read, the host from this event
   * Read it back to the model.
   */
  launch?: RunLaunchConfig;
  /**
   * Building run the usage baseline then: predecessor run of `spentTokens`. amend The road is new, new submit The absence (= from the zero account,
   * resume the road is not useful — and the time of the resurrection is the
   * time of resurrection.
   *
   * The word is “ben” run The entire report lineage The expenditure: Each predator’s number itself is already a cumulative value, so the chain is modified
   * By building, no one needs to go `resumed_from` Cache in fate no longer adds money (the account is in this inheritance value),
   * Only this time running live turn to the upper.
   */
  inheritedTokens?: number;
  /**
   * amend-resume the import cache ({@link ImportedRunCache}).
   * **pure data injection** — the core is still
   * 0 is I/O deterministic state machine: read the predecessor journal, go to `resumed_from` Chain, analysis of transmission sources, all happens in
   * run service, The engine only gets a well-built table and is identified by the running time ( actor name + persona,
   * `{op,args}` The content + The absence means this time it is not a repair continuation.
   */
  importedCache?: ImportedRunCache;
}

/** run The final settlement (defined by the settlement module to engine-state.ts, It is here to be exported again). */
export type { RunSettlement } from "./engine-state.js";

interface SettledDeferred {
  promise: Promise<RunSettlement>;
  resolve: (value: RunSettlement) => void;
}

export class WorkflowEngine implements WorkflowHostApi, WorkflowReportSink {
  private readonly runId: string;
  private readonly driver: WorkflowDriver;
  private readonly journal: JournalStorePort;
  private readonly caps: Caps;
  private readonly askSpecs: ReadonlyMap<string, AskSpec>;
  private readonly validate: ValidateFn;
  private readonly scheduler: AskScheduler;

  /** Each site performs a series number calculator ( ask / world-read / actor Sharing and site id It’s not the same. */
  private readonly ordinals = new Map<string, number>();
  /**
   * Stage enters the number of times, according to the name.**Not with**
   * `ordinals` Summary: The name of the stage is the author’s arbitrary string, one properly called `report#1` The stage cannot move that
   * Number of locations ( site-id stability), And the opposite.
   */
  private readonly phaseOrdinals = new Map<string, number>();
  /**
   * The name of the current stage of control flow (`enterPhase` The first sign before the first sign undefined). Only in the point of creation
   * to read — see {@link nextOrdinal}.
   */
  private currentPhase: string | undefined;
  /**
   * The example (`siteId@ordinal`)→ It is**when born**The name of the stage. written in the casting point, read in {@link record} Statistical Causal Chart: Copy by Step
   * The site, when the instance is running, must carry the same coordinate, otherwise the instance on a trail will be copied by each stage of that site
   * At the same time, the bug Form: Five stages 20 A sub-agent, five cards show 100 and one).
   */
  private readonly instancePhases = new Map<string, string>();

  /**
   * this run It has been recognized**Uninterruptible Effective actor name** → Recognize it actor (Use the first place indicated in failure information).
   * see {@link createActor} The weight and replay Safety declaration .
   */
  private readonly actorNames = new Map<string, string>();

  /** amend-resume Imported cache (clean data, the absence is this time not modified). */
  private readonly importedCache?: ImportedRunCache;
  /** world Consumer imports (the n The next appearance n The article). */
  private readonly importedWorld: ImportedWorldQueue;
  /**
   * Imported cache**close**: Write the first before, never open again
   * — some of live the sub-agent will be implementing the rewrite tool
   * (driver reported askMutating), or one world.run live to execute.
   * after closing world nodes and tools ask Stop asking import forms (Hassi only compared to text and workspace has been rewritten);
   * pure ask (toolCalls 0)in normal life. resume The time from `import-cache-closed` The incident is recovered, see {@link recoverImportClosure}.
   */
  private importClosed = false;
  /** resume The time of the incident recovered from the collapse live of ask Examples »`siteId@ordinal`); non- resume for the empty. */
  private liveAskInstances: ReadonlySet<string> = new Set();
  /**
   * Replay settle-order gate: cache hits are released in the journal's **first-life settle order**,
   * not in admission order, because every site ordinal after a join depends on that order. Always
   * empty (releases everything) outside a resume.
   */
  private replaySettleOrder = ReplaySettleOrder.empty();

  /**
   * this run The number of reports published ( REPORT_CAPS.maxItemsPerRun of the calculator). resume Time to journal by R
   * kind:"report" the number is recovered — the maximum is run classes and
   * crosses resume it must be counted continuously, otherwise a repeat
   * resume of run Unlimited reporting can be made.
   */
  private reportCount = 0;
  /**
   * this run each of**User Product** id The state. and `reportCount`
   * The same recovery law: resume the time from journal of
   * `kind: "artifact"` repair and then keep in memory —
   * The limit ( 32 one id / Every one id 16 The version and the version are run Facts of the class, resume must be continuous, otherwise one
   * Repeated resume of run It can be unlimited publication.
   *
   * ⚠ The term: artifact = The user’s product, not `RunSettlement.artifact`(The top return value).
   */
  private readonly artifacts = new Map<string, ArtifactIdState>();
  /** The cumulative token Examples: only accounting, only broadcasting, never allow run and failure). */
  private spentTokens = 0;
  private runSettled = false;
  private runFailure?: WorkflowError;

  private readonly settledDeferred: SettledDeferred;
  /** Brother module freedom function read the writing of the private status of the attachment (construction function with the shell closed packaging, see engine-state.ts). */
  private readonly state: EngineState;

  constructor(config: EngineConfig) {
    this.runId = config.runId;
    this.driver = config.driver;
    this.journal = config.driver.journal;
    this.caps = config.caps;
    this.askSpecs = config.askSpecs;
    this.validate = config.validate;
    this.importedCache = config.importedCache;
    this.importedWorld = new ImportedWorldQueue(config.importedCache?.world ?? new Map());

    let resolve!: (value: RunSettlement) => void;
    const promise = new Promise<RunSettlement>((res) => {
      resolve = res;
    });
    this.settledDeferred = { promise, resolve };

    this.state = {
      runId: this.runId,
      driver: this.driver,
      journal: this.journal,
      artifacts: this.artifacts,
      importedCache: this.importedCache,
      importedWorld: this.importedWorld,
      isRunSettled: () => this.runSettled,
      runError: () => this.runError(),
      failRun: (error) => this.failRun(error),
      record: (event) => this.record(event),
      nextOrdinal: (siteId) => this.nextOrdinal(siteId),
      holdForReplay: (instance, release) => this.replaySettleOrder.hold(instance, release),
      reportCount: () => this.reportCount,
      countReport: () => {
        this.reportCount++;
      },
      importClosed: () => this.importClosed,
      closeImport: () => {
        this.importClosed = true;
      },
      markSettled: (failure) => {
        this.runSettled = true;
        if (failure !== undefined) this.runFailure = failure;
        // The gate opens for good with settlement: release whatever is still parked, or the
        // script-side promises would never settle (an in-process runner would hang).
        this.replaySettleOrder.open();
      },
      abortInFlight: (error, emitCancelled) => this.scheduler.abortInFlight(error, emitCancelled),
      resolveSettled: (settlement) => this.settledDeferred.resolve(settlement),
    };

    const host: SchedulerHost = {
      runId: this.runId,
      caps: this.caps,
      driver: this.driver,
      validate: this.validate,
      nextOrdinal: (siteId) => this.nextOrdinal(siteId),
      holdForReplay: (instance, release) => this.replaySettleOrder.hold(instance, release),
      record: (event) => this.record(event),
      isRunSettled: () => this.runSettled,
      runError: () => this.runError(),
      failRun: (error) => this.failRun(error),
      importCacheClosed: () => this.importClosed,
      wasLiveBeforeResume: (instance) => this.liveAskInstances.has(refToString(instance)),
    };
    this.scheduler = new AskScheduler(host);

    const existing = this.journal.getRun(this.runId);
    if (existing === undefined) {
      // Modified run the accumulated value of the advance driver;
      // all new run The absence 0. To one (non-limited values and negative numbers by absence, minor numbers) are here: this number is to fall
      // `spent_tokens` the agreement, the agreement schema require a
      // non-negative number, and it is over harness data of the border — a
      // NaN
      // It will simultaneously toxicate the listing values with the projection pattern, so the dirty values must die before the writing library, rather than die in the projection of the pattern.
      const inherited = config.inheritedTokens ?? 0;
      this.spentTokens = Number.isFinite(inherited) ? Math.max(0, Math.floor(inherited)) : 0;
      this.journal.createRun({
        runId: this.runId,
        caps: this.caps,
        spentTokens: this.spentTokens,
        status: "running",
        // Data is only created run Clockdown;save incoming scripts with session field for restoration and script_hash Testing of use.
        // name It is later added to the same path to display metadata. the missing fields remain absent (not falling into undefined The key).
        ...(config.scriptText === undefined ? {} : { scriptText: config.scriptText }),
        // Real participation scriptText The same data path, and the same only building run Write once: resume Read back from here
        // The rebound is never accepted by the calling party.
        ...(config.args === undefined ? {} : { args: config.args }),
        ...(config.name === undefined ? {} : { name: config.name }),
        ...(config.scriptHash === undefined ? {} : { scriptHash: config.scriptHash }),
        ...(config.parentSessionId === undefined
          ? {}
          : { parentSessionId: config.parentSessionId }),
        ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
        ...(config.toolCallId === undefined ? {} : { toolCallId: config.toolCallId }),
        // lineage It is only built run I have written once: Amendment is supersede (New run), Front drive zero touch.
        ...(config.resumedFrom === undefined ? {} : { resumedFrom: config.resumedFrom }),
      });
    } else {
      // resume Preliminary Conditions: Screenshots must be built with run The time is the same.Hash
      // Disconnected indicates that the caller took another script to repeat
      // the same runId — the site id is journal the key, continue
      // It will put the new script state into the old script's results. **This time resume** ("synchronous throwing" instead of accepting the first
      // again failRun: The latter will take failed Cover to one can still use the right script resume on the record.
      if (
        existing.scriptHash !== undefined &&
        config.scriptHash !== undefined &&
        existing.scriptHash !== config.scriptHash
      ) {
        throw new WorkflowError(
          "ScriptHashMismatch",
          `Cannot resume run ${this.runId}: its script changed (recorded hash ${existing.scriptHash}, ` +
            `got ${config.scriptHash}). Resume needs the byte-identical script; to run a revised ` +
            `script, start a new run with resume_from instead.`,
          { mismatch: { expected: existing.scriptHash, got: config.scriptHash } },
        );
      }
      // resume: Reported by journal by R kind:"report" The number of lines is recovered; the dose is recovering from the record (continuously throughout the life cycle).
      const nodes = this.journal.listNodes(this.runId);
      // The settle order comes from the run's own events. It is part of replay correctness, not an
      // observation: site ordinals follow call arrival, and only the first-life settle order
      // reproduces the arrival order of a fan-out (replay-order.ts).
      this.replaySettleOrder = recoverSettleOrder(this.journal, this.runId, nodes);
      this.reportCount = nodes.filter((n) => n.kind === "report").length;
      // The product status and reportCount Recovery of the seat: id Type (type and pre-set) spec)The number of successful versions
      // journal It is a resurrection, and then it is a recovery after the collapse 3 The version is still 3 version, not from 1 Repeat to count.
      for (const node of nodes) {
        if (node.kind !== "artifact" || node.status !== "completed") continue;
        rememberArtifactRow(this.state, node.artifactId, node.result);
      }
      this.spentTokens = existing.spentTokens;
      // Crash recovery for amended runs: reconstruct the import table and recover closure accurately from events.
      if (this.importedCache !== undefined) {
        const recovered = recoverImportClosure(this.journal, this.runId);
        this.liveAskInstances = recovered.live;
        this.importClosed = recovered.closed;
      }
      this.journal.updateRunStatus(this.runId, "running");
    }
    this.record({ type: "run-started", runId: this.runId, caps: this.caps });
    // Building run It is the life of the Lord, and it is the run-started Next: Projects run-started As an article building event,
    // It is just a point of water to it ( reducer of default The branch).
    if (existing === undefined && config.launch !== undefined) {
      this.record(runLaunchedEvent(config.launch, config));
    }
    // The Heritage ( amend)or recovering ( resume)This is the result of a project: projecting `run-started` as being
    // "reset usage to zero ( workflow-runs-started.ts Remove the previous life’s accounting shade), so if not supplemented, the card will be
    // The first round live turn showing before landing 0 — and this “run
    // it's not money, it's false, there's nothing live ask when
    // Worse: the projections will stop 0, Until the cold returns to the upward value.
    // Not to be zero: reset I’ve said zero, and I’ve sent one, and every one is new run It is a noise incident.
    if (this.spentTokens > 0) this.record({ type: "usage-updated", spentTokens: this.spentTokens });
  }

  /** run The settlement promise: complete/failed/The time of cancellation. */
  get settled(): Promise<RunSettlement> {
    return this.settledDeferred.promise;
  }

  /** current run The state. */
  status(): RunStatus {
    return this.journal.getRun(this.runId)?.status ?? "running";
  }

  // ——————————————————————————————— Boundary A ———————————————————————————————

  /**
   * Building one actor.**Effective Name**is `normalizePersona` after that `spec.name`(persona.name Pressed name
   * Not in space, it must be in the run the only inside — the name gives
   * the whole run it fails (DuplicateActorName).
   *
   * Why is run Class failure rather than change of name/Warning: The Name actor is amend-resume Cache imported identity key, and any
   * run They are the potential front drivers to be revised in the future, and the front drivers will be re-named to allow imports to match differences.
   * The rules are for all run it is not just modified run. Anonymous
   * (absence or empty) never checked, arbitrarily multiple legal —
   * The cost has been determined: No cache qualification.
   *
   * **replay Safety**: The test table is pure memory, born with engine instances. by byte the same script resume in one**all new**
   * The engine runs the same line from the head createActor Calls, each name is therefore just registered once, not put the previous round
   * Your own registration is considered a heavy name. That is also it
   * cannot fall journal the reason — the tables will be resume time to
   * collide with the car.
   *
   * **The imported cache attachment is also here**(amend-resume): validly checked `importedCache.actors`,
   * persona After the normalization, the candidate will be hanged on the moderators actor More than the right reason**Operation period**rather than
   * Static when submitted compared to two scripts: name and persona It is a duration of operation (`agent()` The real signs can be a dynamic expression),
   * The static comparison is the second truth, and it is precisely where this package is to be prevented imported-cache.ts of `matchImportedActor`).
   */
  createActor(siteId: string, name?: string, persona?: string | PersonaSpec): ActorId {
    this.assertRunning("createActor");
    const ordinal = this.nextOrdinal(siteId);
    const ref = { siteId, ordinal };
    const id = refToString(ref);
    const spec = normalizePersona(name, persona);
    const toolsError = personaToolsError(spec, id) ?? personaIsolationError(spec, id) ?? personaModelError(spec, id);
    if (toolsError !== undefined) {
      this.failRun(toolsError);
      throw toolsError;
    }
    const effectiveName = spec.name;
    if (effectiveName !== undefined && effectiveName !== "") {
      const claimed = this.actorNames.get(effectiveName);
      if (claimed !== undefined) {
        // assertRunning Synchronized surface of the behavior: createActor none promise can be rejected, but can only be thrown.
        const err = new WorkflowError(
          "DuplicateActorName",
          `Subagent name "${effectiveName}" is used twice in this run (${claimed} and ${id}). ` +
            `A named subagent is the identity an amended re-run matches its cache by, so names must ` +
            `be unique; give this one its own name or drop the name to make it anonymous.`,
        );
        this.failRun(err);
        throw err;
      }
      this.actorNames.set(effectiveName, id);
    }
    this.scheduler.registerActor(ref, id, name, spec, matchImportedActor(this.importedCache, spec));
    // putActor The whole record is replaced sessionId / resolvedModel is **driver possessed**The field
    // (The first by ensureSession Written by the host side runtime It is necessary to bring the value of the original,
    // otherwise replay The same fate (siteId, ordinal) They will put both into empty.
    const existing = this.journal.getActor(this.runId, siteId, ordinal);
    this.journal.putActor({
      runId: this.runId,
      siteId,
      ordinal,
      name,
      persona: spec,
      sessionId: existing?.sessionId,
      resolvedModel: existing?.resolvedModel,
      ...(existing?.worktree === undefined ? {} : { worktree: existing.worktree }),
    });
    this.record({ type: "actor-created", actor: ref, name, persona: spec });
    return id;
  }

  ask(siteId: string, actorId: ActorId, instructions: string): Promise<unknown> {
    if (this.runSettled) return Promise.reject(this.runError());
    if (!this.scheduler.hasActor(actorId)) {
      // Unknown actor: The script/lowering The contract was destroyed, the whole run A loud failure.
      const err = new WorkflowError("UnknownActor", `Unknown subagent handle: ${actorId}.`);
      this.failRun(err);
      return Promise.reject(err);
    }
    const spec = this.askSpecs.get(siteId);
    if (spec === undefined) {
      // Site tables and schema The synthesis comes from the same compilation, so miss It may only be a link error (two compilations of the product are
      // and joining together).`?? { typed: false }` The bottom will take typed ask The silence is down untyped:
      // not registered submit_result, the final result, schema the whole
      // study disappears — a drop to
      // "The result is forever legal” the type system is worse than no type system, so it is better to give the whole run A loud failure.
      const err = new WorkflowError(
        "MissingAskSpec",
        `Ask site ${siteId} has no spec: askSpecs is incomplete (compile output mismatch).`,
      );
      this.failRun(err);
      return Promise.reject(err);
    }
    return this.scheduler.admitAsk(siteId, actorId, instructions, spec);
  }

  /** world The Node ( world-read / world-run): Method is engine-world.ts of readWorld. */
  worldRead(siteId: string, op: WorldReadOp, args: unknown[]): Promise<unknown> {
    return readWorld(this.state, siteId, op, args);
  }

  log(message: string): void {
    if (this.runSettled) return;
    this.record({ type: "log", message });
  }

  /**
   * The control flow passed one `phase("…")` Signed by ( Boundary A of `enterPhase`). and `log` The same posture: synchronization, no return value,
   * After the settlement no-op, **not falling journal to** — it is not a
   * site, no `dwf_node` can be written.
   *
   * ordinal The number is calculated by the name and by the table ({@link phaseOrdinals}): Stage Name and site id Do not consume each other
   * The number ( site-id stability).
   * **Every time the value is given**: `for { phase("B"); ask }` The second round is B The second entry; if, with the current phase
   * The same name does not occur,” the one-step cycle rotation is lost.
   * Resume the runs will send the front line again — it does not
   * intentionally weigh
   * (The engine needs to read the event table reducer using `rounds = max(rounds, ordinal)` Single to the agreement.
   */
  enterPhase(name: string): void {
    if (this.runSettled) return;
    const trimmed = name.trim();
    if (trimmed.length === 0) return;
    const ordinal = (this.phaseOrdinals.get(trimmed) ?? 0) + 1;
    this.phaseOrdinals.set(trimmed, ordinal);
    // All the instances of the casting were born in this phase.
    this.currentPhase = trimmed;
    this.record({ type: "phase-entered", name: trimmed, ordinal });
  }

  /** Publication of an Intermediate Result ( Boundary A of `report`): Method is engine-report.ts of publishReport. */
  report(siteId: string, item: unknown, artifactId?: string): void {
    publishReport(this.state, siteId, item, artifactId);
  }

  /**
   * Publish one**Content of Products**(`artifact.file` / `artifact.markdown`): Method is engine-artifacts.ts
   * of publishContentArtifact.
   */
  publishArtifact(siteId: string, op: ArtifactContentOp, args: unknown[]): Promise<ArtifactRef> {
    return publishContentArtifact(this.state, siteId, op, args);
  }

  /**
   * Declaration of one**Prepared Products**(`artifact.chart` / `table` / `metrics` / `board`): Method is
   * engine-artifacts.ts of declarePresetArtifact.
   */
  declareArtifact(siteId: string, op: ArtifactPresetOp, args: unknown[]): void {
    declarePresetArtifact(this.state, siteId, op, args);
  }

  // —————————————————————— Externally driven run lifecycle ——————————————————————

  /** The sandbox script successfully returns to the top artifact, Financing for completed: Method is engine-settlement.ts of settleCompleted. */
  complete(artifact: unknown): void {
    settleCompleted(this.state, artifact);
  }

  /**
   * External stop: stop in flight ask (deferred using Cancelled reject, Supplements node-settled(cancelled)), run
   * The settlement `stopped(reason)`; has finished journal Articles are retained (can resume). Four of reason Go the same way:
   * `user` / `model`(cancel The entrance comes initiator), `interrupted`(harness the sandbox failure,
   * `provider`(driver by `stopRun` Reported certainty model side error).`error` Only on the latter two.
   * first-wins: The method is ignored engine-settlement.ts of settleStopped.
   */
  stop(reason: RunStopReason, error?: WorkflowError, supersededBy?: string): void {
    settleStopped(this.state, reason, error, supersededBy);
  }

  /**
   * The external failure: complete Failure to Couples. harness Use the child’s process `{complete, ok:false, error}`(The script is thrown away,
   * The child’s process collapses, the wall clock overtime, NDJSON Analysis failures are all run and failure,
   * Not covered cancel — otherwise journal of failure the results that the
   * caller sees will be broken.
   * Go inside failRun The path: first-wins (Yes complete/cancel/internal failure, driver Cancelled in flight ask,
   * journal run state failed + failure_json, The hair run-failure The incident, settled Financing for failed.
   */
  fail(error: WorkflowError): void {
    this.failRun(error);
  }

  // ——————————————————————————— Boundary B (ask forwarding)———————————————————————————

  askSubmitAttempted(instance: InstanceRef, payload: unknown): void {
    this.scheduler.submitAttempted(instance, payload);
  }

  askTurnEnded(instance: InstanceRef, finalText: string): void {
    this.scheduler.turnEnded(instance, finalText);
  }

  /**
   * ask Internal progress observation:**purely communicated**,
   * and askStats → usage-updated the same behavior — no change, no entry
   * inputHash, replay not more than it.
   * The amount is equal to the amount, the late arrival after the settlement to the observation only loses the event (there is no account to enter), not given the completed run The Long Hole.
   */
  askProgress(instance: InstanceRef, progress: AskProgress): void {
    if (this.runSettled) return;
    this.record({ type: "node-progress", instance, ...progress });
  }

  askStats(instance: InstanceRef, stats: AskStats): void {
    this.scheduler.noteStats(instance, stats);
    this.spentTokens += stats.tokens;
    // The amount cannot only be createRun(0) A time to write: No time to write resume Restore the zero volume.
    // As soon as you add up, persistence, and before the event — the incident
    // load and list values are produced in the same synchronous step, both
    // of which are always equal.
    this.journal.updateRunUsage(this.runId, this.spentTokens);
    // Arrived after the settlement straggler stats (actual actor The quantity is turn After the analysis, the last
    // ask of stats often late complete/cancel not to report the incident —
    // the incident was added run-settled after that,
    // Not expected ( run-settled It must be the event flow last). only accounting after the settlement + noteStats
    // The nodes are filled journal Line update, not event), no more event. account is still in: can resume of run The quantity
    // continuous life cycles.
    if (this.runSettled) return;
    const tokens = stats.tokens > 0 ? { tokens: stats.tokens } : {};
    this.record({ type: "usage-updated", spentTokens: this.spentTokens, instance, ...tokens });
  }

  askFailed(instance: InstanceRef, error: WorkflowError): void {
    this.scheduler.failed(instance, error);
  }

  /**
   * Certainity Model Side Error: Not calculating the nodes,
   * The whole run using `stopped(provider)` to stop. run The calls arrived after payment `stop` of first-wins to ignore.
   */
  stopRun(error: WorkflowError): void {
    this.stop("provider", enrichProviderStopPhase(error, this.instancePhases));
  }

  /** run Level stagnation observation: only record; run The calls arrived after the settlement were ignored. */
  runStalled(info: RunStallInfo): void {
    if (this.runSettled) return;
    this.record({ type: "run-stalled", ...info });
  }

  // Three pure observations from adaptation parallel: the engine only record,
  // No decisions are made according to them. Run calls that have been
  // settled or the nodes have been settling after arriving are ignored —
  // it is a late observation
  // Falled journal Only one is finished run Growing out the tail.
  askWaiting(instance: InstanceRef, info: AskWaitInfo): void {
    if (this.runSettled || !this.scheduler.isLive(instance)) return;
    this.record({ type: "node-waiting", instance, ...info });
  }

  askExecuting(instance: InstanceRef): void {
    if (this.runSettled || !this.scheduler.isLive(instance)) return;
    this.record({ type: "node-executing", instance });
  }

  /**
   * The only engine to make decisions driver Observation: in flight ask of the subsidiary
   * Rewrite Workspace ⇒ Close import cache. Late observation ( run Or the nodes have been settled) ignored, with the two above the same posture.
   */
  askMutating(instance: InstanceRef): void {
    if (this.runSettled || !this.scheduler.isLive(instance)) return;
    closeImportCache(this.state, instance, "mutating-tool", this.scheduler.liveActorName(instance));
  }

  concurrencyChanged(change: ConcurrencyChange): void {
    if (this.runSettled) return;
    this.record({ type: "concurrency-changed", ...change });
  }

  // ——————————————————————————————— Internal ———————————————————————————————

  /** run The Class Failure first-wins): Method is engine-settlement.ts of settleFailed. */
  private failRun(error: WorkflowError): void {
    settleFailed(this.state, error);
  }

  /**
   * The site number**The only**The point of creation ( createActor / admitAsk The first line / worldRead / report / artifact All of
   * Sync through it), therefore, is also the only record point of the instance’s birth stage: this line always calls the same in the script tick in the execution,
   * The incident is not necessary — ask of `node-queued` will be hold the
   * rules are delayed until the next sign is issued.
   */
  private nextOrdinal(siteId: string): number {
    const next = (this.ordinals.get(siteId) ?? 0) + 1;
    this.ordinals.set(siteId, next);
    if (this.currentPhase !== undefined)
      this.instancePhases.set(refToString({ siteId, ordinal: next }), this.currentPhase);
    return next;
  }

  private assertRunning(op: string): void {
    if (this.runSettled)
      throw (
        this.runFailure ??
        new WorkflowError("Cancelled", `Run already settled; ${op} is no longer accepted.`)
      );
  }

  private runError(): WorkflowError {
    return this.runFailure ?? new WorkflowError("Cancelled", "Run already settled.");
  }

  /**
   * Every event is falling journal (dwf_event, Permanent and continuous driver.emit The outlet ( Boundary C, in real time).
   *
   * The only leak of all events, the birth stage is also supplemented here ({@link stampBirthPhase}). Two routes have been made
   * must be**The same object**: bootstrap of `createJournalSequenceCapture` According to the reference equal check number.
   */
  private record(event: RunEvent): void {
    const stamped = this.stampBirthPhase(event);
    this.journal.appendEvent(this.runId, stamped);
    this.driver.emit(stamped);
  }

  /**
   * actor of `actor-created` by actor The checklist,
   * The nodes `node-queued` by instance Check it out. It’s hit on cache `node-settled { cached: true }` Likewise according to
   * instance — no nodes in life queued, that one settle it was his birth.
   * The rest of the events returned as originally:
   * 10 points of launch zero change of the moderators, reducer The followers `actorSiteId` The precedent is brought forward.
   */
  private stampBirthPhase(event: RunEvent): RunEvent {
    if (event.type === "actor-created") {
      const phaseName = this.instancePhases.get(refToString(event.actor));
      return phaseName === undefined ? event : { ...event, phaseName };
    }
    if (event.type === "node-queued") {
      const phaseName = this.instancePhases.get(refToString(event.instance));
      return phaseName === undefined ? event : { ...event, phaseName };
    }
    if (event.type === "node-settled" && event.cached === true) {
      const phaseName = this.instancePhases.get(refToString(event.instance));
      return phaseName === undefined ? event : { ...event, phaseName };
    }
    return event;
  }
}


/**
 * to `ProviderStop` The subcontracting agency that stops**The birth stage**: driver Only know actor ref, Only the engine knows the stage`instancePhases`,
 * With the incident `phaseName` The same table. no providerStop, no subagent, or should ref Born in
 * any of `phase()` before the label → Returning as it was.
 */
function enrichProviderStopPhase(
  error: WorkflowError,
  instancePhases: ReadonlyMap<string, string>,
): WorkflowError {
  const details = error.providerStop;
  if (details === undefined || details.subagent === undefined || details.phase !== undefined) {
    return error;
  }
  const phase = instancePhases.get(details.subagent);
  if (phase === undefined) return error;
  return new WorkflowError(error.code, error.message, {
    providerStop: { ...details, phase },
    cause: (error as { cause?: unknown }).cause,
  });
}
