/**
 * Engine boundary types.
 *
 * This module is pure types + structured errors + the shared vocabulary; the three boundaries are treated as a contract:
 * - Boundary A (host API): the sandbox script facade shim, called {@link WorkflowHostApi}.
 * - Boundary B (driver port): the engine core (deterministic state engine) drives down through {@link WorkflowDriver},
 *   and the driver reports progress upward through {@link WorkflowReportSink}.
 * - Journal: {@link JournalStorePort} exposes storage methods for run/actor/node/event records,
 *   memory and future SQLite are both natural. (Synchronous methods match node:sqlite's DatabaseSync and keep the core deterministic.)
 */

import type {
  ArtifactContentOp,
  ArtifactOp,
  ArtifactPresetOp,
  WorldReadOp,
} from "../facade/registry.js";
import type { AskProgress, AskStats } from "./ask-observation-types.js";
import type { WorkflowErrorCode } from "./error-codes.js";

// ————————————————————————————————————————————————————————————————
// The identity ( identity)
// ————————————————————————————————————————————————————————————————

/**
 * The identity of an ask instance: site id × the site ordinal.
 * The nth subsequent `ask("ask#3", …)` call is e.g. `ask#3@n` (ordinal starts at 1).
 */
export interface InstanceRef {
  siteId: string;
  ordinal: number;
}

/** Actor identity: creation site × ordinal (same as InstanceRef, but the word is actor, not ask). */
export interface ActorRef {
  siteId: string;
  ordinal: number;
}

/**
 * Opaque actor handle for scripts. On the script side, `Agent` just holds a thin wrapper around it.
 * The engine maps its internal ActorId back to {@link ActorRef}; the format is not visible to scripts, but is stable and parseable.
 */
export type ActorId = string;

/** Renders InstanceRef / ActorRef to a stable string `site@ordinal`, for logs and handles. */
export function refToString(ref: InstanceRef | ActorRef): string {
  return `${ref.siteId}@${ref.ordinal}`;
}

// ————————————————————————————————————————————————————————————————
// persona / ask message
// ————————————————————————————————————————————————————————————————

/**
 * Colded actor persona, given to {@link WorkflowDriver.createActorSession}.
 *
 * Read-only tool configurations prevent subagents from modifying files.
    * Subagents run with appropriate toolsets according to workflow configuration.
 * Is it registered submit_result by driver Combined site map determined (all) untyped of actor not registered,
 * Not expressed here — preserve persona; only describe identity.
 */
export interface PersonaSpec {
  name?: string;
  system?: string;
  /**
   * The tools this actor is offered (`agent(name, { tools })`, specs/dynamic-workflows.md
   * "Per-actor tool lists"): an allowlist the host intersects with the parent task's ceiling.
   * Absent keeps every tool the actor would otherwise get. Validated in `persona.ts`.
   */
  tools?: string[];
  /**
   * `agent(name, { isolation: "worktree" })`: the actor runs in its own Host-managed Git worktree
   * (specs/worktrees.md, "Dynamic workflow actors"). Validated in `persona.ts`.
   */
  isolation?: "worktree";
  /**
   * `agent(name, { model })`: this actor is pinned to one user-configured provider/model, named
   * as a provider-qualified selection (`providerId/modelId`), so one run can span providers
   * (specs/dynamic-workflows.md, "Per-actor model"). Absent keeps the run's model resolution.
   * Validated in `persona.ts`.
   */
  model?: string;
}

/** An isolated actor's worktree, written by the host driver before the actor's runtime exists. */
export interface ActorWorktree {
  path: string;
  branch: string;
  baseCommit: string;
}


/**
 * Single time ask the outgoing message: instruction body + or typed + typed The time schema (The structure is not transparent to the core
 * Only transmitted {@link ValidateFn} and driver of schema and the end). schema by schema The synthetic side is produced,
 * The core never interpretes its shape.
 */
export interface AskMessage {
  instructions: string;
  typed: boolean;
  schema?: unknown;
}

// ————————————————————————————————————————————————————————————————
// The Examination ( validation)
// ————————————————————————————————————————————————————————————————

/**
 * A single test breach, designed for repair of tool_result The model can be read: JSON path + Expectations + is true.
 * and schema Submodules share the same type (parallel development period each declaration, unified after landing to schema/types).
 */
export type { Violation } from "../schema/types.js";
import type { Violation } from "../schema/types.js";

/**
 * Injected test functions:`(schema, value) => List of irregularities`(The empty list is passing). the real scanner is passed by another
 * one agent It is accomplished ( src/schema/), The core relies only on this minimum contract, never import Their realization.
 */
export type ValidateFn = (schema: unknown, value: unknown) => Violation[];

/** each of ask Statistical specifications of the site: whether typed and their schema. untyped No site schema. */
export interface AskSpec {
  typed: boolean;
  schema?: unknown;
}

// ————————————————————————————————————————————————————————————————
// Statistics / The Budget
// ————————————————————————————————————————————————————————————————

/** There are two reasons for importing cache closing: the sub-agent rewrite tool, live of `world.run`. */
export type ImportCloseCause = "mutating-tool" | "world-run";

/**
 * run the maximum capacity level, submit fixed and stored dwf_run; Now only to the world,
 * Cancellation is the only control side.
 */
export interface Caps {
  maxConcurrency: number;
}

// The final structure is clear ( ProviderStop and clearly, run Stage level observation) living in run-terminal.ts, from here
// This document has arrived 400 Their customers, and their consumers, continue to types take it.
import type { ProviderStopDetails, RunStallInfo } from "./run-terminal.js";

export type { ProviderStopDetails, RunStallInfo };

// ————————————————————————————————————————————————————————————————
// Structural errors ( errors are first-class)
// ————————————————————————————————————————————————————————————————

export type { WorkflowErrorCode } from "./error-codes.js";

/**
 * The value does not match the structural ratio of the pair (which side changes) `expected`, This entry is `got`.
 * checked resume: the person who is rejected needs these two values, not
 * from message I am right — process judgment and demonstration
 * You should not rely on the wrong text.
 */
export interface WorkflowErrorMismatch {
  expected: string;
  got: string;
}

/** Wrong sorting form, falling journal (dwf_node.error_json / dwf_run.failure_json). */
export interface WorkflowErrorJson {
  code: WorkflowErrorCode;
  message: string;
  violations?: Violation[];
  finalText?: string;
  mismatch?: WorkflowErrorMismatch;
  /** only when `code === "ProviderStop"` Time is present. */
  providerStop?: ProviderStopDetails;
}

/**
 * by trans Boundary A Structured errors with stability code with the option violations / finalText / mismatch,
 * Make the script side try/catch The upper layer can be processed according to the structure, without depending on the string matching.
 */
export class WorkflowError extends Error {
  readonly code: WorkflowErrorCode;
  readonly violations?: Violation[];
  readonly finalText?: string;
  readonly mismatch?: WorkflowErrorMismatch;
  readonly providerStop?: ProviderStopDetails;

  constructor(
    code: WorkflowErrorCode,
    message: string,
    extra?: {
      violations?: Violation[];
      finalText?: string;
      mismatch?: WorkflowErrorMismatch;
      providerStop?: ProviderStopDetails;
      cause?: unknown;
    },
  ) {
    super(message);
    this.name = "WorkflowError";
    this.code = code;
    if (extra?.violations !== undefined) this.violations = extra.violations;
    if (extra?.finalText !== undefined) this.finalText = extra.finalText;
    if (extra?.mismatch !== undefined) this.mismatch = extra.mismatch;
    if (extra?.providerStop !== undefined) this.providerStop = extra.providerStop;
    if (extra?.cause !== undefined) (this as { cause?: unknown }).cause = extra.cause;
  }

  /** Transformed into a sequentiable form journal. */
  toJSON(): WorkflowErrorJson {
    const json: WorkflowErrorJson = { code: this.code, message: this.message };
    if (this.violations !== undefined) json.violations = this.violations;
    if (this.finalText !== undefined) json.finalText = this.finalText;
    if (this.mismatch !== undefined) json.mismatch = this.mismatch;
    if (this.providerStop !== undefined) json.providerStop = this.providerStop;
    return json;
  }

  /** from journal Recovery of the record ( replay Use the fate in the failure nodes). */
  static fromJSON(json: WorkflowErrorJson): WorkflowError {
    return new WorkflowError(json.code, json.message, {
      violations: json.violations,
      finalText: json.finalText,
      mismatch: json.mismatch,
      providerStop: json.providerStop,
    });
  }
}

// ————————————————————————————————————————————————————————————————
// Boundary A: host API (The sandbox script calls)
// ————————————————————————————————————————————————————————————————

/**
 * Read-only World Read Operations journal). Words by world-read
 * registration is promoted — add a word to give
 * `facade/registry.ts` Add a line, here there is no need to change (see the container key description at the top of the module).
 */
export type { WorldReadOp };

/**
 * The user’s product op (The wordboard is promoted by the product register, see `facade/registry.ts`).
 * `ArtifactContentOp` go to {@link WorkflowHostApi.publishArtifact}(The effect, by driver),
 * `ArtifactPresetOp` go to {@link WorkflowHostApi.declareArtifact}(Declaration, without driver).
 */
export type { ArtifactContentOp, ArtifactOp, ArtifactPresetOp };

/**
 * Reference to the product of the script ( facade of `ArtifactRef`): id + This version is published.
 * The content of members promise to fulfill it.
 */
export interface ArtifactRef {
  id: string;
  version: number;
}

/**
 * A product version of the stock form (`dwf_node.result_json` the form; shared The side is zod and mirror).
 *
 * The content members share one form with the pre-set members, each filling only the half of their own: the content is `bytes`/`uri`/`sourcePath`,
 * Prepared is `spec`. Bytes **never** entered journal — `uri` points to
 * the tool-artifact store, that is the house of the bits.
 */
export interface ArtifactVersionRecord {
  id: string;
  kind: ArtifactOp;
  /** from 1 Pre-proclamation is permanent 1 (No version of the statement, it’s only one time). */
  version: number;
  title?: string;
  description?: string;
  /** The content of members MIME Type (extended list or `opts.contentType`). */
  contentType?: string;
  /** The number of bits of the members. */
  bytes?: number;
  /** store Returned `orvlet-artifact:// ...` (the content member). */
  uri?: string;
  /** Workspace-relative original path (`file` only exists there, where it is rendered as "shown on workspace"). */
  sourcePath?: string;
  /** Prepared members spec (normalized form; the engine's canonicalJson no longer repeats declarations). */
  spec?: unknown;
  /** Publication timestamp (epoch milliseconds). Written by the driver / host—the engine has no clock. */
  publishedAt?: number;
  /**
   * This id is the delivery sequence for this run. **The engine** owns it,
   * not the driver: it increments by id—once a version lands, later versions continue regardless of whether they are marked `primary`.
   */
  primary?: true;
}

/**
 * Driver request to publish product content (Boundary B).
 *
 * `version` is set by **the engine** before dispatch (the number of already-completed ids in the journal + 1) and passed down,
 * not to let the driver assign its own number: the driver should not know the journal format, and the store must carry `toolCallId`
 * (each version is one byte). Choose one of `path` / `content`; the driver then applies the matching `op`.
 */
export interface ArtifactPublishRequest {
  runId: string;
  siteId: string;
  ordinal: number;
  op: ArtifactContentOp;
  id: string;
  version: number;
  /** `file`: Workspace-relative path. */
  path?: string;
  /** `markdown`: the original. */
  content?: string;
  /** The script was given `opts` (the shape used by the test driver). */
  opts?: unknown;
}

/**
 * host API: lowered The script facade shim Cross sandbox border surfaces called. all can be ordered, distinctive.
 * `createActor` Return to untransparent sentences; session creation occurs at the first live dispatch Inertia is completed.
 *
 * `worldRead` It is brought**Location of Parameters**, Not according to op customized payload The objects:`files.grep(pattern, glob?)`
 * and `git.diff(base?, path?)` It is a lot,`git.status()` No signature, no signature; and payload Objects
 * It will be “take” op: the branch is moving lowering — that is exactly
 * the most zero-changed place in the new original language. Lowering is
 * only the way it is revealed,
 * each of op The number and the test returns driver (He knows one base ref How long is the side.)
 */
export interface WorkflowHostApi {
  createActor(siteId: string, name?: string, persona?: string | PersonaSpec): ActorId;
  ask(siteId: string, actor: ActorId, instructions: string): Promise<unknown>;
  worldRead(siteId: string, op: WorldReadOp, args: unknown[]): Promise<unknown>;
  /**
   * Publish a medium result. **Immediately forgotten (synchronous signature,
   * no return value) but there is a site, to fall journal** — this combination
   * It is report All of the designs, both and half are forced: the script publishes a discovery, nothing can be done await; while
   * run Panel and completion notification resume You can’t show the same discovery twice, so you must journal.
   *
   * none driver Returning: the engine falls in the core nodes, the incident (or in the replay The end of the day (the end of the time).
   */
  report(siteId: string, item: unknown, artifactId?: string): void;
  /**
   * The control flow passed one `phase("…")` Sign: Sync, No Return Value, No driver to return,**not falling journal to**:
   * The engine is only one `phase-entered` The incident ended.`name` by lowering Remove from the literal volume and go to the two ends of the empty.
   */
  enterPhase(name: string): void;
  /**
   * Publish one**Content of Products**(`artifact.file` / `artifact.markdown`). The effect: by driver Punish the bits
   * store, falling one line journal, Successful realization {@link ArtifactRef}, failed**can catch Land rejected**.
   *
   * and `worldRead` The same rules:`args` It is the scripture call point (`[id, path, opts]`), lowering as originally
   * Packaging, this level is only used by the central trading engine itself id (The upper limit and the version number require it), the rest is transferred to driver.
   */
  publishArtifact(siteId: string, op: ArtifactContentOp, args: unknown[]): Promise<ArtifactRef>;
  /**
   * Declaration of one**Prepared Products**(`artifact.chart` / `table` / `metrics` / `board`). synchronization, no return value,
   * **without driver**: A statement is not expected, the engine is tested in the core spec, The breakdown and the incident ended.
   *
   * The failure (spec illegal / same id otherwise spec / over the limit
   * (all)) failRun — void, no rejection of the trail, with
   * `report` The same argument.
   */
  declareArtifact(siteId: string, op: ArtifactPresetOp, args: unknown[]): void;
  log(message: string): void;
}

// ————————————————————————————————————————————————————————————————
// Boundary B: driver port
// ————————————————————————————————————————————————————————————————

/** a actor Opaque citation for session (production side) orvlet session id). */
export interface SessionRef {
  readonly id: string;
}

/** The core one time submit Trying to make a judgment respondToSubmit Send to driver. */
export type SubmitVerdict =
  | { kind: "accept" }
  | { kind: "reject"; violations: Violation[] }
  | { kind: "nudge" };

/**
 * Down to the port: core request driver The core is the pure certainty state machine, the side effects and progress return are driver.
 * journal and emit Hanged on driver The core passes `driver.journal` do it
 * journal Decisions and Acceptance `driver.emit` do it Boundary C and out.
 */
export interface WorkflowDriver {
  /**
   * Getting one actor Session.`seed` **Only if it should actor Consumed ≥1 Introduction to ask Present in article**
   * (amend-resume Closing the record, see {@link ActorSessionSeed}): driver The source meeting must be held before returning
   * The previous `messageCount` messages are copied into a newly shaped
   * session, and this step is required **idempotent** — target session
   * skips when content is available
   * After the collapse resume Hanging the same session id The situation (session) id by driver by (runId, actorRef) It is clearly made).
   *
   * Optional parameters: There are driver Less to write a form TS Legally, without seed driver (fake,
   * pure replay Testing) can be directly ignored.
   */
  createActorSession(
    actor: ActorRef,
    persona: PersonaSpec,
    seed?: ActorSessionSeed,
  ): Promise<SessionRef>;
  startAsk(session: SessionRef, instance: InstanceRef, message: AskMessage): void;
  respondToSubmit(instance: InstanceRef, verdict: SubmitVerdict): void;
  cancelAsk(instance: InstanceRef): void;
  /**
   * A world of reading.`args` It is a script call**Location is true**, lowering packaging, without any check;
   * each of op The number and the real exam driver (see {@link WorkflowHostApi.worldRead}).
   */
  executeWorldRead(op: WorldReadOp, args: unknown[]): Promise<unknown>;
  /**
   * Publish a content product byte: test form,
   * Parsing workspace relative paths (cross-border rejection), bytes (reading) cap+1 Detection, excess rejection without interruption), according to extension name
   * contentType, Writing tool-artifact store, Return to the record.
   *
   * **Optional**: pure replay / fake No installation store There is no file system. the engine is absent
   * `ArtifactStoreUnavailable` rejecting the nod — a loud name fails, not
   * quiet down (pre-set members do not
   * It’s affected. They can’t be affected driver).
   */
  executeArtifactPublish?(request: ArtifactPublishRequest): Promise<ArtifactVersionRecord>;
  journal: JournalStorePort;
  emit(event: RunEvent): void;
  /**
   * run Resource Release After Liquidation: Engine on Three Final Routes ( complete / cancel / fail)recorded `run-settled`
   * It is a good time for production driver Here for each actor runtime Running app Close the same chain on the session
   * (runtime of `closeBrowserSession`: beginShutdown + node_repl Session Release + The browser session is closed
   * and Clear Session Tables; Flying ask At this moment have been cancelAsk Cancelled and optional: fake / pure replay Installation is not released
   * of things.
   */
  dispose?(): void;
}

/**
 * One time flying ask The model request is**Wait**:
 * - `cause: "slot"`: The following request is in the line before the access gate of the process level ( driver of `tryAdmit` No fields; no fields are left.
 *   It also covers an actor waiting for a free slot of its provider's Parallel requests limit before
 *   its turn starts (specs/local-model-agent-aids.md "Parallel request slots").
 * - `cause: "memory"`: the actor's model is served from this Mac and the actor waits for free memory
 *   before its turn starts (specs/local-model-agent-aids.md).
 * - `cause: "backoff"`: runner It has been tested (`model_retry_scheduled`), with reason / attempt / delayMs / retryAfterMs.
 *   `reason` is contracts `ModelRetryReason` The value (`rate_limited` / `provider_overloaded` / `server_error` /
 *   `network_error` / `timeout` / `stream_idle_timeout` / `stale_connection` …),
 *   The package is not import contracts It is open to the string.`delayMs` It is relatively: the engine has no clock.
 */
export interface AskWaitInfo {
  cause: "slot" | "backoff" | "memory";
  reason?: string;
  attempt?: number;
  delayMs?: number;
  retryAfterMs?: number;
}

/** Process level cap Causes of change. */
export type ConcurrencyChangeReason =
  | "rate_limited"
  | "provider_overloaded"
  | "recovered"
  | "idle_reset";

/**
 * The governor to some provider key of cap Adjusting, to each one key Flying or Waiting ask of run
 * (Process Level Facts: run a lot is acceptable — journal can explain
 * this run: why is it slow?”
 */
export interface ConcurrencyChange {
  /** provider key (`${providerId}/${modelId}`). */
  key: string;
  previous: number;
  next: number;
  reason: ConcurrencyChangeReason;
  lastGood?: number;
  lastBad?: number;
  /** with Retry-After The limit flow: the time of the new shipping freezing (relative amount). */
  cooldownMs?: number;
}

/**
 * to the surface: driver Turn the session progress back to the core. core realizes this interface (production side) driver holding its reference;
 * The first stage of the test is directly performed"model"Use these methods).
 */
export interface WorkflowReportSink {
  /** once submit Testing; Core Testing respondToSubmit Return to judgment. */
  askSubmitAttempted(instance: InstanceRef, payload: unknown): void;
  /** A Round turn Ended and not submitted: core decision nudge, or according to finalText The settlement untyped ask. */
  askTurnEnded(instance: InstanceRef, finalText: string): void;
  /**
   * once turn Process Monitoring: The Engine Only
   * `record()` becoming `node-progress`, No decision according to it.**It must be first the same time turn of askStats Called**
   * — the sequence of the two events is read contract. Run calls arrived
   * after the settlement were ignored.
   */
  askProgress(instance: InstanceRef, progress: AskProgress): void;
  /** Statistics of use: cumulative run Use and broadcasting usage/instance to update. */
  askStats(instance: InstanceRef, stats: AskStats): void;
  /** driver The side cannot recover the error, and it is ask for failure. */
  askFailed(instance: InstanceRef, error: WorkflowError): void;
  /**
   * Confirmation Model Side Error:**No**The settlement
   * The node, but the whole run using `stopped(provider)` Stop in flight ask All of abort, and cancel with )
   * `error.code` must be `ProviderStop`. run The calls arrived after the settlement were ignored.
   */
  stopRun(error: WorkflowError): void;
  /** run Level stagnation observation: engine only `record()`. */
  runStalled(info: RunStallInfo): void;
  /**
   * Three pure observations: the engine only `record()`, Do not make any decisions.
   * run Finished / Calls arriving after the nodes have been settled are ignored.
   */
  /** to be ask The following model request is waiting: Process level access gateway ( slot)or runner to escape ( backoff). */
  askWaiting(instance: InstanceRef, info: AskWaitInfo): void;
  /** to be ask A model request was actually issued (`model_request_started`, Not before entering executing). */
  askExecuting(instance: InstanceRef): void;
  /**
   * to be ask of the subsidiary**nearby**Execute a tool that will rewrite workspace:
   * The engine according to this is closed to import cache. This is the
   * only engine that can be made to make decisions driver observed — cache's
   * answer is to advance the world
   * After the first writing, the world does not exist.The tool has not yet been handed up and it is not published PreToolUse after that, handler before it,
   * So the door is closed before the first bit is closed. run Finished / Calls arriving after the nodes have been settled are ignored.
   */
  askMutating(instance: InstanceRef): void;
  /** The process management system has been adjusted run where provider key of cap. */
  concurrencyChanged(change: ConcurrencyChange): void;
}

// ————————————————————————————————————————————————————————————————
// Boundary C: run event
// ————————————————————————————————————————————————————————————————

/**
 * Type of nodes: ask, world-read, world-run or report (The latter three are no actor, none actorSeq).
 * `world-run` is the journal implementation of the order of world.run —
 * mechanism and world-read completely composed, one single
 * It is for the purpose of auditing the face of honesty (the effect should not be hidden to read).
 * `report` there is journal but it is not a nod in both pictures — it is
 * progress and not sequence.
 * `artifact` is**User Product**one publication or declaration, together with
 * `report` There is no nodes in the community: the delivery is not a step that others can wait.⚠ and `RunSettlement.artifact`
 * (The top return value) does not matter.
 */
export type NodeKind = "ask" | "world-read" | "world-run" | "report" | "artifact";

/**
 * a world-read / world-run The nodes**There are boundaries**The entrance (`dwf_node.input_json`).`args` according to location
 * Received, but after sequencing over {@link WORLD_READ_INPUT_MAX_BYTES} The time for a pre-setting line
 * `truncated` — the audit face is better to say honestly “disclosed” and
 * not to put one 200 KB of `node -e` whole code is in
 * A high frequency reading table.
 */
export interface WorldReadInput {
  op: string;
  args: unknown[];
  truncated?: true;
}

/** `WorldReadInput` The upper byte limit after the sequence ( 4 KB). */
export const WORLD_READ_INPUT_MAX_BYTES = 4096;

/** The Node Resolution Results. replay Fate through the incident `cached` Signs are distinguished, not joined here. */
export type NodeOutcome = "ok" | "failed" | "cancelled";

/**
 * run The life cycle state: Three terminals:
 * - `completed`: The script return;
 * - `errored`: screenshot error (screenshot mistake, engine contract
 *   violation) — must not resume, only can `resume_from` to be modified;
 * - `stopped`: run It is stopped (`RunStopReason`), **All can resume**.
 *
 * The Physical `dwf_run.status` It is the old five (`failed` / `cancelled`)Not to move: here is**The logic**The word,
 * The image between the new and old only lives SQLite In the storage code ( adapters `dwf-journal-codecs.ts`).
 */
export type RunStatus = "pending" | "running" | "completed" | "errored" | "stopped";

/**
 * run Why to stop:`user`(The user cancelled/ `model`(The main agent TaskStop)/ `provider`(The secure model side
 * the mistake, see `ProviderStop`)/ `interrupted` (the process of holding
 * died, the sandbox collapsed / super time / the agreement damaged — on the
 * host side,
 * Running is likely to be good/ `superseded`(was once AmendWorkflow Stop and replace id in `supersededBy`;
 * **must not resume** — the life is the successor).
 */
export type RunStopReason = "user" | "model" | "provider" | "interrupted" | "superseded";

/**
 * run The incident dictionary ( Boundary C). Each state migration is worth observing is a event.
 * `compaction` for the upper-to-down compression of reserves — v1 never
 * deliver, only occupy the place to join in the future in a
 * non-destructional manner.
 */
export type RunEvent =
  | { type: "run-started"; runId: string; caps: Caps }
  /**
   * Started run this round: `inputId` is the parent session's
   * turn inputId for the run (the engine directly generates UUID v7). **Written only once when constructing the run**, following the first
   * `run-started`; on resume, `run-started` is not sent again—the sub-step of the same run always hangs on the same
   * message; the SQL written to the database: the point lives in the journal event, not in the `dwf_run` table (do not deliberately migrate).
   * `phaseNames` is the workflow declaration's phase table (a sequence of statements), filled in by the submitter from the causal graph; the sidebar mini-orbit renders the frontend
   * site from it. Only once,
   * freely rebuilt; with no script `phase()`, the marker is absent.
   * `subagentModel` is the model on which this run's subagent runs, in the standard form `providerId/modelId[$reasoningLevel]`. As with the shell point, the stage table, and the host data: the engine **never reads it**,
   * only when constructing the run is the main narrative written; on resume, the same sequence is read from the same event
   * (Sub-Actor Session: press 'Brunfield' > resume pin > the parent session model is an optimistic bootstrap of
   * workflow-actor-model.ts). Also zero SQL—not in the `dwf_run` column. If absent, the agent runs on the session model.
   * `phaseAlongside` and `phaseNames` are **matched by position**: `phaseAlongside[i]` is the other stages of the run that are still
   * running when entering `phaseNames[i]` (the bottom point is on the same page); the sidebar renders two parallel tracks from `phaseNames` as two
   * lines; if no phases run in parallel, it is absent—absence means "this path is a straight line."
   * `scriptPath` is the script **file** from which this run was built (the absolute path). Like `subagentModel`, the engine never reads it; only when building the run is that
   * life recorded once, with zero SQL; the host reads the same sequence from the head of the event; on a second read the run does not edit the script
   * file (projects that cannot be written into the draft, runs initiated before this feature); therefore the model side falls back to the old text submitted inline.
   */
  | {
      type: "run-launched";
      inputId: string;
      toolCallId?: string;
      parentSessionId?: string;
      phaseNames?: string[];
      subagentModel?: string;
      scriptPath?: string;
      phaseAlongside?: number[][];
    }
  /**
   * `phaseName` Recorded the last time when the instance was born `enterPhase` The designated stage name.
   * appeared only now **the birth event** on — actor of `actor-created`,
   * The nodes `node-queued`, ♪ And hit cache ( replay / amend-resume)Time replaced queued of
   * `node-settled { cached: true }`; The rest `node-*` The incident does not bring, reducer The followers `actorSiteId`
   * The precedent is carried forward. mark the previously born instances the whole key is absent.
   *
   * It is**not**The current stage of the incident: node-queued may be hold The rule is delayed to the next sign
   * It was only after it was issued, and the time of birth was in the previous stage.
   */
  | {
      type: "actor-created";
      actor: ActorRef;
      name?: string;
      persona?: PersonaSpec;
      phaseName?: string;
    }
  | {
      type: "node-queued";
      instance: InstanceRef;
      kind: NodeKind;
      actor?: ActorRef;
      actorSeq?: number;
      phaseName?: string;
      /**
       * The author's instructions **The beginning** {@link INSTRUCTIONS_HEAD_MAX_CHARS} one character (both ends empty, not missing the number),
       * only when asked. The only answer on the event track is "What this subagent is doing": the full command is only alive in
       * `dwf_node.input_json`, and read it (run the details, GetWorkflowRun). Do not read the table for a summary.
       *
       * Take is the **time of access** command, which is the engine-side note added beforehand—it is the engine, not the author.
       */
      instructionsHead?: string;
    }
  | { type: "node-dispatched"; instance: InstanceRef }
  | { type: "node-repairing"; instance: InstanceRef; attempt: number; violations: Violation[] }
  | { type: "node-nudged"; instance: InstanceRef }
  /**
   * Three observation events from adaptation. and escalation The family:
   * The engine core does not make any decisions according to them, they are just driver / The controller observed the facts by the engine `record()` Falled
   * journal + and out.`node-waiting` ⇄ `node-executing` is dispatched after that, settled The previous ring
   * (`executing` This becomes**can be observed**Not changing the nodes journal Recorded
   * (Not to write dwf_node).
   */
  | ({ type: "node-waiting"; instance: InstanceRef } & AskWaitInfo)
  | { type: "node-executing"; instance: InstanceRef }
  | ({ type: "concurrency-changed" } & ConcurrencyChange)
  | {
      type: "node-settled";
      instance: InstanceRef;
      outcome: NodeOutcome;
      cached?: boolean;
      error?: WorkflowErrorJson;
      /** only `cached: true` Time Present: No Node in Fate queued, This is her birth event. */
      phaseName?: string;
    }
  /**
   * one one ask in one time turn Progress in the analysis.
   * and escalation / the observation of the people: **the engine core does
   * not explain it**, only `record()` — it does not change any measurement
   * Decisions and not entering inputHash, replay Not like it, at the same time turn The two arrangements of events are loadable:
   * This article before `usage-updated`, So those who read the new dose must have read the progress that it has earned.
   */
  | ({ type: "node-progress"; instance: InstanceRef } & AskProgress)
  /** run grade token The total amount of the amount is transferred directly ( journal of spent_tokens Synchronize writing, the two are always equal). */
  | {
      type: "usage-updated";
      spentTokens: number;
      /** The ask that spent `tokens` this round (additive; absent in older journals). */
      instance?: InstanceRef;
      tokens?: number;
    }
  | { type: "log"; message: string }
  /**
   * amend-resume: the import cache is closed: a particular live agent is near
   * Rewrite Workspace (`cause: "mutating-tool"`, `actorName` is a valid name, or a `world.run` live execution
   * (`cause: "world-run"`). At most one per run; after the modified run collapses, resume — the door was closed — this is
   * the closed **only** source of truth; it no longer comes from "there was a live ask", not modified, not a modified run, no tables can be closed, not released.
   */
  | { type: "import-cache-closed"; instance: InstanceRef; cause: ImportCloseCause; actorName?: string }
  /**
   * The control flow passed one `phase("…")` and mark. **No place, no place
   * journal no, no driver to return** — sign is not a step of work, it's just
   * "“Where to go” a moment.`name` It is the author’s original word (to the two ends of the empty, with the analyst steering stage id The key is the same;
   * `ordinal` According to the name,**Every time the value is given**: The same name comes again +1, The analyst also read the second same name
   * back to side. resume When the script runs will rewrite the prefix again (no) journal The consumer can only be immunized.
   */
  | { type: "phase-entered"; name: string; ordinal: number }
  /**
   * A publication of the middle result, each**Not jumped**of report Called a time ( replay in the silence of the fate,
   * Do not re-release run The same pathway (the same pathway) → bound Session Event → projected reducer),
   * The end is run The panel Results The area.
   *
   * `artifactId` this is present item: the product is provided with the
   * product (`report(item, "perf")`) — projects it
   * for this product `itemCount` Additionally, the sign hook The number changes to the number of signs.
   */
  | { type: "report"; instance: InstanceRef; item: unknown; artifactId?: string }
  /**
   * a**User Product**The new version is available: each content member successfully publishes one, each pre-set member actually falls
   * Declaration (idempotent) no-op no one. And report the same rules —
   * replay the fate does not regain, the cold regain journal to read.
   *
   * The Way of Success**Send this only**, Not a nod life cycle event ( node-queued / dispatched / settled).
   * and `report` The same argument is that the product is a delivery, not a step that others can wait, it is not a nod in both pictures.
   */
  | { type: "artifact-published"; instance: InstanceRef; artifact: ArtifactVersionRecord }
  /**
   * A single content-artifact publication failure (the node is set to `failed` and written to the journal; the script side can catch the rejection).
   *
   * **deliberately not reusing `node-settled{failed}`**: the consumer of the event would carry it into the event's `nodes[]` and request the corresponding node
   * in the site graph — but the artifact site is **not in any graph**. As soon as a node settles on such a site, at runtime
   * the panel shows an inexplicable "unknown node", and the diagram layer also reports an unknown node id. Publication failure therefore
   * needs its own event: it must be enough to render a failure card (id / type / structured error), without pretending to be a step
   * completion. On replay, failure records are **not replayed** (same as report / artifact-published).
   */
  | {
      type: "artifact-failed";
      instance: InstanceRef;
      id: string;
      op: ArtifactContentOp;
      error: WorkflowErrorJson;
    }
  | { type: "compaction"; actor: ActorRef }
  /**
   * a actor Upgrade the blocking problem to the main agent and stay at the time of yourself ask Waiting for the answer.
   *
   * **The engine core never causes these two events** — they are by driver
   * in implementation ask within the border (and repair /
   * nudge the same level, zero I/O The state machine does not perceive upgrades. why they still live in this dictionary: they go with
   * other run The two events are completely the same journal of dwf_event + driver.emit in real time, and the two
   * The form of the track `RunEvent` Definitions: Upgrade**Not to write dwf_node to**(Waiting is not the amount of work).
   */
  | {
      type: "escalation-raised";
      qid: string;
      actor: ActorRef;
      /**
       * actor of**Effective Name**(= `normalizePersona` after the `spec.name`, That is `actor-created`
       * The incident, and amend-resume The one used as a cache identity key.) anonymous actor The absence,
       * Not synthesizing the label — consumers decide on how to render
       * “unknown”.
       */
      actorName?: string;
      question: string;
      context?: string;
      /**
       * Question time ( epoch in a millisecond).**must fill**: The first question that the reader needs to answer is, “How long has this question been waiting?”
       * There is no other clock on the road — `dwf_event.time_created` only
       * when durable on that track, in real time
       * (driver.emit → progress sink → I can’t get it, let it UI The “local moment of receiving the incident” will be covered
       * When the Cold Start reboot the entire history, each question is shown as just mentioned.
       *
       * With a quick picture `pendingQuestions[].askedAt` **The same moment**(driver Take only once `Date.now()`,
       * The event and the stop record are shared), so the waiting time on the two readings is always consistent.
       */
      askedAt: number;
    }
  | { type: "escalation-resolved"; qid: string; answer: string }
  /** run Level stagnation observation (see {@link RunStallInfo}); run The calls arrived after the settlement were ignored. */
  | ({ type: "run-stalled" } & RunStallInfo)
  /**
   * `stopReason` only when `status === "stopped"` The time is present;`error` in `errored` Always present, in
   * `stopped` Just right `provider`(`ProviderStop`)and `interrupted`(`Interrupted`)in present.
   */
  | {
      type: "run-settled";
      status: RunStatus;
      stopReason?: RunStopReason;
      /** `stopReason === "superseded"` The time: Stop the book run The new amendment was made run. */
      supersededBy?: string;
      error?: WorkflowErrorJson;
    };

// ————————————————————————————————————————————————————————————————
// Journal Storage port + Recorded
// ————————————————————————————————————————————————————————————————

/** dwf_run The core is dependent only caps/status/failure; The rest is in the second phase). */
export interface RunRecord {
  runId: string;
  parentSessionId?: string;
  cwd?: string;
  /**
   * People gave run The Name (`CreateWorkflow` The optional `input.name`). Purely display metadata: the engine does not read it,
   * only when createRun the time scriptText / cwd give up the host's face
   * as a label — if you don't, it's a session
   * The listing is only a set of naked runId. The absence is not named (read the page on the bottom of the script, not re-writing).
   */
  name?: string;
  /**
   * Start this time run of CreateWorkflow The tool calls id. Purely host data: the engine does not read it, only in createRun
   * The time scriptText / cwd it is the only link point left after reboot —
   * `workflowRuns` projects through the process
   * Not to survive, tool card join, resume The notification point can only be returned from here.
   */
  toolCallId?: string;
  scriptText?: string;
  scriptHash?: string;
  /**
   * This time run The real ( saved workflow The declaration parameters have been validated and returned the default value).
   *
   * and `scriptText` The same level run **Identity**Part, not showing metadata: resume Restore the remaining
   * Never accept the new — change is another time run, the new confirmation
   * window must be gone. Absence (old NULL)
   * Interpreted as `{}`, Not repaired (unchanged) 6/7).
   */
  args?: Record<string, unknown>;
  /**
   * amend-resume of lineage The indicator: Ben run Which of the advances run The host metadata, the engine does not read it, only in createRun The rest of time
   * The data is modified **supersede** — new runId, new screenshots, front
   * drive zero touch — the only connection between the two sides
   * This is the indication: resume Replacement of the Cache (`port.resume` See it is rebuilt ImportedCache)and
   * UI The “continuation” run X"It is all from here. absence run Not modified (the vast majority) run).
   */
  resumedFrom?: string;
  caps: Caps;
  /** The cumulative token Use (observation and not control). */
  spentTokens: number;
  status: RunStatus;
  /** `status === "stopped"` Existence (existence when the old code is disappeared) ⇒ `user`, See the storage code). */
  stopReason?: RunStopReason;
  /** `stopReason === "superseded"` Time to be present: Replacement run The successor run (with it `resumedFrom` The two sides of the same side). */
  supersededBy?: string;
  failure?: WorkflowErrorJson;
  /** The top of the script returns the value. Present only for completed runs (`undefined` The product is the absence of the whole field). */
  result?: unknown;
}

/** dwf_actor The record, unique(runId, siteId, ordinal). */
export interface ActorRecord {
  runId: string;
  siteId: string;
  ordinal: number;
  name?: string;
  persona?: PersonaSpec;
  sessionId?: string;
  /**
   * actor What kind of model is actually used?`providerId/modelId`), by driver The side is written.
   *
   * Why not enter `persona`: persona The engine is there createActor The time synchronized is the frozen identity written, and the model is the host
   * The Father’s Meeting**At that time**The choice), the engine cannot be seen. divided into two fields, the identity and the host facts each have one author,
   * Who writes who is responsible.
   *
   * Why to drop: run the cost can be assessed, and resume can be
   * re-adjusted **the same** model — father session twice
   * Changing the main model and not leaving the same run The second half of the model ( pin, see bootstrap of
   * workflow-actor-model.ts).
   *
   * and `sessionId` The same membership.” driver The fields in possession: the engine putActor They are responsible for taking the value that is already
   * (see engine.ts of createActor and scheduler.ts of ensureSession), They never produce it themselves.
   */
  resolvedModel?: string;
  /**
   * The isolated actor's worktree (specs/worktrees.md, "Dynamic workflow actors"). Like `sessionId`
   * and `resolvedModel` it is driver-owned: the engine only carries it forward when it rewrites the
   * record, so a resumed run gives the actor the same checkout.
   */
  worktree?: ActorWorktree;
}

/**
 * The node is in the node. node is**when access**that is `running` The Lock (Bringing) actorSeq and inputHash),
 * Updated at the time completed/failed. The nodes that collapse in the implementation are journal there is left `running` The record,
 * resume by time recorded actorSeq position again live Sending (not as a completed result short route).
 *
 * **report nodes are the only exception to this “two-write” rule**: it is
 * written only once, and it is the book `completed` — access and
 * There is no settlement driver There is nothing that can fail in the middle.
 */
export type NodeRecordStatus = "running" | "completed" | "failed";

/**
 * dwf_node The record. unique(runId, siteId, ordinal); Yes ask Other is
 * unique(runId, actorSiteId, actorOrdinal, actorSeq). world-read and report of actor* and
 * actorSeq is free; report I am happy: once in writing status and constantly `completed`, `result` It is reported item,
 * `inputHash` covered this item (replay Defence at the time of fate).
 */
export interface NodeRecord {
  runId: string;
  siteId: string;
  ordinal: number;
  kind: NodeKind;
  actorSiteId?: string;
  actorOrdinal?: number;
  actorSeq?: number;
  inputHash: string;
  status: NodeRecordStatus;
  result?: unknown;
  error?: WorkflowErrorJson;
  stats?: AskStats;
  /**
   * The id of **User Product** (`dwf_node.artifact_id`). Two lines will carry it in the form `kind: "artifact"`
   * (the published/declared product), and the item labeled `kind: "report"` (what kind of preparation this item is).
   * The latter is the "Signal" = journal; "The Projection" is a constant drop point—each sign point is a line
   * `kind = report ∧ artifact_id = ?`. The rest is empty.
   */
  artifactId?: string;
  /**
   * **world-read / world-run Node is special**: This station
   * The actual implementation op and the truth,**There are boundaries**({@link WorldReadInput}).`inputHash` Just answering “the same entry?”
   * I can't answer “What is the input?” — workspace transcript to say
   * *what ran*, not only *something ran*.
   * Access is written (and `inputHash` The same time putNode), and calculated upsert Take it through; 0030 The previous and
   * ask / report / artifact All are absent.
   */
  input?: WorldReadInput;
  /**
   * **ask Node is special**: to be ask Total exchange (including repair / nudge The Round and submit After the end of the message,
   * to be actor session message log the length — a count offset, not news
   * id the area.
   *
   * driver The additional fields (and `stats` The family, the same way getNode + putNode Repeat the engine, engine
   * not produced count rather than id The area is because count The key nature is**Prefix copy without change**: Put the source session
   * Previous N Posts copy into a new meeting, news id all changed count It is not changed, it is copied ask Boundary value in new session
   * It is effective, that’s exactly amend-resume The foundation of the full-security translation cutting (and chain modification).
   */
  messageBoundary?: number;
}

/** A disappeared incident, sequence by appendEvent The single distribution. */
export interface StoredEvent {
  sequence: number;
  event: RunEvent;
  /**
   * The storage layer adds this event to the moment ( epoch The only clock in the event log of all “How long ago”:
   * The age of the day, the moment of the last action of the sub-agent, run How long it stands, it can only be counted.
   * Currently received by the reader `Date.now()` the bottom is wrong —
   * that will make the whole history of a week ago in a cold-weight set
   * ‘just’.
   *
   * Type-optional, so that the test of the port is achieved to replace the continued compilation; two**true**The realization ( SQLite of `time_created`
   * Memory and realized append The timing sign) must be filled and the contract test must keep this article.
   */
  timeCreated?: number;
}

/**
 * Number of events ( cursor = journal sequence). app On the side of the run details page according to this increase in the draw of events log:
 * A full return means that every double page is a full return journal Read into memory.
 */
export interface ListEventsOptions {
  /** Only back sequence **Strictly greater than**The value of the event. cursor is"The last one I have read sequence", Not a transfer. */
  afterSequence?: number;
  /** Maximum number of items returned on a single page; lack of limitless. */
  limit?: number;
}

/**
 * run The reason for the existence is the reason for the**A Writing**: The final state and the product are divided twice UPDATE,
 * The middle collapse creates one `completed` Products are not recovered run. The missing key means “Do not touch the column.”
 * (The engine `running` Writing the historical lines before the column was introduced is based on this literature).
 */
export interface RunSettlementRecord {
  /** and `status === "stopped"` It is written at the same time; the rest of the state is not included. */
  stopReason?: RunStopReason;
  /** and `stopReason === "superseded"` The same writing ( stopped The cover is rewrite and two parts will be lost). */
  supersededBy?: string;
  failure?: WorkflowErrorJson;
  result?: unknown;
}

/**
 * journal Storage port: storage, synchronization method, no SQL Remembrance – Memory is realized journal-memory.ts;
 * SQLite This port is shared with memory.The old test entrance has been Vitest Cleaning and avoiding production compilation depends on unproclaimed test frameworks.
 */
export interface JournalStorePort {
  createRun(record: RunRecord): void;
  getRun(runId: string): RunRecord | undefined;
  updateRunStatus(runId: string, status: RunStatus, settlement?: RunSettlementRecord): void;
  /**
   * Separate Persists token The amount ( run High frequency out of the settlement is written). unknown runId must be wrong;
   * Never touch status / failure — updates and run the conclusion is two
   * independent writing routes.
   */
  updateRunUsage(runId: string, spentTokens: number): void;

  putActor(record: ActorRecord): void;
  getActor(runId: string, siteId: string, ordinal: number): ActorRecord | undefined;
  listActors(runId: string): ActorRecord[];

  putNode(record: NodeRecord): void;
  getNode(runId: string, siteId: string, ordinal: number): NodeRecord | undefined;
  listNodes(runId: string): NodeRecord[];

  appendEvent(runId: string, event: RunEvent): StoredEvent;
  /**
   * by sequence Listing of events.`opts` The absence is the total amount (historical form); cursor / limit The time must be
   * Filter the storage layer, not to take the full amount of cutting again
   * — the reason for the page is not to put the whole page journal read
   * into memory.
   * Unknown runId with the cross cursor All returns to the empty number group (no mistake): projections and journal In the window of the competition,
   * client, take one that doesn’t exist yet cursor Return is normal time.
   */
  listEvents(runId: string, opts?: ListEventsOptions): StoredEvent[];
}

// driver Yes ask Observation Dictionary (Use of Use) + The progress is living ask-observation-types.ts (At the same time), here transfer exit to keep the reference path.
export {
  INSTRUCTIONS_HEAD_MAX_CHARS,
  LAST_TOOL_NAME_MAX_CHARS,
  LAST_TOOL_TARGET_MAX_CHARS,
} from "./ask-observation-types.js";
export type { AskLastTool, AskProgress, AskStats } from "./ask-observation-types.js";

// ————————————————————————————————————————————————————————————————
// Input of the cache ( amend-resume)
// ————————————————————————————————————————————————————————————————

// Imported cache data structures live in imported-cache-types.ts (This document is max-lines After the upper limit is dissolved), here transfer exit to keep the reference route.
export type {
  ImportedActorCandidate,
  ImportedAskEntry,
  ImportedRunCache,
  ImportedWorldEntry,
} from "./imported-cache-types.js";

/**
 * Session Torrent: Disagreement actor first live Delivered at the time {@link WorkflowDriver.createActorSession},
 * New session as a source session**All of the prefixed**The opening.
 */
export interface ActorSessionSeed {
  /** Record from session (ex-or earlier ancestor name) actor of the meeting). */
  sourceSessionId: string;
  /**
   * Copy Source Session How many Messages Before = The last is consumed ask of {@link NodeRecord.messageBoundary}.
   * count offset The cross prefix is copied without change, so this value is directly available in any connection to the chain that holds the session for the ancestors.
   */
  messageCount: number;
  /** The Attack Model pin (It’s a silent change of model pin to prevent mutation of identity). */
  resolvedModel?: string;
}

// ————————————————————————————————————————————————————————————————
// Policy Constant (part of this contract)
// ————————————————————————————————————————————————————————————————

/** within the nodes repair (The limit of the number of times: 3 The next. */
export const REPAIR_ATTEMPTS = 3;

/** turn Ended when not submitted nudge The maximum number: 1 The next. */
export const NUDGE_ATTEMPTS = 1;
