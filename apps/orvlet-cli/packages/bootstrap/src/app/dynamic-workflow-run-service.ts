// ============================================================
// Dynamic Workflow Run Service (DynamicWorkflowRunPort production implementation)
// ============================================================
// This service is responsible for:
// Compiled once → registered AbortController → engine (fire-and-forget, executor
// dynamic-workflow-run-launch.ts) → run observation (snapshot) / wait / cancel / recover / summarize /
// Events are delivered through the narrow port.
//
// Seven articles are unchanged; violating any article will be expressed as "distant to cause", so it is written in the document headline:
//
//   1. **The engine exclusively owns createRun**. This service never pre-creates a dwf_run or duplicates the engine's structural function
//      resume branch (engine.ts): nodes are recounted from completed records, budget recovered from records, state
//      updateRunStatus. A brand-new run going to the resume branch is not wrong; it silently starts from an empty partial journal.
//      "to recover.” resume In the reverse**Dependency**This mechanism: it has runId Again launch, Give the engine to life
//      The two entrance directions are opposite, never sharing the door.
//   2. **Compilate just once**. a ts.Program At the same time, the site table, schema synthesis and lowering; scriptHash by
//      This service is (harness not intentionally — it is if Hashish “the
//      text he sees himself”, lowered the path is
//      lowered The function of Hash, resume The test is silent compared to the object).
//   3. **no journal Not to build this service**. durability is run Premise: a silent loss of the persistence run
//      More than no run The worse ( resume No data, no source, no record after cancellation). narrowing on failure
//      {@link createDynamicWorkflowRunService} The caller got undefined, CreateWorkflow Therefore
//      Return to the diagnosis path — this is a visible downward, not a
//      broken function.
//   4. **An orphan who takes up the session while building it run, Only the session’s**. see {@link reconcileOrphanRuns}:
//      The death process remains `running` The lines can only be judged at this moment, and the “Session” is the only safe area of action.
//      Writing is written `stopped(interrupted)`(carrying `Interrupted` failure code), and the rest stopped It can be restored.
//   5. **resume First replace the registration item, then start**.`waitForTask` Not in the registration runId Return directly
//      journal imagine quickly — posts late step, weight arms notice watcher
//      it will be immediately settled on the old terminal line.
//   6. **The same synchronous record that is on the start every start is recorded as a permanent blocking work**. The engine is the father’s meeting App Closed, not entering
//      runtime task registry; "Sometimes there is only to see." registry "I'm retired and I'm taking it on the motor
//      App by idle to shut down (10 the minute), resume the second engine is
//      opened, only one point of registration —
//      {@link trackSettlement}, submit / amend / resume sharing it — the
//      number is launch the same synchronic
//      Increased, in calculation finally to release.
//   7. **close Stop every one you have run, It was written by the engine itself**. App The service is closed
//      `"interrupted"` abort Every one in the flight and**As soon as they are settled**(Not overtime, not query harness the
//      This is due to the `engine.stop("interrupted", Interrupted)`, The engine is normal finishRun
//      The tail falls resume of `stopped(interrupted)`. service Never write the final line: by the engine, it will be written
//      Created dwf_run The second writer (with unchanged) 1 the argument), and journal There is no matching run-settled.
//      After closing submit / amend / resume directly thrown — the closing
//      door of the permanent pool was blocked by the order, and it was here
//      Link error, not to be contracts The rejection of it to be widespread (with unchanged) 1 of the argument).

import type { DwfRunSessionListItem } from "@orvlet/adapters/storage";
import type {
  TraceContext,
  DynamicWorkflowRunEvent,
  DynamicWorkflowRunArtifact,
  DynamicWorkflowRunArtifactBytes,
  DynamicWorkflowRunArtifactItem,
  DynamicWorkflowRunArtifactItemPage,
  DynamicWorkflowRunWorkspaceNode,
  DynamicWorkflowRunWorkspaceNodeResult,
  DynamicWorkflowRunWorkspaceNodeResultQuery,
  DynamicWorkflowRunEventPage,
  DynamicWorkflowResolveQuestionResult,
  DynamicWorkflowRunPort,
  DynamicWorkflowRunProgressPayload,
  DynamicWorkflowRunResumeOptions,
  DynamicWorkflowRunResumeResult,
  DynamicWorkflowRunSessionSummary,
  DynamicWorkflowRunSnapshot,
  DynamicWorkflowRunAmendRequest,
  DynamicWorkflowRunAmendResult,
  DynamicWorkflowRunCancelInitiator,
  DynamicWorkflowRunSubmitRequest,
  DynamicWorkflowRunSubmitResult,
  ExecutionPort,
  FileSystemPort,
  Logger,
  SessionId,
  ModelRequestAdmission,
  ModelSelection,
  ToolArtifactStorePort,
  WorkflowEscalatePort,
  WorkflowSubmitPort,
} from "@orvlet/contracts";
import type { AgentRuntime } from "@orvlet/core";
import { WORKFLOW_RUNS_LIMITS } from "@orvlet/shared/orvlet-protocol-v4";
import type { TurnOrigin } from "@orvlet/shared/dec2026-audit-hardening";
import type {
  ActorSubmitProfile,
  ActorRef,
  Caps,
  JournalStorePort,
  ActorWorktree,
  PersonaSpec,
} from "@orvlet/dynamic-workflow";
import { toProtocolEvent } from "./dynamic-workflow-run-launch.js";
import { readWorkflowArtifactBytes } from "./dynamic-workflow-run-artifact-read.js";
import { replayRunProgress } from "./dynamic-workflow-run-replay.js";
import { listArtifactItemsFrom } from "./dynamic-workflow-run-artifact-queries.js";
import {
  supportsRunEnumeration,
  supportsRunIntrospection,
  type DynamicWorkflowTaskLinkStore,
} from "./dynamic-workflow-run-journal.js";
import { createRunIntrospectionMethods } from "./dynamic-workflow-run-introspection.js";
import { reconcileOrphanRuns } from "./dynamic-workflow-run-reconcile.js";
import {
  resumeDynamicWorkflowRun,
  amendDynamicWorkflowRun,
  submitDynamicWorkflowRun,
  type DynamicWorkflowRunEntryContext,
} from "./dynamic-workflow-run-submit.js";
import {
  listWorkspaceNodesFrom,
  readWorkspaceNodeResultFrom,
} from "./dynamic-workflow-run-workspace.js";
import {
  artifactsOf,
  settleOrAbort,
  snapshotOf,
  toSessionSummary,
  type RunRegistryEntry,
} from "./dynamic-workflow-run-observation.js";
import {
  createRunServiceLifecycle,
  type DynamicWorkflowRunSettledNotice,
} from "./dynamic-workflow-run-lifecycle.js";
import type { ActorTranscriptStore } from "./workflow-actor-transcript.js";
import type { WorkflowClassifyPort, WorkflowDecidePort } from "./workflow-world-read.js";
import type { WorkflowGatePort } from "./workflow-world-gate.js";
import { resolveWorkflowConcurrencyCeiling } from "./workflow-concurrency-ceiling.js";
import type { WorkflowConcurrencyPort } from "./workflow-concurrency-governor.js";
import type { AgentRuntimeWorkflowDriverDeps } from "./workflow-driver-types.js";
import {
  createWorkflowEscalationRegistry,
  type WorkflowEscalationRegistry,
} from "./workflow-escalation-registry.js";

/** listRunsForSession The assumption/The number of lines (the number of lines has a boundary, no boundary). */
const DEFAULT_LIST_RUNS_LIMIT = 16;
const MAX_LIST_RUNS_LIMIT = 64;

/**
 * The requested upper bound → this run's actual upper limit.
 *
 * **Clamp instead of reject**: this parameter only clamps, and an excessive value expressing "Don't limit me" turned into
 * a tool failure would only make the model guess how many cores the machine has / "No limit" also means "no limit" = the ceiling, not a whole number
 * rounded down (3.7 is nonsense, and rounding up would secretly exceed the user's stated number).
 */
function clampRunConcurrency(requested: number | undefined, ceiling: number): number {
  if (requested === undefined || !Number.isFinite(requested)) return ceiling;
  return Math.max(1, Math.min(ceiling, Math.floor(requested)));
}

/** actor runtime The factory input. runId Inside, because of session id and task link need to run The area of action. */
export interface DynamicWorkflowActorRuntimeInput {
  runId: string;
  sessionId: SessionId;
  actor: ActorRef;
  persona: PersonaSpec;
  submitPort: WorkflowSubmitPort;
  /**
   * to be actor of submit profile: `untyped` not injected
   * submitPort (No tools)`mono` Injection of port + typed The statement,`generic` Only inject the port. the factory is displayed
   * The only point of fall (with the sub-agent tool side fixed) disallowlist The same place seam).
   */
  submitProfile: ActorSubmitProfile;
  /**
   * Session level upgrade port: Inject that actor Session Registration `escalate`
   * The tools, and submitPort completely homogeneously. **Standing present**,
   * not to do opt-in — the most likely to hit the unpredictable wall actor
   * It is the one that the author has not been labeled.
   */
  escalatePort: WorkflowEscalatePort;
  /**
   * This is actor The last model ( journal in `resolvedModel`, `providerId/modelId`),
   * only resume I will bring it. no {@link DynamicWorkflowActorRuntimeInput.runSubagentModel} Time Factory
   * It must take precedence over the father’s session model and use it: see `workflow-actor-model.ts` by R pin The reason ( persona Freezing constant
   * The persistence that half.
   */
  pinnedModel?: string;
  /**
   * this run The own model (`CreateWorkflow` / `AmendWorkflow` of `subagent_model`, from
   * journal of `run-launched` The whole choice, including reasoning The archive.
   *
   * Priority level**The highest**, in {@link DynamicWorkflowActorRuntimeInput.pinnedModel} Above the parent session model
   * (workflow-actor-model.ts of `workflowActorModelPolicy`): This time the user run The manifestation
   * The expression, pin Only keeps the hidden lack of it when it is not. only the sub-agent, the immovable owner agent. the absence is running in pin or session model.
   */
  runSubagentModel?: ModelSelection;
  /**
   * to be actor runtime model-request admission port:
   * driver The controller port is present; the factory is placed in runtime deps. The absence is not bound by the door.
   */
  modelRequestAdmission?: ModelRequestAdmission;
  /**
   * The user allowed Full access for this run's actors in the run's confirmation. The factory
   * gives an actor Full access only while the parent task is also in Full access
   * (specs/dynamic-workflows.md, "Permission mode").
   */
  actorsFullAccess?: true;
  /** The origin of what started or resumed the run; the actor takes it (row #3453). */
  parentTurnOrigin?: TurnOrigin;
  /**
   * The isolated actor's worktree (specs/worktrees.md, "Dynamic workflow actors"): the factory
   * gives the actor's runtime this working directory instead of the task's.
   */
  workingDirectory?: string;
}

/**
 * Worktrees for isolated actors: created by the Host that owns the workspace (never by the runtime),
 * and checked for existence when a resumed run reuses a journaled one.
 */
export interface DynamicWorkflowActorWorktreePort {
  create(input: { label?: string }): Promise<ActorWorktree>;
  exists(path: string): Promise<boolean>;
}

export interface DynamicWorkflowRunServiceDeps {
  /** durable journal (dwf_* The failure is not to build this service, see the file head unchanged 3. */
  journal: JournalStorePort;
  /**
   * Start the analysis: give submit At that moment Dad runtime The Activity Wheel
   * inputId; `trace.turnId` Uncompatible with the activity wheel or no activity wheel `undefined`(submit The bottom of the side).
   * There is no “the current” concept of the host CLI, The test is installed).
   */
  resolveLaunchInputId?: (trace: TraceContext) => string | undefined;
  /** The origin of the parent turn named by a trace (row #3453); undefined when it is not known. */
  resolveTurnOrigin?: (trace: TraceContext) => TurnOrigin | undefined;
  /**
   * The Father’s Meeting of This Service id (= this app Session, see create-app.ts).
   *
   * It is **the orphanage and the role of the uncle**, there is no option:
   * there are only two roads left — the whole process will be cleaned
   * Brother, session is flying run Death, both share the same sqlite, Each has a different memory record) or simply not shrinking
   * (That is that “ run to forever stop running"of bug). It is preferable to allow connection errors to appear during the compilation period.
   */
  parentSessionId: string;
  /** world-read (files.glob / files.read / files.grep)The falling file system port. */
  fileSystemPort: FileSystemPort;
  /** git.* world-read The sub-processes of the port are executed ( cwd = run The workspace. */
  executionPort: ExecutionPort;
  /**
   * The User Product (`artifact.file` / `artifact.markdown`)The point is down, as it is transferred driver.⚠ here is artifact indicated**Delivered to the User
   * produced**, It is not the upper layer of the return value inside the engine.
   *
   * **Optional**: not carrying store The test (minimum test) stub)As old can run run, Only members of the content will be named
   * `ArtifactStoreUnavailable` refusing — a script can catch failure, not
   * silent downward. Session role area
   * This service is used {@link DynamicWorkflowRunServiceDeps.parentSessionId}(= this app of the meeting,
   * The Father’s Meeting).
   */
  artifactStore?: ToolArtifactStorePort;
  /** `model.decide` with the parent task's model (specs/typed-decisions.md); absent rejects the op. */
  decide?: WorkflowDecidePort;
  /** `model.classify` with the parent task's model (specs/content-policy-classification.md). */
  classify?: WorkflowClassifyPort;
  /** `world.gate`: a person releases a step's output (specs/workflow-approval-gates.md). */
  gate?: WorkflowGatePort;
  /** Worktrees for `isolation: "worktree"` actors; absent means isolated actors fail (plain CLI). */
  actorWorktrees?: DynamicWorkflowActorWorktreePort;
  /** Create one actor of child AgentRuntime (Production of packaging createScriptWorkflowAgentRuntime). */
  createActorRuntime: (input: DynamicWorkflowActorRuntimeInput) => AgentRuntime;
  /** actor session task link The disappearance; the absence of the building link (The meeting itself is still in the shadow). */
  taskLinkStore?: DynamicWorkflowTaskLinkStore;
  /**
   * Access to the actor session transcript (in production, the session store itself). driver uses it for two things: ask boundary accounting
   * and amend-resume diff actor replay transcript.
   *
   * When the boundary account is wholly absent — run runs as usual, but
   * **no longer as an amender** (service of
   * the "none" marker: the front driver is completely rejected (the door is shut). Optional rather than mandatory, because installations without session storage could not provide
   * the number of replays; sessions with transcripts created by the default driver fail loudly.
   */
  actorTranscriptStore?: ActorTranscriptStore;
  /**
   * The engine incident link: delivered is**A session event load ready**(There are boundaries payload + journal sequence +
   * Two derivative fields), the calling party is only responsible for adding it to the father’s meeting ( create-app to take runtime of record The method).
   *
   * Why the service is prepared instead of allowing the calling party to compete: sequence and spentTokens Only from journal to read,
   * while journal Dependency of this service; actor session id It can only be calculated by the function that it is cast. push these three things to
   * The calling party is equal to copying three contracts to one no journal in the layer.
   *
   * The second parameter is**by Router**Information, deliberately separated from the load:`parentSessionId` It’s a matter of time to decide which session the event should be
   * But it does not belong to the load itself (the event is already in that meeting, the remaining one is reversible)
   * see {@link createDynamicWorkflowRunProgressSink}.
   */
  onRunEvent?: (
    progress: DynamicWorkflowRunProgressPayload,
    routing: { parentSessionId?: string },
  ) => void;
  logger?: Logger;
  /** Injection and detection, for caps Standard value test fixed dual core (the floor must be 1). */
  availableParallelism?: () => number;
  /**
   * The process-level co-operator’s narrow port driver:
   * Efficient combination = min(this run of caps.maxConcurrency, to be provider key The Sharing live cap). The absence is only
   * per-run Top (test installed, hosts with no controller).
   */
  concurrency?: WorkflowConcurrencyPort;
  /**
   * Start registration as a father runtime of**Standing blocking work**.
   *
   * The engine lives on session App Not in the bag, not in runtime task registry, Always in the basement
   * read-only registry — one is still running run being read idle, app being
   * closed, resume start the second engine. Registration go
   * runtime The only mouth (`trackResidencyBlockingWork`), Therefore, there is no need to be regular sidecar Make a guess.
   *
   * There is no presence in the host ( CLI One-time execution, test installation): run As usual, it is not closed.
   */
  registerResidencyBlockingWork?: (work: Promise<unknown>) => void;
  /**
   * driver Clock and Timer: run grade
   * stall The clock and instant failure evasion reboot read it.**Only for testing**(The defective matrix 2s→60s The redirect curve and
   * 20 The minute stall Window shrinkes to milliseconds; production installation is never set, the absence is driver in real time.
   */
  driverClock?: AgentRuntimeWorkflowDriverDeps["clock"];
}

export {
  isDynamicWorkflowTaskLinkStore,
  resolveDynamicWorkflowJournalStore,
  supportsRunIntrospection,
  type DynamicWorkflowTaskLinkStore,
} from "./dynamic-workflow-run-journal.js";

/**
 * The full part of this service:{@link DynamicWorkflowRunPort}(The engine / The tool is added to two**Session Level**The life cycle
 * The only consumer is the host provider registry The security boundaries:
 * The father's meeting live adapter, one is flying run a part of the
 * father's session active loop —
 * registry replace Must wait for it to settle.
 */
interface DynamicWorkflowRunService extends DynamicWorkflowRunPort {
  /** Unfinished at the moment run Number of ( registry by R `terminal === undefined` of the article). */
  countLiveRuns(): number;
  /**
   * Subscription to: Each run In the end ( completed / errored / stopped, Included launch First failure after correct notification
   * Once the accounting has been completed (the count has been deleted it). return the withdrawal function. the listener throws the log only and does not affect the settlement.
   */
  subscribeRunSettled(listener: (notice: DynamicWorkflowRunSettledNotice) => void): () => void;
  /**
   * Stop the service that has every one flying run and wait for them to be settled (file head unchanged) 7).**Not in contracts of
   * {@link DynamicWorkflowRunPort} on**: It is the host App The life cycle movements, not the engine and the ability of the tool layer.
   * idempotent — the second call returns to the same promise, no longer
   * abort anything of anything.
   */
  close(): Promise<void>;
}

/**
 * Created workflow run Service – Return {@link DynamicWorkflowRunService}: Ports are implemented + Two session-level
 * Life cycle reading (in flight) run number, settlement subscription),
 * the latter does not enter contracts the narrow port — they serve
 * The host registry The security boundaries, not the engine and the tool layer.
 */
export function createDynamicWorkflowRunService(
  deps: DynamicWorkflowRunServiceDeps,
): DynamicWorkflowRunService {
  const runs = new Map<string, RunRegistryEntry>();
  /**
   * Upgrade the stop address.**One, all under the name of the service is flying run**:
   * qid the only thing is for this — `resolveQuestion` only one
   * untransparent token, more run make the model matched by itself
   * `(runId, qid)` It’s wrongly matched warm bed. pure memory, with staying deferred The process of death is empty resume
   * after actor Question self-repair;Persistence one pending The table will only lie).
   */
  const escalations: WorkflowEscalationRegistry = createWorkflowEscalationRegistry();

  // The structure is shrinking: Under this instance, nine are flying right now run, So the non-finality of Ben session is a legacy of the death process.
  // See the document head unchanged 4 and {@link reconcileOrphanRuns}.
  reconcileOrphanRuns(deps);

  /**
   * The ceiling of this process.
   * The same implementation with the process-level controller’s bar’s ceiling: run The top and the bar’s ceiling are always in front.
   *
   * It has four readers in this service, all through this function: New run of caps At the port, at the beginning
   * {@link DynamicWorkflowRunPort.concurrencyCeiling}(The tool layer according to it is defined and judged “value is not worth mentioning”;
   * Two readings `maxConcurrency` Judgment and `run-started` the field of delivery on the load.
   */
  const concurrencyCeiling = (): number =>
    resolveWorkflowConcurrencyCeiling(deps.availableParallelism);

  // caps It only contains a combination of the upper world, no wall clock overtime; cancellation is the only way to stop.
  // The upper world **from the roof**, only to be demanded to be lower,
  // never to be raised —
  // The ceiling is absent, and it is given [1, The roof].
  const caps = (requested?: number): Caps => {
    return { maxConcurrency: clampRunConcurrency(requested, concurrencyCeiling()) };
  };

  // Internal area is connected by capacity detection (the four queries are not on the engine port)**No full non-realization of optional members**:
  // The consumer `typeof port.listRuns === "function"` The detection is therefore false, the tool layer makes it one
  // "Ben session failed in business without the ability to do so — not a
  // quiet list.
  const introspection = supportsRunIntrospection(deps.journal) ? deps.journal : undefined;

  // Life cycle accounting (resume) / close / Closing the door / External terminal line marks; file head constant 6, 7)The realization is
  // dynamic-workflow-run-lifecycle.ts: They only borrow the registration here and journal, With a narrow dependence.
  const {
    countLiveRuns,
    subscribeRunSettled,
    trackSettlement,
    close,
    assertOpen,
    noteForeignTerminalRow,
  } = createRunServiceLifecycle({
    journal: deps.journal,
    ...(deps.logger === undefined ? {} : { logger: deps.logger }),
    parentSessionId: deps.parentSessionId,
    ...(deps.registerResidencyBlockingWork === undefined
      ? {}
      : { registerResidencyBlockingWork: deps.registerResidencyBlockingWork }),
    runs,
  });

  // Two entrances ( submit / resume)The realization is dynamic-workflow-run-submit.ts: They only borrow here
  // registration, the stop table, caps with the accounting, ctx The document is not replicating the two paragraphs.
  const entryContext: DynamicWorkflowRunEntryContext = {
    deps,
    runs,
    escalations,
    caps,
    trackSettlement,
  };

  return {
    countLiveRuns,
    subscribeRunSettled,
    close,

    // Three entrance doors are closed.`async` Just to make this link error rejection Instead of throwing it in sync; the door with the next one
    // There is no commitment await, So no change 6 The registration and launch The same synchronous film” is not affected.
    async submit(
      request: DynamicWorkflowRunSubmitRequest,
    ): Promise<DynamicWorkflowRunSubmitResult> {
      assertOpen();
      return submitDynamicWorkflowRun(entryContext, request);
    },

    async amend(request: DynamicWorkflowRunAmendRequest): Promise<DynamicWorkflowRunAmendResult> {
      assertOpen();
      return amendDynamicWorkflowRun(entryContext, request);
    },

    /**
     * This process is a co-ailing ceiling (Port Contract see {@link DynamicWorkflowRunPort.concurrencyCeiling}).
     * and caps The starting point is**The same** {@link concurrencyCeiling}: The value of the tool layer must follow with the port
     * The value of the deposit is equal, otherwise the confirmation window is not the number that will enter into force.
     */
    concurrencyCeiling,

    async resume(runId: string, options?: DynamicWorkflowRunResumeOptions): Promise<DynamicWorkflowRunResumeResult> {
      assertOpen();
      return resumeDynamicWorkflowRun(entryContext, runId, options);
    },

    async listRunsForSession(limit?: number): Promise<DynamicWorkflowRunSessionSummary[]> {
      if (!supportsRunEnumeration(deps.journal)) {
        // No queries (such as memory) journal): the empty list is the honest
        // answer — memory journal in run was
        // The process will not survive, and after reboot, there is nothing to recover.
        return [];
      }
      const capped = Math.max(1, Math.min(limit ?? DEFAULT_LIST_RUNS_LIMIT, MAX_LIST_RUNS_LIMIT));
      let rows: DwfRunSessionListItem[];
      try {
        rows = deps.journal.listRunsByParentSession(deps.parentSessionId, capped);
      } catch (error) {
        deps.logger?.warn?.("Dynamic workflow run enumeration failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "dynamic_workflow.run.list_failed",
          module: "bootstrap.app",
        });
        return [];
      }
      // Live entry with summary: session face and snapshot / List of / Share the same priority in detail (Rule 3),
      // Otherwise, this side will only show a person who is written in the dead mark run.
      return rows.map((row) => toSessionSummary(row, runs.get(row.runId)));
    },

    async replayProgressForSession(input: {
      excludeRunIds: ReadonlySet<string>;
    }): Promise<DynamicWorkflowRunProgressPayload[]> {
      if (!supportsRunEnumeration(deps.journal)) return [];
      let rows: DwfRunSessionListItem[];
      try {
        // Upper world and projections eliminate the same constant: Cold = A long-living process will be in a state that is currently.
        rows = deps.journal.listRunsByParentSession(
          deps.parentSessionId,
          WORKFLOW_RUNS_LIMITS.maxRuns,
        );
      } catch (error) {
        deps.logger?.warn?.("Dynamic workflow run replay enumeration failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "dynamic_workflow.run.replay_failed",
          module: "bootstrap.app",
        });
        return [];
      }
      const payloads: DynamicWorkflowRunProgressPayload[] = [];
      // Previous PostNext Previous post: The oldest priority is to return reducer The elimination is with live The time of arrival is in order.
      for (const row of [...rows].reverse()) {
        // There was an incident in the memory of the caller run (This process run) with the registration in flight run Not to return:
        // Their events are in memory store I will only give it again run-started Return to the starting point.
        if (input.excludeRunIds.has(row.runId) || runs.has(row.runId)) continue;
        // The roof and live Side Source: Cold Returns `run-started` The cargo must be live That one by a bit is equal.
        payloads.push(...replayRunProgress(row, deps.journal, concurrencyCeiling()));
      }
      return payloads;
    },

    async getTask(taskId: string): Promise<DynamicWorkflowRunSnapshot | undefined> {
      noteForeignTerminalRow(taskId);
      return snapshotOf(
        taskId,
        runs,
        deps.journal,
        escalations.pendingFor(taskId),
        concurrencyCeiling(),
      );
    },

    /**
     * run archive for the script (Port Contract see {@link DynamicWorkflowRunPort.getScript}). The registration article is before:
     * submit → createRun in the gap; journal Not yet, the article is the same byte. journal That part also
     * resume The hash check has read the byte, so `AmendWorkflow` extent and `script_unchanged` precheck and resume
     * so that this run has no two answers when it runs.
     */
    async getScript(runId: string): Promise<string | undefined> {
      return runs.get(runId)?.scriptText ?? deps.journal.getRun(runId)?.scriptText;
    },

    async waitForTask(
      taskId: string,
      options?: { signal?: AbortSignal },
    ): Promise<DynamicWorkflowRunSnapshot | undefined> {
      const entry = runs.get(taskId);
      // Not in the registration: may be before this process run (journal There is a record) or unknown; both are not waiting.
      if (entry === undefined) {
        return snapshotOf(
          taskId,
          runs,
          deps.journal,
          escalations.pendingFor(taskId),
          concurrencyCeiling(),
        );
      }
      if (entry.terminal === undefined) await settleOrAbort(entry.settlement, options?.signal);
      // Stay in**After waiting**Re-projecting: Questions during the waiting period may have been answered or withdrawn.
      return snapshotOf(
        taskId,
        runs,
        deps.journal,
        escalations.pendingFor(taskId),
        concurrencyCeiling(),
      );
    },

    /**
     * Answer one actor Upgrading the blocking problem. check tables → driver The settlement → `escalate` The result of the tool becomes this
     * The answer, actor The round continues.**run The state is unmoving**: Upgrading is ask A slow tool calling inside,
     * not run Life cycle events (as designed) escalate not ended/Colded run).
     *
     * Three categories of structured refusal and the document are all in the register (it only knows one qid It has never existed, has been answered
     * or follow ask this method does not deliberately add a second judgment
     * — two judgments, one and the same qid later will be
     * There are different interpretations on both levels.
     */
    async resolveQuestion(
      qid: string,
      answer: string,
    ): Promise<DynamicWorkflowResolveQuestionResult> {
      return escalations.resolve(qid, answer);
    },

    async cancel(
      runId: string,
      initiator: DynamicWorkflowRunCancelInitiator = "user",
    ): Promise<boolean> {
      const entry = runs.get(runId);
      // Unknown run (No thing to be suspended. return false The upper level is structured not_found,
      // Not to report any cancellation.
      if (entry === undefined || entry.terminal !== undefined) return false;
      // abort is harness The only “real stop” in: stop flying ask, kill The process, the engine stop(initiator)
      // The settlement stopped (has finished journal articles are retained →
      // can resume). Abort of reason it is initiator —
      // harness read `signal.reason` Decisions stopped(user) or stopped(model), This is the reason for the shutdown,
      // Not only live in the background task register.
      entry.controller.abort(initiator);
      return true;
    },

    async listEvents(
      runId: string,
      options: DynamicWorkflowRunEventPage,
    ): Promise<DynamicWorkflowRunEvent[]> {
      const page = deps.journal.listEvents(runId, {
        ...(options.afterSequence === undefined ? {} : { afterSequence: options.afterSequence }),
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      });
      return page.map((stored) => toProtocolEvent(stored.sequence, stored.event));
    },

    /**
     * this run's user-facing artifact list. UI cold recovery and center details
     * durable read: `workflowRuns.artifacts` is memory-only, so on repeat it is empty, and the history version's
     * permanent home is journal entries with `kind = "artifact"`.
     *
     * During recovery {@link artifactsOf} — the final view (`getTask`) must
     * return **the same** list as this method;
     * if the two diverge, they will split somewhere such as "failure is not one edition".
     *
     * ⚠ Terminology: here artifact means a script published as a product for the user to see, not the port `output`
     * (the script's top-level return value, also called artifact inside the engine).
     *
     * Unknown runId and the "this" journal: no artifact reads return `undefined`; the caller treats it as the same business fact.
     */
    async listArtifacts(runId: string): Promise<readonly DynamicWorkflowRunArtifact[] | undefined> {
      return artifactsOf(runId, deps.journal).artifacts;
    },

    /**
     * Food for some product `report` Articles, according to journal sequence Upgrade the page (the numbering page of the label).
     * Beyond the border cursor get an empty page instead of a mistake —
     * turn to the edge is a normal round page end.
     */
    async listArtifactItems(
      runId: string,
      artifactId: string,
      page: DynamicWorkflowRunArtifactItemPage,
    ): Promise<readonly DynamicWorkflowRunArtifactItem[]> {
      return listArtifactItemsFrom(deps.journal, runId, artifactId, {
        ...(page.afterSequence === undefined ? {} : { afterSequence: page.afterSequence }),
        limit: page.limit,
      });
    },

    /**
     * Read the byte of a product version. authorized chain ( run This belongs to Ben session ∧ journal There is this version completed to ⇒ take
     * on the way uri)The whole section {@link readWorkflowArtifactBytes}, There is a link map.
     *
     * `parentSessionId` using**This service**The one (= this app session, deliberate failure of parameters: the service example is
     * Building according to the father's meeting, allowing the calling party
     * to communicate an arbitrary meeting is equal to opening a cross-session
     * reading hole — and `listRunsForSession` the same one
     * The argument, only on that side is a quote, on this side is a byte.
     */
    async readArtifact(
      runId: string,
      artifactId: string,
      version: number,
    ): Promise<DynamicWorkflowRunArtifactBytes | undefined> {
      return readWorkflowArtifactBytes(
        {
          journal: deps.journal,
          parentSessionId: deps.parentSessionId,
          ...(deps.artifactStore === undefined ? {} : { artifactStore: deps.artifactStore }),
        },
        runId,
        artifactId,
        version,
      );
    },

    /**
     * workspace transcript List and original text. authorized chain
     * and readArtifact the same (run this is the meeting, both are gone — on
     * the list args it is the path and the command.
     * The whole section dynamic-workflow-run-workspace.ts.
     */
    async listWorkspaceNodes(
      runId: string,
    ): Promise<readonly DynamicWorkflowRunWorkspaceNode[] | undefined> {
      return listWorkspaceNodesFrom(
        { journal: deps.journal, parentSessionId: deps.parentSessionId },
        runId,
      );
    },

    async readWorkspaceNodeResult(
      runId: string,
      siteId: string,
      ordinal: number,
      query: DynamicWorkflowRunWorkspaceNodeResultQuery,
    ): Promise<DynamicWorkflowRunWorkspaceNodeResult | undefined> {
      return readWorkspaceNodeResultFrom(
        { journal: deps.journal, parentSessionId: deps.parentSessionId },
        runId,
        siteId,
        ordinal,
        query,
      );
    },

    ...(introspection === undefined
      ? {}
      : createRunIntrospectionMethods({
          introspection,
          journal: deps.journal,
          parentSessionId: deps.parentSessionId,
          runs,
          escalations,
          concurrencyCeiling,
        })),
  };
}
