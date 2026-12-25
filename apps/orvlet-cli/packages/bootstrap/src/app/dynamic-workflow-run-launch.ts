// ============================================================
// Dynamic Workflow Run launch entry point (the shared half of submit and resume)
// ============================================================
// submit (new runId) and resume (existing runId; the engine starts)
// resume runs runWorkflowScript via the "installed" driver; this section is fully synchronized and extracted into this file's shared part:
// The two entry points each keep one, so that one side does not later forget the event sequence withdrawal or actor reentrancy.
//
// This document contains three things:
//   1. journal sequence truncation (the emit side gets the append of that event sequence);
//   2. RunEvent → Session Event loading (cross-linked) + the two origin fields;
//   3. actor runtime: create (down session + task link) or resume (resumeFromStore).

import type { TurnOrigin } from "@orvlet/shared/dec2026-audit-hardening";
import { randomUUID } from "node:crypto";
import {
  CoreErrorType,
  ORVLET_DWF_CHILD_COMMAND,
  type CreateSessionTaskLinkInput,
  type SessionId,
} from "@orvlet/contracts";
import type { AgentRuntime } from "@orvlet/core";
import { parseModelPickerValue, type ModelSelection } from "@orvlet/shared/model-selection";
import {
  type ActorSubmitProfile,
  refToString,
  validate,
  type ActorRef,
  type ActorWorktree,
  type PersonaSpec,
  type AskSpec,
  type Caps,
  type ImportedRunCache,
  type JournalStorePort,
  type JsonSchema,
  type RunSettlement,
  type ValidateFn,
} from "@orvlet/dynamic-workflow";
import { runWorkflowScript } from "@orvlet/dynamic-workflow-runtime";
import { createJournalSequenceCapture } from "./dynamic-workflow-run-sequence-capture.js";
import {
  readRunLaunchAnchor,
  readRunSubagentModel,
  type RunLaunch,
} from "./dynamic-workflow-run-launch-anchor.js";
import { resolveWorkflowConcurrencyCeiling } from "./workflow-concurrency-ceiling.js";
import { createAgentRuntimeWorkflowDriver } from "./workflow-driver.js";
import { toProgressPayload } from "./dynamic-workflow-run-event-projections.js";
export { toProtocolEvent, toProgressPayload } from "./dynamic-workflow-run-event-projections.js";
import type { WorkflowEscalationRegistry } from "./workflow-escalation-registry.js";
import type { DynamicWorkflowRunServiceDeps } from "./dynamic-workflow-run-service.js";

/** Adapts the package controller to the engine's ValidateFn contract (launch is runWorkflowScript's only call site). */
const validateFn: ValidateFn = (schema, value) => validate(schema as JsonSchema, value);

/** All outputs are compiled once; the four consumers share the same output ts.Program (compiled once, see run service note 2). */
export interface CompiledDynamicWorkflowScript {
  lowered: string;
  scriptHash: string;
  askSpecs: Map<string, AskSpec>;
  /** The command set approved by world.run (a collection of literal values from compile time). */
  declaredRunCommands: ReadonlySet<string>;
  /** The submit profile for each actor site. */
  actorSubmitProfiles: ReadonlyMap<string, ActorSubmitProfile>;
}

interface LaunchDynamicWorkflowRunInput {
  caps: Caps;
  compiled: CompiledDynamicWorkflowScript;
  cwd: string;
  deps: DynamicWorkflowRunServiceDeps;
  /** The run display name (the optional `input.name` of `CreateWorkflow`): set at createRun time by EngineConfig, falling back to dwf_run.name. */
  name?: string;
  /**
   * This time run The real ( saved workflow 2 places to go. ( 2 places to get) EngineConfig Falled
   * `dwf_run.args_json`, and enter spawn payload Injection in a sandbox `args` The whole.
   *
   * resume the branch is **from journal the re-readed part**, not new
   * callers — see run service of
   * resume The Note.
   */
  args?: Record<string, unknown>;
  parentSessionId?: string;
  runId: string;
  scriptText: string;
  signal: AbortSignal;
  toolCallId?: string;
  /**
   * Repair continued lineage The indicator (`dwf_run.resumed_from`)with import cache. both**is right**The appearance:
   * This is a high level of fact ( UI The “continuation” run X", After the collapse resume According to its reconstruction), cache is the accelerated structure of this implementation.
   *
   * The same path with the rest of the data — launch → harness →
   * EngineConfig, midway zero processing. Construction (read the front
   * drive) journal,
   * go to `resumed_from` Chain, analytical transmission sources) all occurred in run service: Here is the execution side, put the building in
   * It is the same as Jean resume and submit Each builds once (and they must be two calls of the same pure function).
   */
  resumedFrom?: string;
  importedCache?: ImportedRunCache;
  /**
   * Building run the usage baseline at that time: after predecessor settlement `spentTokens`.
   * and lineage guiding the same path — launch → harness → EngineConfig,
   * the midway zero processing; amend the path is given,
   * all new submit and resume The absence (the use of the latter is recovered from the existing line).
   */
  inheritedTokens?: number;
  /**
   * Started run that round of point. submit The route is given (the engine is in construction) run
   * that world record `run-launched`); resume the route is absent, this
   * function from journal read back — both routes have the same value
   * `actor-created` / `run-settled` Progress occurring `launchInputId`. submit The road was also written with the car
   * The stage table (`phaseNames`)with Ben run The sub-agent model (`subagentModel`, The norm picker The three, the same
   * Only in construction run that life falls journal, resume The road is read back from that event.
   */
  launch?: RunLaunch;
  /**
   * Updated Question Standing Register. by run service holding one,
   * Everyone is flying through it run, two entrances (submit / resume) it
   * is transmitted **the same object** — registration is complete qid
   * Indice, two entrances each holds one will give resume after that run I can’t answer the question I have asked.
   */
  escalationRegistry: WorkflowEscalationRegistry;
  /**
   * The user allowed Full access for this run's actors in the confirmation that started it
   * (specs/dynamic-workflows.md, "Permission mode"). Absent on resume.
   */
  actorsFullAccess?: true;
  /** The origin of what started or resumed this run; every actor takes it (row #3453). */
  parentTurnOrigin?: TurnOrigin;
}

/**
 * Start (or restore) one run: Installed sequence withdrawal → emit The coat → actual driver → runWorkflowScript.
 * fire-and-forget The meaning is determined by the calling party (this function returns the settlement only) promise, Not to register the accounting).
 */
export function launchDynamicWorkflowRun(
  input: LaunchDynamicWorkflowRunInput,
): Promise<RunSettlement> {
  const {
    args,
    caps,
    compiled,
    cwd,
    deps,
    escalationRegistry,
    importedCache,
    name,
    parentSessionId,
    resumedFrom,
    runId,
    scriptText,
    signal,
    toolCallId,
  } = input;
  const childSpawn = dynamicWorkflowChildSpawn();
  // The point: submit This time (This time) run)or journal in the ( resume). Before upgrading run No on both sides → The absence,
  // Progress does not bring launchInputId, The child agency does not report.
  const launch = input.launch ?? readRunLaunchAnchor(deps.journal, runId);
  // lineage The indication: submit/amend The route is given by the entrance; resume The road to the absence ( createRun It has been written from
  // journal read back — two routes `run-started` the load is similar.
  const lineageFrom = resumedFrom ?? deps.journal.getRun(runId)?.resumedFrom;
  // The roof of the roof:`run-started` The second host of the cargo is sent to the field. every time launch counting once and not every event
  // once — it is a process fact, one run running to half the number of
  // nuclei will not change `availableParallelism()` the system calls.
  const concurrencyCeiling = resolveWorkflowConcurrencyCeiling(deps.availableParallelism);
  // The subagent model: submit to the car (or to the journal in the ( resume From the same one run-launched to read back).
  // The same argument is the same as the swing point, and therefore the two routes are identical; the upgrade before the run No on both sides → The absence = Run on the session model.
  const subagentModel = input.launch?.subagentModel ?? readRunSubagentModel(deps.journal, runId);
  // The string → Choose each time launch The process of advance load (the line below) toProgressPayload),
  // actor runtime The factory needs a structured choice (including reasoning The archive, pin The two identities cannot be brought back.)
  const runSubagentModel =
    subagentModel === undefined ? undefined : parseModelPickerValue(subagentModel);

  // The incident journal sequence only appendEvent I know, and the engine is record() by R
  // `journal.appendEvent(...)` afterward**synchronous**immediately after `driver.emit(...)`, And lost back
  // StoredEvent (engine.ts). Here is a pack journal Distributed to sequence Finally to:
  // emit it was just the one. The alternative was worse — local
  // self-release will be resume (sequence
  // From the existing maximum value to the continuation) the total deviation, and each event is reviewed once journal It is paid once IO.
  // "append followed emit, One one matching” this prerequisite is tested by: the coat sees sequence The series must be
  // listEvents The return is equal.
  const sequenceCapture = createJournalSequenceCapture(deps.journal);

  const makeDriver = createAgentRuntimeWorkflowDriver({
    journal: sequenceCapture.journal,
    emit: (event) => {
      // The incident is never allowed to run Hanging: the stick is the observer, unusually swallowing this border and recording the log.
      try {
        if (deps.onRunEvent === undefined) return;
        deps.onRunEvent(
          toProgressPayload({
            event,
            runId,
            sequence: sequenceCapture.sequenceOf(event),
            ...(toolCallId === undefined ? {} : { toolCallId }),
            ...(launch === undefined ? {} : { launchInputId: launch.inputId }),
            ...(lineageFrom === undefined ? {} : { resumedFrom: lineageFrom }),
            concurrencyCeiling,
            ...(subagentModel === undefined ? {} : { subagentModel }),
          }),
          // Router and load separate: the incident must fall on**Start this run of**♪ The session inside ♪ parentSessionId is
          // judgment"Isn’t that the session?"The only basis.
          parentSessionId === undefined ? {} : { parentSessionId },
        );
      } catch (error) {
        deps.logger?.warn?.("Dynamic workflow run event hook failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "dynamic_workflow.run_event.hook_failed",
          module: "bootstrap.app",
          runId,
        });
      }
    },
    executionPort: deps.executionPort,
    fileSystemPort: deps.fileSystemPort,
    escalationRegistry,
    cwd,
    // The user’s face product.Session role domain**This service
    // of**and Parent Session= this app Meeting and not launch The option to enter parentSessionId: The two are
    // The same value in production ( run start It is transmitted runtime own sessionId), But only the first must be filled, and
    // "The byte is written in the directory of which meeting” shouldn’t have a undefined The branch. store The absence is not present
    // driver The side is therefore ArtifactStoreUnavailable He rejected loudly.
    ...(deps.artifactStore === undefined
      ? {}
      : {
          artifactStore: deps.artifactStore,
          parentSessionId: deps.parentSessionId as SessionId,
        }),
    declaredRunCommands: compiled.declaredRunCommands,
    // model.decide with the parent task's model (specs/typed-decisions.md).
    ...(deps.decide === undefined ? {} : { decide: deps.decide }),
    // model.classify with the parent task's model (specs/content-policy-classification.md).
    ...(deps.classify === undefined ? {} : { classify: deps.classify }),
    ...(deps.gate === undefined ? {} : { gate: deps.gate }),
    // each of actor Which site to take submit_result (typed / generic / No), the compilation period is determined.
    actorSubmitProfiles: compiled.actorSubmitProfiles,
    runId,
    // Border records and seed copies must be read actor message from session driver The side, see workflow-driver.ts The document headline).
    ...(deps.actorTranscriptStore === undefined
      ? {}
      : { actorTranscriptStore: deps.actorTranscriptStore }),
    ...(deps.logger === undefined ? {} : { logger: deps.logger }),
    // Process-level co-operator’s narrow port: when present driver to each
    // actor runtime A request level access port (hereinafter) runtimeFactory The absence; the absence actor Not bound by the door.
    ...(deps.concurrency === undefined ? {} : { concurrency: deps.concurrency }),
    // Tested injection driver The clock (default matrix); production absence, driver Go real time.
    ...(deps.driverClock === undefined ? {} : { clock: deps.driverClock }),
    runtimeFactory: async ({
      sessionId,
      actor,
      persona,
      escalatePort,
      seed,
      submitPort,
      submitProfile,
      modelRequestAdmission,
    }) => {
      // An isolated actor gets its worktree before its runtime exists (specs/worktrees.md).
      const worktree =
        persona.isolation === "worktree"
          ? await resolveActorWorktree({ actor, deps, persona, runId })
          : undefined;
      const runtime = deps.createActorRuntime({
        runId,
        sessionId,
        actor,
        persona,
        ...(worktree === undefined ? {} : { workingDirectory: worktree.path }),
        submitPort,
        // Factory according to profile Deciding whether the port is injected, declaring whether typed (create-app.ts of createActorRuntime).
        submitProfile,
        // The request-level access port and the two tool port will be submitted along the way runtime deps.
        ...(modelRequestAdmission === undefined ? {} : { modelRequestAdmission }),
        // Upgrade port and submit The port with the road: core The side of the registration door is based on the port, so it is permanent.
        escalatePort,
        // resume of pin: This is actor Last time I ran on a model. Must be**Created runtime beforehand**to read,
        // Because below journalActorResolvedModel The results of this round of analysis will be written back to the same field.
        //
        // The seed brought pin is**Attack**(amend-resume): Modified run The first time of delivery run of journal again
        // No analysis of the results, pin only from the front — it’s a silent
        // change of model pin it is a mutation of identity, both of them
        // The place (modified) run After the collapse resume)by Ben run This is the record: that is this actor in**This is run by R**actual
        // The model running is more specific than the front drive, and both should be equal pin The great failure is all that
        // (workflow-actor-model.ts of WorkflowActorPinnedModelError), There is no split.
        pinnedModel:
          pinnedActorModel({ actor, journal: deps.journal, runId }) ?? seed?.resolvedModel,
        // this run The sub-agent model: in pin **above**(workflow-actor-model.ts It is the user’s priority
        // This time run The expressive expression ( AmendWorkflow with subagent_model It is “ resume The time to change the model
        // and the decision, pin it is only a secret absence without it pin it
        // is different, it has the whole reasoning file down —
        // journal of pin Note only two identities.
        ...(runSubagentModel === undefined ? {} : { runSubagentModel }),
        ...(input.actorsFullAccess === true ? { actorsFullAccess: true as const } : {}),
        ...(input.parentTurnOrigin === undefined ? {} : { parentTurnOrigin: input.parentTurnOrigin }),
      });
      // persona The model archive actually analyzes which model, only making good runtime It is clear (Archive viewed)
      // workflow-actor-model.ts). Access to session: a failed session will allow ask and failure,
      // But “which model was chosen then” the audit fact remains as old
      // journal and R. rehydrate the route is written —
      // pin Existence (the old before upgrading) run)This is the first time that the analysis results are remembered.
      journalActorResolvedModel({
        actor,
        journal: deps.journal,
        selection: requireActorModelSelection(runtime, actor),
        runId,
      });
      const attached = await attachActorSession({
        actor,
        deps,
        runId,
        runtime,
        sessionId,
      });
      if (attached === "rehydrated") return runtime;
      await persistActorSession({
        actor,
        deps,
        parentSessionId,
        runId,
        runtime,
        sessionId,
      });
      return runtime;
    },
  });

  return runWorkflowScript({
    askSpecs: compiled.askSpecs,
    caps,
    // SEA It must be changed spawn Strategy and not SEA All is not communicated.
    ...(childSpawn === undefined ? {} : { childSpawn }),
    cwd,
    lowered: compiled.lowered,
    makeDriver,
    // The entrance document cannot be written into the project `.orvlet/`
    // when harness returning to OS temporary list and report — run start
    // as usual
    // But this log is the only clue for debugging "why is this workflow-run not in the project archive".
    onWarning: (warning) => {
      deps.logger?.warn?.("Dynamic workflow entry file fell back to the OS temp dir", {
        event: "dynamic_workflow.entry_file.fallback",
        module: "bootstrap.app",
        runId,
        ...warning,
      });
    },
    // name and scriptText The same data route: harness Transmitted as well EngineConfig (resume when journal
    // The short road to fate createRun, It is harmless and kept submit/resume Two items launch the same form).
    ...(name === undefined ? {} : { name }),
    // Real participation name / scriptText The same metadata path, but more one goes: harness and transferred EngineConfig
    // (Falled args_json), Also put in spawn payload Inject the sandbox.
    ...(args === undefined ? {} : { args }),
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    runId,
    // The book is the author’s original text and its hash, not lowered The function ( resume The ratio to the ratio is the original).
    scriptHash: compiled.scriptHash,
    scriptText,
    // Connect to the point run Background: After reboot tool card join and resume Notifications are only from dwf_run Restore it.
    ...(toolCallId === undefined ? {} : { toolCallId }),
    // Repair to run: lineage The indicator is down ( createRun One time written dead), imported cache injection engine (pure data, core zero I/O).
    ...(resumedFrom === undefined ? {} : { resumedFrom }),
    ...(importedCache === undefined ? {} : { importedCache }),
    // Use starting point with cache: the engine in createRun Time to write it spent_tokens The initial value of the fate is ignored.
    ...(input.inheritedTokens === undefined ? {} : { inheritedTokens: input.inheritedTokens }),
    // It is only in construction run that life falls journal (the motor side door, resume It is harmful to time.
    ...(launch === undefined ? {} : { launch }),
    signal,
    validate: validateFn,
  });
}

/**
 * The Sand Box Process spawn The Strategy: SEA The hidden order re-exec, And not to be expressed ( harness Lack of province
 * `node --max-old-space-size=… <entry>`).
 *
 * SEA Single document binary system does not explain Node CLI The flag, harness Lack of province argv in
 * `--max-old-space-size` it will fall into CLI the strict parseArgs, the
 * sub-process is now out of the picture — **SEA the next each
 * workflow run inevitable failure**. Modification and official plugin host The same amount
 * (official-plugin-runtime.ts of `officialPluginHostPrefixArgs`).
 *
 * SEA Judgment remains bootstrap Not to Dive harness: harness is app-free Only depend on
 * `@orvlet/dynamic-workflow` and node Not built, not found contracts The order is constant and should not be known
 * Which type of host is packed. `isSea` can only be injected for testing
 * — the default detector must return during the test process false,
 * “No” SEA Not to carry argsPrefix"It is also a clear fact.
 */
export function dynamicWorkflowChildSpawn(
  isSea: boolean = isSeaRuntime(),
): { argsPrefix: readonly string[] } | undefined {
  return isSea ? { argsPrefix: [ORVLET_DWF_CHILD_COMMAND] } : undefined;
}

/** SEA At the time of operation ( official-plugin-runtime.ts The same name helper Local mirror images, deliberately not through the file). */
function isSeaRuntime(): boolean {
  const getBuiltinModule = process.getBuiltinModule as
    | ((id: "node:sea") => { isSea(): boolean })
    | undefined;
  try {
    return getBuiltinModule?.("node:sea").isSea() === true;
  } catch {
    return false;
  }
}

/**
 * resume The Heavy Water: journal It has been recorded actor Session id ⇒ This is a rebound (session and news have already been closed,
 * `mintActorSessionId` It is clear that sessionId That was the year, driver The other side is mutual).
 * `resumeFromStore` from the stove message/part to rebuild
 * messageHistory — was interrupted tool call will be
 * hydrator to stick the unknown-outcome result (specs/interrupted-turns.md), It was murdered ask The correct word.
 *
 * `SessionNotFound` (the session line is cleaned) is not a mistake but a
 * recording exception in the case: return to a completely new sustained
 * path, actor returning from the sky — more than the whole run death is
 * honest.
 * The rest of the unusual (the lower layer is not misleading, house rule).
 */
async function attachActorSession(input: {
  actor: ActorRef;
  deps: DynamicWorkflowRunServiceDeps;
  runId: string;
  runtime: AgentRuntime;
  sessionId: SessionId;
}): Promise<"fresh" | "rehydrated"> {
  const { actor, deps, runId, runtime } = input;
  const journaledSessionId = deps.journal.getActor(runId, actor.siteId, actor.ordinal)?.sessionId;
  if (journaledSessionId === undefined) return "fresh";
  try {
    await runtime.resumeFromStore();
    // Session line, task link They were all over the past (the two) upsert), Replacement is no longer reconstructed.
    return "rehydrated";
  } catch (error) {
    if (!isSessionNotFound(error)) throw error;
    deps.logger?.warn?.("Dynamic workflow actor session pruned; starting fresh", {
      actor: refToString(actor),
      event: "dynamic_workflow.actor.rehydrate_fallback",
      module: "bootstrap.app",
      runId,
      sessionId: input.sessionId,
    });
    return "fresh";
  }
}

/** Structured judgment core of SessionNotFound (Do not rely on the wrong text to make the process judgment). */
function isSessionNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { type?: unknown }).type === CoreErrorType.SessionNotFound
  );
}

/**
 * actor Session Realization: Fall Session + Building task link (legacy The path is shown
 * script-workflow-runtime.ts).
 *
 * The order is**The load**of :`session_task_link.child_session_id` Yes `session(id)` There is FK,
 * So we have to get down to session and build it link. This is also ActorRuntimeFactory allowed to return Promise The reason.
 *
 * here**no longer**Subscribe to actor runtime The event: Live Channel child runtime of**The construction period**It is ready
 * (script-workflow-child-runtime.ts of eventSink → Father runtime The external sink The Old (Old)
 * `subscribeEvents` The trail is located below `ensureSessionPersistedForExternalActivity` After that,
 * And it will take SessionTitleUpdated written by sequenceNumber 1 — v4
 * networks are continuously waterproofed seq,
 * Subscribe from seq 2 Eternally waiting for one to never come again seq 1, transcript Permanent emptiness.
 */
async function persistActorSession(input: {
  actor: ActorRef;
  deps: DynamicWorkflowRunServiceDeps;
  parentSessionId?: string;
  runId: string;
  runtime: AgentRuntime;
  sessionId: SessionId;
}): Promise<void> {
  const { actor, deps, parentSessionId, runId, runtime, sessionId } = input;
  const title = `workflow subagent ${refToString(actor)}`;

  await runtime.ensureSessionPersistedForExternalActivity(title);

  if (deps.taskLinkStore) {
    await deps.taskLinkStore.createSessionTaskLink({
      childSessionId: sessionId,
      id: `tasklink_${randomUUID()}`,
      // rootWorkflowRunId intentionally leaving.**Experiential facts**(No guess): The list states that
      // `root_workflow_run_id text references workflow_run(id)`(migration 0007,
      // see session_task_link The direction), the direction **legacy** workflow_run The table, and workflow run The record is
      // dwf_run; migration runner opened pragma foreign_keys = on. against the real store Discovered by:
      // with workflow runId Called to Get `FOREIGN KEY constraint failed`, The missing is successful run Identity to go
      // There is no below FK of path Don’t put it"Repaired"to return.
      //
      // path A mini contract:`dwf/<runId>/<siteId>@<ordinal>`. runId the safety of the character; siteId Parts
      // Preserve the original `#`/`@`(The free text, and sanitize It’s in the form of session id by R).**No code today
      // Analyze it** — it serves people to read and future possible
      // front-page scanning ("This is run of all actor session").
      // If in the future you will run id Requirements are required, a rebuilding is needed
      // session_task_link of migration the FK Change or remove it.
      path: `dwf/${runId}/${refToString(actor)}`,
      ...(parentSessionId === undefined ? {} : { parentSessionId: parentSessionId as SessionId }),
      // and legacy of "workflow_agent"(script-workflow-runtime.ts)Intended distinction rather than reuse:
      // Both are different groups. legacy to do root_workflow_run_id The direction workflow_run and not empty, dwf to
      // The Leningrad is empty run Identity is path Sharing one role It is worth giving"by role Recall the quote
      // root_workflow_run_id"The consumer from dwf Get to null. The line is `text not null`, none CHECK,
      // none enum, No contract side zod (It is verified), so the new value is legal.
      role: "workflow_actor",
      status: "running",
    } satisfies CreateSessionTaskLinkInput);
  }
}

/**
 * the actor In which model it is actually written journal (`ActorRecord.resolvedModel`, Falled dwf_actor of
 * resolved_model and the line).
 *
 * Why must**Read the writing**: `putActor` The entire record is replaced, and the other fields of the record are replaced by the entire record ( name /
 * persona / sessionId)Not the function; write a single resolvedModel The record is written by the engine
 * Colded persona to delete.
 *
 * Why is driver Sidewriting: Sub-agent running on which model is the host fact (the father’s meeting was the choice at the time), the engine in createActor
 * The time is synchronized persona I can’t see it at the moment. the two sides of the engine putActor I will take this field through, see
 * dynamic-workflow of engine.ts / scheduler.ts.
 */
/**
 * The isolated actor's worktree: the journaled one when it still exists (a resumed run), otherwise
 * a new one from the Host, journaled before the actor's runtime is created. No Host port: the
 * actor fails rather than running in the task's own checkout.
 */
export async function resolveActorWorktree(input: {
  actor: ActorRef;
  deps: Pick<DynamicWorkflowRunServiceDeps, "journal" | "actorWorktrees" | "logger">;
  persona: PersonaSpec;
  runId: string;
}): Promise<ActorWorktree> {
  const { actor, deps, persona, runId } = input;
  const port = deps.actorWorktrees;
  if (!port) {
    throw new Error(
      "workflow agent isolation 'worktree' needs the Orvlet desktop Host, which creates and owns worktrees; it is not available in this runtime.",
    );
  }
  const existing = deps.journal.getActor(runId, actor.siteId, actor.ordinal);
  if (existing?.worktree && (await port.exists(existing.worktree.path))) return existing.worktree;
  if (existing?.worktree) {
    deps.logger?.warn?.("Dynamic workflow actor worktree is gone; creating a new one", {
      actor: refToString(actor),
      event: "dynamic_workflow.actor.worktree_recreated",
      module: "bootstrap.app",
      runId,
    });
  }
  const created = await port.create({ label: persona.name ?? refToString(actor) });
  const current = deps.journal.getActor(runId, actor.siteId, actor.ordinal);
  deps.journal.putActor({
    ...(current ?? { runId, siteId: actor.siteId, ordinal: actor.ordinal }),
    worktree: created,
  });
  return created;
}

export function journalActorResolvedModel(input: {
  actor: ActorRef;
  journal: JournalStorePort;
  selection: ModelSelection;
  runId: string;
}): void {
  const { actor, journal, selection, runId } = input;
  const existing = journal.getActor(runId, actor.siteId, actor.ordinal);
  journal.putActor({
    ...(existing ?? { runId, siteId: actor.siteId, ordinal: actor.ordinal }),
    resolvedModel: formatActorResolvedModel(selection),
  });
}

/** journal by R `resolvedModel` The Writing:`providerId/modelId`, and pin The Law of Reading ( workflow-actor-model.ts)the opposite. */
function formatActorResolvedModel(selection: ModelSelection): string {
  return `${selection.providerId}/${selection.modelId}`;
}

/**
 * An initialized actor runtime requires a model selection: child actors inherit the parent session's
 * current selection (script-workflow-child-runtime.ts).
 * If the parent session has no model selection, fail fast with an error rather than pinning an undefined model.
 */
function requireActorModelSelection(runtime: AgentRuntime, actor: ActorRef): ModelSelection {
  const selection = runtime.getSessionModelSelection();
  if (selection === undefined) {
    throw new Error(
      `actor Meeting has no model choice, not recording resolvedModel: ${actor.siteId}#${actor.ordinal}`,
    );
  }
  return selection;
}

/**
 * resume of pin Read: This actor in journal in recorded `resolvedModel`(`providerId/modelId`).
 *
 * only resume only then is the value readable: the engine replay `createActor` Take the field carry-forward Save it down;
 * all new run in runtime At the moment of the factory operations, there is no analysis of the results, natural absence.**must be created runtime Read before**,
 * because `journalActorResolvedModel` then the analysis will be written
 * back to the same field — late reading will bring the result
 * Wrong in a round pin. pin with Ben run of subagentModel Who is the priority, see workflow-actor-model.ts
 * (run Choose to the top; pin Only keep no run The lack of choice, persona Freezing that half of the constant persistence.”
 */
function pinnedActorModel(input: {
  actor: ActorRef;
  journal: JournalStorePort;
  runId: string;
}): string | undefined {
  return input.journal.getActor(input.runId, input.actor.siteId, input.actor.ordinal)
    ?.resolvedModel;
}
