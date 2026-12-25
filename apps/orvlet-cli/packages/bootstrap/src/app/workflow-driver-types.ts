// ============================================================
// AgentRuntime-backed WorkflowDriver: Shared Types
// ============================================================
// Extracted from workflow-driver.ts to satisfy the oxlint max-lines limit (400) and keep the driver's dependency package
// (AgentRuntimeWorkflowDriverDeps), the runtime factory signature (ActorRuntimeFactory) and each actor session
// The SessionState operations were moved into this file, shared by workflow-driver.ts / workflow-driver-escalation.ts /
// The public ActorRuntimeFactory is still exported from workflow-driver.ts, and is also re-exported by workflow-driver-helpers.ts.
// This file contains only types, with zero runtime code.

import type {
  ExecutionPort,
  FileSystemPort,
  Logger,
  ModelRequestAdmission,
  SessionId,
  SubmitVerdict as ContractsSubmitVerdict,
  ToolArtifactStorePort,
  WorkflowEscalatePort,
  WorkflowSubmitPort,
} from "@orvlet/contracts";
import type { AgentRuntime } from "@orvlet/core";
import type {
  ActorSubmitProfile,
  ActorRef,
  ActorSessionSeed,
  InstanceRef,
  JournalStorePort,
  PersonaSpec,
  RunEvent,
  SessionRef,
} from "@orvlet/dynamic-workflow";
import type { ActorTranscriptStore } from "./workflow-actor-transcript.js";
import type { WorkflowClassifyPort, WorkflowDecidePort } from "./workflow-world-read.js";
import type { WorkflowGatePort } from "./workflow-world-gate.js";
import type { WorkflowConcurrencyPort } from "./workflow-concurrency-governor.js";
import type { ActorModelActivity, WorkflowClock } from "./workflow-driver-concurrency.js";
import type { WorkflowEscalationRegistry } from "./workflow-escalation-registry.js";

/** An external accounting promise. */
export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

/**
 * actor runtime Factories: granted session id / actor / persona / Session Level submit The port, producing a well-installed
 * child AgentRuntime. Injection submitPort Register for the session submit_result The tools ( core The registration gate is based on the port).
 *
 * “How to Build” runtime"Injection Point: Production Side Packaging createScriptWorkflowAgentRuntime (carry the real model adapter
 * with the whole deps); The test side is minimal deps bag + Screening model adapter. driver The body only controls the life cycle and the bridge.
 *
 * allowed to return Promise: The production side should be taken before returning actor Session Repository and Construction task link, while
 * `session_task_link.child_session_id` Yes `session(id)` There is FK, Therefore, the Building Session line must be preceded by the Construction link".
 * The engine ensureSession will await createActorSession, therefore await
 * natural safety here — the first ask
 * Before dispatch, session completed the application.
 */
export type ActorRuntimeFactory = (input: {
  sessionId: SessionId;
  actor: ActorRef;
  persona: PersonaSpec;
  submitPort: WorkflowSubmitPort;
  /**
   * The actor's submit profile. The factory has already decided which kind of submit_result registration applies: `untyped` → **submitPort is not injected** (the core
   * registration gate is the port's presence, so there are no tools); `mono` → inject the port + `workflowSubmitSchema` (the typed declaration);
   * `generic` → inject only the port (the generic declaration used today). The driver looks it up from deps.actorSubmitProfiles by actor site,
   * defaulting to generic when absent.
   */
  submitProfile: ActorSubmitProfile;
  /**
   * Session-level escalation port. Injected exactly like submitPort:
   * registering the port wires up the session's `escalate` tool (the core registration gate is the port's presence), **injected, not
   * opt-in** — the actor most likely to hit an unforeseen wall is the one its author never annotated.
   */
  escalatePort: WorkflowEscalatePort;
  /**
   * amend-resume / session replay: only for actors that have consumed ≥1 user turn present in the log.
   *
   * The factory needs only one thing: `resolvedModel` is the **model pinned in advance by the translation**, so it is pinned just like the journal entry,
   * rather than re-parsed from the archived weights (the translation silently keeps changing the model — exactly the identity mutation that pinning must prevent. The translation copy itself is not handed to the factory — that is the first thing the driver does **after**
   * returning to the factory; `message.session_id` has an FK to `session(id)`).
   */
  seed?: ActorSessionSeed;
  /**
   * The actor runtime's model-request admission port:
   * it is present only when the driver provides it; the factory places it in the runtime deps as `modelRequestAdmission`,
   * and the runner tries every model request through it first, so nothing reaches the runtime outside the gate.
   */
  modelRequestAdmission?: ModelRequestAdmission;
}) => AgentRuntime | Promise<AgentRuntime>;

/** Dependencies needed to build an AgentRuntime-backed driver (journal and emit are provided and owned by the caller/harness). */
export interface AgentRuntimeWorkflowDriverDeps {
  journal: JournalStorePort;
  emit: (event: RunEvent) => void;
  /** world-read (files.glob / files.read / files.grep)The falling file system port. */
  fileSystemPort: FileSystemPort;
  /**
   * git.* world-read The sub-processes of the port are executed ( cwd = Workspace root.
   *
   * **must be filled and not optional**: optional will give a quiet
   * down-level running route — `git.*` it can be used in production,
   * forgotten in some
   * The connection of the connection is silent"not git repository", And those two failures look the same in the script. it is better to make the link error
   * It appears during the compilation period (this is also the package pair) fileSystemPort There are practices).
   */
  executionPort: ExecutionPort;
  /**
   * Raise the stop registration for questions. This drives the stay-registration problem;
   * run the `resolveQuestion` service. The answer is returned through the same table.
   *
   * **must be provided and not optional**; the reason above `executionPort`:
   * optional would provide a quiet downgrade route — no table
   * when `escalate`, or hanging forever (the worst), or quietly degrading into "this capability does not exist", and that looks the same to the model as "the author has not given
   * the actor upgrade rights". It is preferable to make connectivity errors appear at compile time.
   */
  escalationRegistry: WorkflowEscalationRegistry;
  /** world-read The list of products (the list of products) workspace The root). */
  cwd: string;
  /**
   * The User Product (`artifact.file` / `artifact.markdown`)of
   * The point falls.⚠ here is artifact is**Delivered to the User**, Not inside the engine artifact
   * (`RunSettlement.artifact` The top level returns the value, which is for the model).
   *
   * **Optional**, and `actorTranscriptStore` The same argument: not store The Purification (Pure) replay, fake driver,
   * The smallest stub) there was no place to leave. Absence **not a quiet
   * down** — members by name
   * `ArtifactStoreUnavailable` Reject the nod (Scripture can be catch, The nodes failed Falled journal), rather than
   * Return to workspace, and not publish an empty product. Preset member ( chart/table/…)They are not affected: they are declarations,
   * Not at all driver.
   */
  artifactStore?: ToolArtifactStorePort;
  /**
   * this run The Father’s Meeting id, **Only the product publishes**: store Accounting according to the session
   * (`orvlet-artifact://<session>/<id>`), This field is the parent session.
   *
   * and `artifactStore` Production is made (production is made) run service In the same way, both are from the same app
   * session; only half-time release of the same `ArtifactStoreUnavailable` He failed, see
   * {@link ArtifactPublishDeps}. Actor session id not going to this field
   * — that is mintActorSessionId and made.
   */
  parentSessionId?: SessionId;
  /**
   * world.run The approved command set (compilation period literal volume collection).
   * Structured into {@link WorldReadDeps}: The absence world.run All refused ( fail-closed).
   */
  declaredRunCommands?: ReadonlySet<string>;
  /** `model.decide` (specs/typed-decisions.md); absent rejects the op. Structured into {@link WorldReadDeps}. */
  decide?: WorkflowDecidePort;
  /** `model.classify` (specs/content-policy-classification.md); absent rejects the op. */
  classify?: WorkflowClassifyPort;
  /** `world.gate` human release (specs/workflow-approval-gates.md); absent rejects the op. */
  gate?: WorkflowGatePort;
  /**
   * each of actor The site submit profile, Compilation period `deriveActorSubmitProfiles` It is calculated ( run Submit the path
   * compileOnce). Option: Disappearance = each of actor All of generic (Historical behavior, not profile The installation
   * (snippet, fake driver, There are both tests) therefore a word is not changed.
   */
  actorSubmitProfiles?: ReadonlyMap<string, ActorSubmitProfile>;
  runtimeFactory: ActorRuntimeFactory;
  /**
   * The process-level co-operator’s narrow port. when present
   * driver to each actor runtime a `ModelRequestAdmission`(by runtimeFactory Entrance to Sub runtime
   * deps): runner of**Every model requests to try**Go to the door; and subscribe to the book run of cap Changes are made
   * `concurrency-changed`. The absence actor Not covered by the door ( fake / pure replay The engine side does not feel this
   * (v1 of `acquireSlot` has been removed).
   */
  concurrency?: WorkflowConcurrencyPort;
  /**
   * Actor access to the session (in production it is the session store); these two purposes of sharing **must** be the same:
   * the number of boundary accounts for ask, with the seed cutting copy (see the workflow-actor-transcript.ts module description).
   *
   * Optional, because there is no session storage installation (clean replay testing, minimal stub runtime). There was no translation:
   * The total absence of the boundary account means the cost is **to no longer run as a reformer** (on the service side there is no marker
   * The front driver entirely refuses "the door will stop down", rather
   * than a wrong boundary. Creating a session with seeds fails loudly when
   * absent —
   * The engine has already imported the fact that it is believed to be transferred; at this point, having no access side is a connection error.
   */
  actorTranscriptStore?: ActorTranscriptStore;
  logger?: Logger;
  /**
   * this run of id. Actor session id the area of action — not included
   * runId the program will make two run with
   * site×ordinal actor ♪ Hit the same session ♪ id (`createSessionId("wf-actor-" + refToString(actor))`
   * This is this bug). Lack of province "run" Only to not damage the existing test installation.
   */
  runId?: string;
  /**
   * Clock and Timer: run grade stall Clock and instant failure
   * Reboot is used. can be injected only for test holidays;`stallAfterMs` Lack of province 20 the minute;`random` to avoid trembling.
   */
  clock?: WorkflowClock & { stallAfterMs?: number; random?: () => number };
}

/**
 * each of actor The session running state. per-actor FIFO (The engine is guaranteed→ Every session, at most one is flying ask, Therefore
 * currentInstance / pendingSubmit / accepted / cancelled It’s all the words “one-for-examples” and there is no need to instance and divide.
 */
export interface SessionState {
  readonly ref: SessionRef;
  /** and `ref.id` The same value, only retained the brand type (transmission access page SessionId and counting). */
  readonly sessionId: SessionId;
  readonly runtime: AgentRuntime;
  /**
   * The session actually registered submit_result Forms. when created from static profile; **The only**The path to change is the guard when running
   * (workflow-driver.ts of ensureSubmitProfileFits): mono Statement and Reality ask of schema Downgrade if not matched
   * generic, It will not rise again.
   */
  submitProfile: ActorSubmitProfile;
  /** Currently flying ask the example; startAsk The setting. */
  currentInstance?: InstanceRef;
  /** current ask or typed (untyped Not to go submit The bridge). */
  currentTyped: boolean;
  /** submit_result handler block the judgment deferred; A maximum of one (single preceding instance). */
  pendingSubmit?: Deferred<ContractsSubmitVerdict>;
  /**
   * Upgrade in the stop, key = qid. and pendingSubmit differently**It must be multiple**: One round model can be delivered parallelly
   * Some of escalate The tool calls, each one is a separate question (the upper limit of the escalationsUsed The tube).
   */
  readonly pendingEscalations: Map<string, Deferred<string>>;
  /**
   * This time ask the number of upgrades used (including the number of
   * times that the upgrades were short) — see makeEscalatePort).
   * per-ask The number, startAsk to zero; nudge turn**Not to zero**(nudge Still the same ask by R).
   */
  escalationsUsed: number;
  /** current ask of turn cancellation of the controller; startAsk Every one ask to rebuild. */
  abortController?: AbortController;
  /** current ask has been motorized accept: The turn resolve No longer reporting askTurnEnded (It is carried out by the engine). */
  accepted: boolean;
  /** current ask The engine cancelled: turn reject Not to report askFailed (The engine is fixed failed/cancelled). */
  cancelled: boolean;
  /**
   * This has been launched by Ben Session turn It is only one purpose: to distinguish `askTurnEnded` After the engine**Another round**
   * (nudge this is the way to judge this time ask the exchange is really
   * over — the border accounting is the whole
   * The end of the exchange, not the arbitrary one turn The end.
   */
  turnGeneration: number;
  /**
   * Currently flying turn The end chain ( executeTurn together onTurnResolved / onTurnRejected). Only one reader:
   * dispose wait for it to fall off again runtime — accept the path
   * askStats in settle arrives only afterward (turn in submit
   * Only after resolve), The synchronization will compete with this tail.
   */
  turn?: Promise<void>;
  /**
   * to be actor Activity model: Access port + Session event observation waiting / executing The source of the logo).
   */
  modelActivity: ActorModelActivity;
  /** Ben session actor The identity ( ProviderStop The name of the sub-agent that triggers the stop.) */
  readonly actor: ActorRef;
  readonly actorName: string | undefined;
  /**
   * current ask by R driver Number of rebounds: runner The abandoned instant failure (flow recovery expiration, etc.) does not count the nodes, and start a round again by pushing the evasion curve.
   * startAsk to zero.
   */
  transientAttempts: number;
  /** Avoid the waiting alarm cancelAsk / dispose to withdraw. */
  cancelRedrive?: () => void;
}
