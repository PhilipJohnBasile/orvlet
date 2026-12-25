// ============================================================
// Dynamic Workflow Run Service: The opening of the entrance ( submit / amend / resume)“Compiled once”
// ============================================================
// dynamic-workflow-run-service.ts to the top oxlint max-lines The limit ( 400 and take the `submit` /
// `resume` The two entrances are shared with them compileOnce / mintRunId This document is disclosed; the public is still
// dynamic-workflow-run-service.ts Export: The two entrance directions are opposite, never shared door (the file head on that side is unchanged) 1),
// But they share the same registration, the same residence table with the
// same accounting — this three way
// {@link DynamicWorkflowRunEntryContext} from service In the form of submission, this document does not hold any of its own status.

import { createHash, randomUUID } from "node:crypto";
import type {
  DynamicWorkflowRunAmendRequest,
  DynamicWorkflowRunAmendResult,
  DynamicWorkflowRunResumeOptions,
  DynamicWorkflowRunResumeResult,
  DynamicWorkflowRunSubmitRequest,
  DynamicWorkflowRunSubmitResult,
  TraceContext,
} from "@orvlet/contracts";
import {
  buildAskSpecs,
  collectDiagnostics,
  collectSites,
  collectWorldRunCommands,
  createWorkflowProgram,
  deriveActorSubmitProfilesFor,
  lowerWorkflow,
  synthesizeAskSchemas,
  type Caps,
  type CompileDiagnostic,
  type ImportedRunCache,
  type RunSettlement,
  type WorkflowProgram,
} from "@orvlet/dynamic-workflow";
import { formatModelPickerValue } from "@orvlet/shared/model-selection";
import type { TurnOrigin } from "@orvlet/shared/dec2026-audit-hardening";
import type { ModelSelection } from "@orvlet/shared/model-selection";
import {
  buildImportedCache,
  preflightAmendImport,
  rebuildImportedCacheForResume,
} from "./dynamic-workflow-import.js";
import {
  launchDynamicWorkflowRun,
  type CompiledDynamicWorkflowScript,
} from "./dynamic-workflow-run-launch.js";
import {
  readRunLaunchAnchor,
  readRunScriptPath,
  readRunSubagentModel,
  resolveLaunchAnchor,
  type RunLaunch,
} from "./dynamic-workflow-run-launch-anchor.js";
import { isResumableRecord, type RunRegistryEntry } from "./dynamic-workflow-run-observation.js";
import type { DynamicWorkflowRunServiceDeps } from "./dynamic-workflow-run-service.js";
import type { WorkflowEscalationRegistry } from "./workflow-escalation-registry.js";

/**
 * Two entrances are needed service The internal state. all of this**citation**Instead of a copy: the registration and staying tables are service The one part,
 * `trackSettlement` is service The accounting account (final entry item, failure to one, accounting notification),`caps` is submit
 * The highest level of the track is calculated according to the current parallel detection ( resume The followers journal in the record caps, without it).
 */
export interface DynamicWorkflowRunEntryContext {
  deps: DynamicWorkflowRunServiceDeps;
  runs: Map<string, RunRegistryEntry>;
  escalations: WorkflowEscalationRegistry;
  /**
   * This time started caps. The entrance is**requested**upper concurrency bound (`CreateWorkflow` / `AmendWorkflow` of
   * `max_concurrency`, It has been assigned by the tool layer to a number or absence: the absence is the ceiling, and it is given to [1, The roof].
   */
  caps: (requestedMaxConcurrency?: number) => Caps;
  trackSettlement: (
    runId: string,
    entry: RunRegistryEntry,
    launched: Promise<RunSettlement>,
  ) => Promise<RunSettlement>;
}

/** `DynamicWorkflowRunPort.submit` Representation of: New run, No front drive, no cache. */
export async function submitDynamicWorkflowRun(
  ctx: DynamicWorkflowRunEntryContext,
  request: DynamicWorkflowRunSubmitRequest,
): Promise<DynamicWorkflowRunSubmitResult> {
  const runId = startNewRun(ctx, {
    runId: mintRunId(),
    scriptText: request.scriptText,
    cwd: request.cwd,
    ...(request.name === undefined ? {} : { name: request.name }),
    ...(request.args === undefined ? {} : { args: request.args }),
    ...(request.parentSessionId === undefined ? {} : { parentSessionId: request.parentSessionId }),
    ...(request.toolCallId === undefined ? {} : { toolCallId: request.toolCallId }),
    ...(request.launchInputId === undefined ? {} : { launchInputId: request.launchInputId }),
    ...(request.phaseNames === undefined ? {} : { phaseNames: request.phaseNames }),
    ...(request.maxConcurrency === undefined ? {} : { maxConcurrency: request.maxConcurrency }),
    ...(request.subagentModel === undefined ? {} : { subagentModel: request.subagentModel }),
    // Screenshots and sub-agent models: original download,
    // The port does not make any assumptions — writing without writing the
    // draft is the fact that the tool side, the absence is really no document.
    ...(request.scriptPath === undefined ? {} : { scriptPath: request.scriptPath }),
    ...(request.phaseAlongside === undefined ? {} : { phaseAlongside: request.phaseAlongside }),
    ...(request.actorsFullAccess === true ? { actorsFullAccess: true as const } : {}),
    ...(request.turnOrigin === undefined ? {} : { turnOrigin: request.turnOrigin }),
    trace: request.trace,
  });
  return { ok: true, runId };
}

/**
 * `DynamicWorkflowRunPort.amend` The realization body.
 *
 * The order is the whole word:
 *   1. **Pre-examination** the advance (existence) ∧ the full boundary) —
 *      when rejected, nothing was moving, the front drives the old running;
 *   2. The new id;
 *   3. Flight in front of the `{ superseded: newRunId }` cancelled and
 *      **await its own calculation promise** — not a supertime
 *      Not a query journal; The advance is calculated `stopped(superseded, supersededBy)`;
 *   4. Building cache from the fixed front drive — pre-examination has
 *      passed, here again rejected may only be the host failure, thrown up;
 *   5. with all new submit The same one launch Start the way, take it `resumedFrom` with the cache.
 *
 * The old version `submit({resumeFrom})` Returning before the flight `not_amendable`, The model can only TaskStop → Routing to
 * stopped → 3 steps to submit; this method puts the stop and the settlement waiting for receipt service, The competition disappears.
 */
export async function amendDynamicWorkflowRun(
  ctx: DynamicWorkflowRunEntryContext,
  request: DynamicWorkflowRunAmendRequest,
): Promise<DynamicWorkflowRunAmendResult> {
  const { deps, runs } = ctx;
  const preflight = preflightAmendImport(deps.journal, request.predecessorRunId);
  if (!preflight.ok) {
    deps.logger?.info?.("Dynamic workflow amend refused", {
      event: "dynamic_workflow.amend.refused",
      module: "bootstrap.app",
      predecessorRunId: request.predecessorRunId,
      reason: preflight.reason,
    });
    return { ok: false, reason: preflight.reason };
  }
  const predecessor = preflight.run;
  const runId = mintRunId();

  // See in-flight: prefer **this process's register** over the journal state: if the journal says running but the register does not, it is something else
  // The process (or the death process) run, this service can't stop or wait
  // — according to the settlement processed, let the end-door to the
  // construction of the imports speak
  // (The end of the day, see below).
  const live = runs.get(request.predecessorRunId);
  let supersededRunId: string | undefined;
  if (live !== undefined && live.terminal === undefined) {
    live.controller.abort({ superseded: runId });
    // Get your own account ahead promise (and waitForTask The same promise; trackSettlement Ensure that it never reject).
    await live.settlement;
    supersededRunId = request.predecessorRunId;
    deps.logger?.info?.("Dynamic workflow run superseded by an amendment", {
      event: "dynamic_workflow.amend.superseded",
      module: "bootstrap.app",
      predecessorRunId: request.predecessorRunId,
      runId,
    });
  }

  const built = await buildImportedCache(deps, request.predecessorRunId);
  if (!built.ok) {
    // Pre-examination has been passed: run the existence, the boundaries are
    // complete; there is also rejected only the “front-driven non-final”
    // remains — the record says it is not flying
    // journal It says it is still running (other process holds). this is not the model can change the input, throwing the link failure.
    throw new Error(
      `dynamic workflow amend could not import from run ${request.predecessorRunId} after preflight: ${built.reason}`,
    );
  }

  // The starting point:**After the advance settlement**Read again once. preflight That part is the fast picture before stopping, using it will miss the last round of the front drive
  // expenditure — repair one in flight run this is the most common way to
  // use. Read not the line 0 processing (the front drive has just been
  // cleaned).
  const settledPredecessor = deps.journal.getRun(request.predecessorRunId);
  const inheritedTokens = settledPredecessor?.spentTokens ?? 0;
  // It is only available in the time of calling ( GUI"Configuration” re-run is forwarding your script, see port field notes); tool route
  // No, no, no, No, No, no. No. No, No. No. no, No. no. no, no. no / The entire field is absent.
  const inheritedArgs =
    request.inheritArgs === true && settledPredecessor?.args !== undefined
      ? settledPredecessor.args
      : undefined;

  startNewRun(ctx, {
    runId,
    scriptText: request.scriptText,
    cwd: request.cwd,
    inheritedTokens,
    // Showing the name along the front drive: Modification is the next version of the same work, and a change of name in the card and notification will only make the user think it is another workflow.
    ...(request.name !== undefined
      ? { name: request.name }
      : predecessor.name === undefined
        ? {}
        : { name: predecessor.name }),
    ...(inheritedArgs === undefined ? {} : { args: inheritedArgs }),
    ...(request.parentSessionId === undefined ? {} : { parentSessionId: request.parentSessionId }),
    ...(request.toolCallId === undefined ? {} : { toolCallId: request.toolCallId }),
    ...(request.phaseNames === undefined ? {} : { phaseNames: request.phaseNames }),
    // “Supporting the upper world does not inherit from the advance drive: ‘Forgetting is the way to the advance driver’ is**The tool**The Three,`AmendWorkflow` of
    // resolveInput It has been classified as a number or absence here (absence) = If the port is inherited again,
    // "The limitation of the limitation.”`null`)I will never get here.
    ...(request.maxConcurrency === undefined ? {} : { maxConcurrency: request.maxConcurrency }),
    // Subagent model is likewise not inherited from previous runs: omitted means falling back
    // to the session model. If inherited here, explicit null/default reset would be lost.
    ...(request.subagentModel === undefined ? {} : { subagentModel: request.subagentModel }),
    // Screenshots documentation**Never to be inherited**: This is the document that is modified from which scripts (`path` Submitted is
    // The document, which is submitted by the NFC, is the draft that has just been written). along the path of the front drive, the model is equal to let the next time to edit the old script.
    ...(request.scriptPath === undefined ? {} : { scriptPath: request.scriptPath }),
    ...(request.phaseAlongside === undefined ? {} : { phaseAlongside: request.phaseAlongside }),
    // Never inherited from the predecessor: only this amendment's own confirmation can allow it.
    ...(request.actorsFullAccess === true ? { actorsFullAccess: true as const } : {}),
    ...(request.turnOrigin === undefined ? {} : { turnOrigin: request.turnOrigin }),
    trace: request.trace,
    imported: { cache: built.cache, resumedFrom: built.resumedFrom },
  });
  return { ok: true, runId, ...(supersededRunId === undefined ? {} : { supersededRunId }) };
}

interface StartNewRunInput {
  runId: string;
  scriptText: string;
  cwd: string;
  name?: string;
  args?: Record<string, unknown>;
  parentSessionId?: string;
  toolCallId?: string;
  launchInputId?: string;
  /** Screenshots of the Screenshot ( submit and amend All posts tagged: modified**The new script**The stage table). */
  phaseNames?: string[];
  /** The request is combined to the top; the absence is the roof {@link DynamicWorkflowRunEntryContext.caps} and R. */
  maxConcurrency?: number;
  /**
   * this run The sub-agent model. In absentia, the sub-agent runs on the session model.
   * Structured choices come in, down the stock picker the string — see
   * startNewRun the note.
   */
  subagentModel?: ModelSelection;
  /**
   * this run The absolute path of the script file. the absence is this
   * run No edited script files. purely model face data: not involved in execution, not involved resume The test.
   */
  scriptPath?: string;
  /** Matches `phaseNames` to indicate concurrent execution groups. */
  phaseAlongside?: number[][];
  /**
   * The user allowed Full access for this run's actors in its confirmation
   * (specs/dynamic-workflows.md, "Permission mode"). Held in memory for this launch only.
   */
  actorsFullAccess?: true;
  /** The origin of the command that started the run (row #3453); absent: the turn of `trace`. */
  turnOrigin?: TurnOrigin;
  trace: TraceContext;
  /**
   * this run usage baseline (after predecessor settlement `spentTokens`). amend The road is new, new submit The absence (= 0).
   */
  inheritedTokens?: number;
  /** amend The path: lineage Indications and import cache appear. */
  imported?: { cache: ImportedRunCache; resumedFrom: string };
}

/**
 * submit and amend Combined start end: compilation → The Point → Articles of registration → fire-and-forget launch.
 * return runId (Synchronization: The registration item has already existed before this function returns, see the note below).
 */
function startNewRun(ctx: DynamicWorkflowRunEntryContext, input: StartNewRunInput): string {
  const { deps, runs, escalations } = ctx;
  const { imported, runId } = input;
  const compiled = compileOnce(input.scriptText);
  // The upper world is only**once**: It must be followed EngineConfig Falled dwf_run.caps_max_concurrency, Also as
  // Copy of the registration section ( journal before appearance getTask / getRunDetail The only place to read.)
  // Two counts would be the same as allowing two readings to give different numbers at the moment when the ceiling changes.
  const caps = ctx.caps(input.maxConcurrency);
  // Formation of the character (`providerId/modelId[$reasoningLevel]`). Port receipt is a structured choice, and journal
  // Events, two readings and progress loading are one string — once again,
  // the whole journey is transferred.
  const subagentModel =
    input.subagentModel === undefined ? undefined : formatModelPickerValue(input.subagentModel);

  // Start point: modify the front drive along, direct start with display values, chat activity wheels,
  // No one is built, the engine is built run That life recorded it run-launched.
  // Screenshots and scripts run The sub-agent model and curve point and incorporated: repair continuation along the front drive inputId,
  // But using**The new script**The stage table, and never inherit the model of the advance, so both do not enter resolveLaunchAnchor.
  const launch: RunLaunch = {
    ...resolveLaunchAnchor({
      ...(input.launchInputId === undefined ? {} : { requested: input.launchInputId }),
      trace: input.trace,
      ...(deps.resolveLaunchInputId === undefined
        ? {}
        : { resolveLaunchInputId: deps.resolveLaunchInputId }),
      ...(imported === undefined
        ? {}
        : (() => {
            const predecessor = readRunLaunchAnchor(deps.journal, imported.resumedFrom);
            return predecessor === undefined ? {} : { predecessor };
          })()),
    }),
    ...(input.phaseNames === undefined ? {} : { phaseNames: input.phaseNames }),
    // The sub-agent model and the stage table are matched with the car (not entering the same way) resolveLaunchAnchor: Modeling is never inherited by the model of the advanced driver).
    // 0 is SQL — he lives in this event `dwf_run` there is no corresponding
    // column (intentionally not to move).
    ...(subagentModel === undefined ? {} : { subagentModel }),
    // Screenshots and sub-agent models and match the car (not entering the same way) resolveLaunchAnchor: The amendment is the new script document).
    // 0 is SQL — he lives in this event `dwf_run` there is no corresponding
    // column.
    ...(input.scriptPath === undefined ? {} : { scriptPath: input.scriptPath }),
    ...(input.phaseAlongside === undefined ? {} : { phaseAlongside: input.phaseAlongside }),
  };

  // Registration must be started before: cancellation may be at submit Any time after returning arrives, and the back tracker will also arrive
  // Start the quick query — the registration is “run the only synchronic
  // fact that exists (journal of dwf_run to
  // The engine has to be built, and a few micro tasks are late.)
  const controller = new AbortController();
  const entry: RunRegistryEntry = {
    controller,
    startedAt: new Date(),
    ...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId }),
    ...(input.parentSessionId === undefined ? {} : { parentSessionId: input.parentSessionId }),
    // The face is up journal The only item key and label source that can be read before the line appears (see RunRegistryEntry).
    cwd: input.cwd,
    ...(input.name === undefined ? {} : { name: input.name }),
    scriptText: input.scriptText,
    // Concurrency limit copy: preserves concurrency setting in the registry entry
    // before the journal row is persisted.
    maxConcurrency: caps.maxConcurrency,
    // Copy of the gap of the sub-agent model, parallel to the upper line (see RunRegistryEntry.subagentModel). Here is
    // "Structured choices → Regulation of the string.”**The only**One point: recording `run-launched` It is the one, two readings and
    // `run-started` The load is read as well, so the format cannot be crossed between three places.
    ...(subagentModel === undefined ? {} : { subagentModel }),
    // Copy of the scripts of the scratch file, synchronized with the sub-agent model (see RunRegistryEntry.scriptPath).
    ...(input.scriptPath === undefined ? {} : { scriptPath: input.scriptPath }),
    ...(imported === undefined ? {} : { resumedFrom: imported.resumedFrom }),
    // Copy of the interval of the starting point of use, with the parallel upper line homogeneity: journal Before the line falls, two pages can only be read from the article to the use,
    // Repair a new one that has just started run just in those small tasks —
    // the newspaper 0 it will be detailed: “this lineage no cost.”
    ...(input.inheritedTokens === undefined ? {} : { inheritedTokens: input.inheritedTokens }),
    // The real calculation promise Substitute below; first place to meet the type (synchronization is visible).
    settlement: Promise.resolve<RunSettlement>({ status: "stopped", reason: "user" }),
  };
  runs.set(runId, entry);

  // fire-and-forget: Never in submit by R await The settlement. submit The contract is “start and deliver” runId".
  entry.settlement = ctx.trackSettlement(
    runId,
    entry,
    launchDynamicWorkflowRun({
      caps,
      compiled,
      cwd: input.cwd,
      deps,
      // name and scriptText / cwd The same data route: launch → harness Transmitted as well EngineConfig,
      // The engine is createRun time falling dwf_run.name. Service do not do
      // the second time UPDATE added — that will
      // Created dwf_run the second writer (the file-header invariant 1 The same argument).
      ...(entry.name === undefined ? {} : { name: entry.name }),
      // Take the same data path: launch → harness → EngineConfig (Falled args_json)+ spawn
      // payload (Injection in a sandbox args The entire field is absent, the entire script is absent.
      ...(input.args === undefined ? {} : { args: input.args }),
      ...(entry.parentSessionId === undefined ? {} : { parentSessionId: entry.parentSessionId }),
      escalationRegistry: escalations,
      runId,
      scriptText: input.scriptText,
      signal: controller.signal,
      ...(entry.toolCallId === undefined ? {} : { toolCallId: entry.toolCallId }),
      // lineage The indicator and cache tables are to be downward ( launch → harness → EngineConfig): The first fell dwf_run
      // of resumed_from (createRun Once written death), the latter only lives in this execution.
      ...(imported === undefined
        ? {}
        : { importedCache: imported.cache, resumedFrom: imported.resumedFrom }),
      // Start the same path ( launch → harness → EngineConfig): The engine is written spent_tokens The initial value.
      ...(input.inheritedTokens === undefined ? {} : { inheritedTokens: input.inheritedTokens }),
      // The sub-agent model is not just going the way: it is in launch I see above RunLaunch), with the same one `run-launched`
      // Falled journal, launch The side then removes from the same object to the solution to the choice given to the actor runtime The factory.
      launch,
      ...(input.actorsFullAccess === true ? { actorsFullAccess: true as const } : {}),
      ...runOriginOf(deps, input.turnOrigin, input.trace),
    }),
  );

  return runId;
}

/** `DynamicWorkflowRunPort.resume` The realization body. */
export async function resumeDynamicWorkflowRun(
  ctx: DynamicWorkflowRunEntryContext,
  runId: string,
  options?: DynamicWorkflowRunResumeOptions,
): Promise<DynamicWorkflowRunResumeResult> {
  const { deps, runs, escalations } = ctx;
  const record = deps.journal.getRun(runId);
  if (record === undefined) return { ok: false, reason: "not_found" };
  // in-process In Flying runId: journal The state is running, It is not possible to recover; single-column reason is
  // because this and an unrecoverable terminal state require different caller actions (wait for settlement vs to give up).
  const live = runs.get(runId);
  if (live !== undefined && live.terminal === undefined) {
    return { ok: false, reason: "already_running" };
  }
  // Replaced replaced run The Single reason: requires a different caller action from an unrecoverable terminal state (inspect the successor vs to give up).
  if (record.status === "stopped" && record.stopReason === "superseded") {
    return { ok: false, reason: "superseded" };
  }
  if (!isResumableRecord(record)) return { ok: false, reason: "not_resumable" };
  // scriptText The shell begins workflow-live-run; Earlier records have no recurable script.
  if (record.scriptText === undefined) return { ok: false, reason: "script_missing" };

  // The stored script text in the journal was written against the facade at that time,
  // and might not pass current type checks. If the script fails diagnostics, return
  // a structured refusal with diagnostics so UI/TUI/tools can guide the user to AmendWorkflow
  // instead of generic execution failure. The workflow program is reused for single compilation.
  const workflow = createWorkflowProgram(record.scriptText);
  const diagnostics = collectDiagnostics(workflow.program);
  if (diagnostics.length > 0) {
    deps.logger?.warn?.("Dynamic workflow resume refused: stored script no longer compiles", {
      diagnosticCount: diagnostics.length,
      event: "dynamic_workflow.resume.compile_failed",
      module: "bootstrap.app",
      runId,
    });
    return {
      ok: false,
      reason: "compile_failed",
      message: boundedResumeDiagnostics(runId, diagnostics),
    };
  }
  const compiled = compileProgram(record.scriptText, workflow);
  // Service end pre-examination (the engine is still two times tested, the defence depth): the record itself is rewrite by external forces ( scriptText and
  // scriptHash not to be registered, not to start — the engine side
  // synchronization error will record the article into the book
  // failed The final, hiding the fact that the “record is still repairable”.
  if (record.scriptHash !== undefined && record.scriptHash !== compiled.scriptHash) {
    deps.logger?.warn?.("Dynamic workflow resume refused: script hash mismatch", {
      event: "dynamic_workflow.resume.script_hash_mismatch",
      expected: record.scriptHash,
      got: compiled.scriptHash,
      module: "bootstrap.app",
      runId,
    });
    return { ok: false, reason: "script_mismatch" };
  }

  // Modified run of resume: Restoration of import cache.
  // The fate of the consumption in the run of journal It is true, as usual replay The short path; unconsumed imports only live in memory,
  // No reconstruction will be made in this continuation live Re-building and submission is the same pure function to read the same front drive
  // journal, the certainty is established — the engine is based on run the
  // discrepancy of the record (imported-cache.ts of
  // reconcileRecorded), Both sides are not wrong.
  //
  // **The failure of reconstruction will never fall resume**: the advance
  // journal is modified run continuous dependence, but just accelerating
  // the structure —
  // Lost is expensive, no mistake. the front drive is cleaned / Border doors are no longer passing the time without cache start, unconsumed imports are degraded
  // live to be implemented, and run own journal The line remains replay.
  const rebuilt =
    record.resumedFrom === undefined
      ? undefined
      : await rebuildImportedCacheForResume(deps, {
          predecessorRunId: record.resumedFrom,
          runId,
        });

  // Replacement of registration: with runId, new AbortController, the new
  // accounting promise — cancel restore available from now on.
  // must be first launch (Header No change 5: The article is watcher the condition).
  const resumedSubagentModel = readRunSubagentModel(deps.journal, runId);
  const resumedScriptPath = readRunScriptPath(deps.journal, runId);
  const controller = new AbortController();
  const entry: RunRegistryEntry = {
    controller,
    startedAt: new Date(),
    ...(record.toolCallId === undefined ? {} : { toolCallId: record.toolCallId }),
    ...(record.parentSessionId === undefined ? {} : { parentSessionId: record.parentSessionId }),
    // Data on the upper gap (see) RunRegistryEntry): resume The authority is journal in the record,
    // Here is just a copy of the same fact. cwd and below launch The value of the source.
    cwd: record.cwd ?? process.cwd(),
    ...(record.name === undefined ? {} : { name: record.name }),
    scriptText: record.scriptText,
    // Sub-agent model: read one event head copy into the article (see RunRegistryEntry.subagentModel). Value of construction run that life
    // Writing to die `run-launched` on, on run The rest of life is unchanged, so copy down will not break down with the event; copy after two readings
    // There is only one rule — there are articles that read the article,
    // only the cold is going to clear the incident.
    ...(resumedSubagentModel === undefined ? {} : { subagentModel: resumedSubagentModel }),
    // Script path: copied into registry from the event header; immutable for the lifetime of this run.
    ...(resumedScriptPath === undefined ? {} : { scriptPath: resumedScriptPath }),
    settlement: Promise.resolve<RunSettlement>({ status: "stopped", reason: "user" }),
  };
  runs.set(runId, entry);

  entry.settlement = ctx.trackSettlement(
    runId,
    entry,
    launchDynamicWorkflowRun({
      // caps The followers journal The record: spentTokens It is against this caps The cumulative,
      // It is equal to a silent gate.
      caps: record.caps,
      compiled,
      cwd: record.cwd ?? process.cwd(),
      deps,
      ...(record.name === undefined ? {} : { name: record.name }),
      // resume restores the recorded execution args and never accepts new args;
      // the workflow run identity is bound to its original arguments and script.
      // Changing arguments requires submitting a new run with a new approval window.
      ...(record.args === undefined ? {} : { args: record.args }),
      // The sub-agent model is not downloaded: it lives with the shell point `run-launched`, Building run That life was written to death launch Side of
      // from itself journal The event head read back (the above copy of the article is the same reading). and caps / args The same discipline
      // — once run the identity includes which model it runs on, resume the
      // resting part, never accepting the new.
      ...(record.parentSessionId === undefined ? {} : { parentSessionId: record.parentSessionId }),
      // The two entrances share the same standing table (see the field note above).
      escalationRegistry: escalations,
      runId,
      scriptText: record.scriptText,
      signal: controller.signal,
      ...(record.toolCallId === undefined ? {} : { toolCallId: record.toolCallId }),
      // resumedFrom No more download: createRun It was written dead before it was submitted resume There is a motor on the road
      // Well, not going at all createRun. Only the rebuilt cache needs to be kept.
      ...(rebuilt === undefined ? {} : { importedCache: rebuilt }),
      // Whoever resumes the run decides its actors' origin (row #3453).
      ...runOriginOf(deps, options?.turnOrigin, options?.trace),
    }),
  );

  return {
    ok: true,
    runId,
    ...(record.toolCallId === undefined ? {} : { toolCallId: record.toolCallId }),
  };
}

/**
 * Compiled once: one ts.Program At the same time, the site table, schema synthesis and lowering.
 *
 * The dirty script is hardly failed here**not built run**: handler only when `ok` Time to change submit, Go to the dirty script
 * The defensive check is the same compilation of the program diagnosis and no longer the second Program
 * (That will destroy the “compilation once”). Resume repeat with the same
 * function journal the original text — byte-identical of
 * The script must necessarily pass the same test.
 */
function compileOnce(scriptText: string): CompiledDynamicWorkflowScript {
  return compileProgram(scriptText, createWorkflowProgram(scriptText));
}

/** resume Refusing the upper limit of diagnosis in the document (started directly with the center) compile_failed the same level). */
const RESUME_DIAGNOSTICS_MAX_CHARS = 2000;

/** compile_failed People can read the diagnosis: one line one `L:C message`, The whole has boundaries. */
function boundedResumeDiagnostics(runId: string, diagnostics: CompileDiagnostic[]): string {
  const body = [
    `The stored script of run ${runId} no longer compiles against the current workflow facade:`,
    ...diagnostics.map(
      (diagnostic) => `L${diagnostic.line}:C${diagnostic.column} ${diagnostic.message}`,
    ),
  ].join("\n");
  return body.length > RESUME_DIAGNOSTICS_MAX_CHARS
    ? `${body.slice(0, RESUME_DIAGNOSTICS_MAX_CHARS - 1)}…`
    : body;
}

/**
 * compileOnce The second half: Yes**built well** Program Make a site table / schema synthesized / lowering. resume Use the same first
 * Resume uses the same program instance to avoid recompiling.
 */
function compileProgram(
  scriptText: string,
  workflow: WorkflowProgram,
): CompiledDynamicWorkflowScript {
  const diagnostics = [
    ...workflow.program.getSyntacticDiagnostics(),
    ...workflow.program.getSemanticDiagnostics(),
  ];
  if (diagnostics.length > 0) {
    throw new Error(
      `dynamic workflow submit received a script that does not typecheck (${diagnostics.length} diagnostics); no run was created`,
    );
  }

  const table = collectSites(workflow);
  const { diagnostics: schemaDiagnostics, schemas } = synthesizeAskSchemas(workflow, table);
  if (schemaDiagnostics.length > 0) {
    throw new Error(
      `dynamic workflow submit received a script with unsupported ask result types: ${schemaDiagnostics
        .map((diagnostic) => `L${diagnostic.line}:C${diagnostic.column} ${diagnostic.message}`)
        .join("; ")}`,
    );
  }
  // world.run The command set is collected in the same compilation (autorised page: compilation time letter volume) + Confirm the window display + driver and reexamination).
  // Not literally cmd in handler of analyze The stage has been blocked back; there is also a connection error, hard failure is not built run.
  const worldRun = collectWorldRunCommands(workflow, table);
  if (worldRun.diagnostics.length > 0) {
    throw new Error(
      `dynamic workflow submit received a script with non-literal world.run commands (${worldRun.diagnostics.length} diagnostics); no run was created`,
    );
  }

  // buildAskSpecs is askSpecs The only correct structure: untyped The site is noted {typed:false}.
  // using schemas The key to build will give untyped The site is completely absent, and the engine puts the absence as a link error hard fail.
  const askSpecs = buildAskSpecs(table, schemas);

  return {
    askSpecs,
    // each of actor The site submit profile: in**The same**
    // Program Explain up + The site is projected ( analyzeWorkflowScript in handler of analyze The phase is on the same text
    // Through these two steps), it’s still “compiling once”. resume using the same function byte-identical The text is recounted, the certainty is established.
    actorSubmitProfiles: deriveActorSubmitProfilesFor(workflow, table, askSpecs),
    declaredRunCommands: new Set(worldRun.commands),
    lowered: lowerWorkflow(workflow, table).code,
    // scriptHash The ownership is**here**, Not in harness. harness At the same time scriptText and lowered,
    // Do not test whether both of them are aligned — the test is the same as
    // running the compilation again, and it is the time that the
    // “compilation once” is to save
    // (harness.ts Write this as an unchanged calling party). so Hash must be counted on the author’s original text:
    // If the harness Hash, “The text she sees,” lowered The path is lowered The function of Hash,
    // while resume the original is the author — this function is produced
    // from the same compilation at the same time
    // lowered and hash, Both are constructed in accordance with the structure.
    scriptHash: createHash("sha256").update(scriptText, "utf8").digest("hex"),
  };
}

/**
 * run id. The character set must be safe: it will enter actor session id, URL, File route and log, so only use
 * `[A-Za-z0-9-]`(randomUUID The output is the set of characters), never contains `#`/`@`/`/`.
 */
function mintRunId(): string {
  return `dwfrun-${randomUUID()}`;
}

/**
 * The origin a run's actors take (row #3453): the starting command's own, else that of the turn
 * named by the trace; absent when unknown, so the actors fail closed to `automatic`.
 */
function runOriginOf(
  deps: Pick<DynamicWorkflowRunServiceDeps, "resolveTurnOrigin">,
  turnOrigin: TurnOrigin | undefined,
  trace: TraceContext | undefined,
): { parentTurnOrigin?: TurnOrigin } {
  const origin = turnOrigin ?? (trace === undefined ? undefined : deps.resolveTurnOrigin?.(trace));
  return origin === undefined ? {} : { parentTurnOrigin: origin };
}
