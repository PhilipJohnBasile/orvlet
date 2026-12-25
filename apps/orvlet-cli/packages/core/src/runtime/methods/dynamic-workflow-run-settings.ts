import { randomUUID } from "node:crypto";
import {
  AMEND_WORKFLOW_TOOL_NAME,
  boundWorkflowLaunchMeta,
  createWorkflowPhaseAlongside,
  createWorkflowPhaseNames,
  type DynamicWorkflowRunSnapshot,
  type TraceContext,
  type WorkflowSettingsAmendMeta,
} from "@orvlet/contracts";
import { uuidv7 } from "@orvlet/shared";
import type { TurnOrigin } from "@orvlet/shared/dec2026-audit-hardening";
import {
  resolveAmendMaxConcurrency,
  resolveAmendSubagentModelChoice,
} from "../../tool/handlers/amend-workflow-resolve.js";
import { resolveKeptScriptFile } from "../../tool/handlers/amend-workflow-source.js";
import { parseWorkflowSubagentModel } from "../../tool/handlers/model-reference.js";
import {
  boundGraphOfAnalysis,
  displayOfAnalysis,
} from "../../tool/handlers/workflow-analysis-display.js";
import {
  resolveWorkflowDraftName,
  writeWorkflowDraft,
} from "../../tool/handlers/workflow-drafts.js";
import { analyzeScript } from "../../tool/handlers/workflow-script-analysis.js";
import type { ExecutableToolCall } from "../../tool/types.js";
import { createRuntimeCommandId } from "../command-queue.js";
import { traceContextToLogContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { boundedCompileDiagnostics } from "./dynamic-workflow-run-start.js";

/**
 * GUI "configuration" request. The two settings are three-state:
 * unset = follow, `null` = restore the default (session model) / the flight limit, value = set.
 */
export interface AmendWorkflowRunSettingsInput {
  runId: string;
  subagentModel?: string | null;
  maxConcurrency?: number | null;
  /** The origin of the command (row #3453); absent: the person's own click in this window. */
  turnOrigin?: TurnOrigin;
  traceContext?: TraceContext;
}

/** The rejection reason uses the same literal as `workflowRunSettingsRejectionReasonSchema`. */
export type AmendWorkflowRunSettingsRejection =
  | "not_found"
  | "not_configurable"
  | "unchanged"
  | "script_missing"
  | "model_unavailable"
  | "compile_failed"
  | "missing_boundaries"
  | "start_failed";

export type AmendWorkflowRunSettingsResult =
  | { ok: true; runId: string; toolCallId: string; supersededRunId?: string }
  | { ok: false; reason: AmendWorkflowRunSettingsRejection; message?: string };

/** For this run the two settings are one shape: absent = the default (session model) / the flight limit). */
interface RunSettings {
  subagentModel?: string;
  maxConcurrency?: number;
}

/**
 * GUI configuration: modify a setting on a run of the same script.
 *
 * It is `port.amend`'s **second caller**, and shares `AmendWorkflow`'s tool structure: the same three-part structure
 * (`resolveAmendSubagentModelChoice` / `resolveAmendMaxConcurrency`, not copied), the same compilation, the same
 * background tracker (synthesized). The only difference from AmendWorkflow is: no model turn, no opening the confirmation window (the user's click in the modal
 * on "apply" is the consent, and the script is also the one they already approved), the practice of reusing the front drive (`inheritArgs`), and with a line
 * controlOnly "set the wheels" puts this into the session.
 *
 * Order is fixed: up to `port.amend`, every earlier failure has zero side effects — the previous run keeps running, no new lines, no news.
 */
export async function amendWorkflowRunSettings(
  this: AgentRuntimeInternal,
  input: AmendWorkflowRunSettingsInput,
): Promise<AmendWorkflowRunSettingsResult> {
  const traceContext = input.traceContext ?? this.rootTraceContext;
  const port = this.dynamicWorkflowRunPort;
  if (port === undefined || typeof port.amend !== "function") {
    // Capability is registered only on the port's amend and getScript; if it is still missing, that is a wiring failure, not user input.
    return { ok: false, reason: "start_failed", message: "dynamic workflow amend unavailable" };
  }

  // (1) This run must exist and belong to the current session — a command sent to a session can only modify that session's own run.
  const snapshot = await port.getTask(input.runId);
  if (snapshot === undefined || snapshot.parentSessionId !== this.sessionId) {
    return { ok: false, reason: "not_found" };
  }
  // (2) Every ask of a completed run is replayed from the cache, so new settings take effect nowhere; a replaced run lives on in its successor.
  if (snapshot.runStatus === "completed" || snapshot.supersededBy !== undefined) {
    return { ok: false, reason: "not_configurable" };
  }
  // (3) The script used (read the same way as the predecessor's script).
  const script =
    typeof port.getScript === "function" ? await port.getScript(input.runId) : undefined;
  if (script === undefined || script.length === 0) {
    return { ok: false, reason: "script_missing" };
  }

  // (4)(5) The two settings are tri-state and share the same code path as the tool.
  const current = runSettingsOfSnapshot(snapshot);
  const model = resolveAmendSubagentModelChoice(
    input.subagentModel,
    current.subagentModel,
    this.modelCatalogPort,
  );
  if (!model.ok) {
    // When the directory is absent, the wording sent to the model is "omit subagent_model", while the GUI gets only the reason code; when a directory is present
    // The diagnostic detail (candidate names, etc.) is useful to humans too, so it goes into the message.
    return {
      ok: false,
      reason: "model_unavailable",
      ...(this.modelCatalogPort === undefined ? {} : { message: model.message }),
    };
  }
  const ceiling = port.concurrencyCeiling?.();
  const bound = resolveAmendMaxConcurrency(input.maxConcurrency, current.maxConcurrency, ceiling);
  // The ceiling is "not its own" — a quick snapshot only takes it when it is below the ceiling maxConcurrency; both sides read it the same way
  // "The comparison was unchanged (the outer layer pushed the stepper to the top as null too; this is the caller count)."
  const nextBound =
    bound.max_concurrency === undefined || bound.max_concurrency === ceiling
      ? undefined
      : bound.max_concurrency;
  const next: RunSettings = {
    ...(model.canonical === undefined ? {} : { subagentModel: model.canonical }),
    ...(nextBound === undefined ? {} : { maxConcurrency: nextBound }),
  };
  // (6) Nothing changed and it is a new run: restarting would stop the in-flight run, and there is no reason to pay that price for zero change.
  const modelChanged = next.subagentModel !== current.subagentModel;
  const boundChanged = next.maxConcurrency !== current.maxConcurrency;
  if (!modelChanged && !boundChanged) return { ok: false, reason: "unchanged" };

  // (7) The remaining scripts may come from an earlier facade; if it was not written here, the old run does not move.
  const analysis = analyzeScript(script);
  if (!analysis.ok || analysis.diagnostics.length > 0) {
    return {
      ok: false,
      reason: "compile_failed",
      message: boundedCompileDiagnostics(
        `The stored script of run ${input.runId} has errors:`,
        analysis.diagnostics,
      ),
    };
  }

  // — so far there are zero side effects. —

  // New run the script file, the same rules as the tool when using the script,
  // If the predecessor script file matches byte-for-byte, retain its path;
      // otherwise create a new draft file so amendments do not require copying full scripts.
  const graph = boundGraphOfAnalysis(analysis);
  const keptFile = await resolveKeptScriptFile({
    cwd: this.workingDirectory,
    scriptPath: snapshot.scriptPath,
    script,
  });
  const scriptPath =
    keptFile?.path ??
    (
      await writeWorkflowDraft({
        cwd: this.workingDirectory,
        name: resolveWorkflowDraftName(snapshot.name, graph),
        source: script,
      })
    )?.path;

  // (8) and modified.`settings-` The prefix makes the log and the card separate it with the model tool calling (`tool_*`), Starting the center (`launch-`).
  const toolCallId = `settings-${randomUUID()}`;
  const phaseNames = createWorkflowPhaseNames(graph);
  const phaseAlongside = phaseNames === undefined ? undefined : createWorkflowPhaseAlongside(graph);
  const subagentModel = parseWorkflowSubagentModel(next.subagentModel);
  let amended: Awaited<ReturnType<NonNullable<typeof port.amend>>>;
  try {
    amended = await port.amend({
      scriptText: script,
      cwd: this.workingDirectory,
      predecessorRunId: input.runId,
      parentSessionId: this.sessionId,
      toolCallId,
      ...(phaseNames === undefined ? {} : { phaseNames }),
      ...(phaseAlongside === undefined ? {} : { phaseAlongside }),
      ...(next.maxConcurrency === undefined ? {} : { maxConcurrency: next.maxConcurrency }),
      ...(subagentModel === undefined ? {} : { subagentModel }),
      ...(scriptPath === undefined ? {} : { scriptPath }),
      // Running is the front drive of its script, it read exactly the real signs when the front drive starts.
      inheritArgs: true,
      // The new run's actors take the origin of this command (row #3453).
      turnOrigin: input.turnOrigin ?? "human-interactive",
      trace: traceContext,
    });
  } catch (error) {
    return {
      ok: false,
      reason: "start_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  if (!amended.ok) {
    return {
      ok: false,
      reason: amended.reason === "run_not_found" ? "not_found" : "missing_boundaries",
    };
  }

  // Only the name run Unknown: Unknown run No name, card, sideboard and notifying any unnamed run The rules are replaced with the bottom word.
  // It was underground here `run <id>`, Set the wheel card with the side board title is made a set of run id,
  // And this false name will continue along the repair chain.
  const trimmedName = snapshot.name?.trim();
  const name = trimmedName === undefined || trimmedName.length === 0 ? undefined : trimmedName;
  const amend: WorkflowSettingsAmendMeta = {
    predecessorRunId: input.runId,
    ...(modelChanged ? { subagentModel: fromTo(current.subagentModel, next.subagentModel) } : {}),
    ...(boundChanged
      ? { maxConcurrency: fromTo(current.maxConcurrency, next.maxConcurrency) }
      : {}),
    ...(ceiling === undefined ? {} : { ceiling }),
  };

  // (9)(10) After failure only logs not roll back: new run It’s already flying, it can stop on the side board; withdrawing it instead of making orphans.
  try {
    // Background tracking: synthesizing one AmendWorkflow The description goes executor The same registration ( registry, The final waiter,
    // The announcement of payment).`input.name` Notify the topic, the tool name to the division "workflow".
    const toolCall: ExecutableToolCall = {
      id: toolCallId,
      name: AMEND_WORKFLOW_TOOL_NAME,
      input: { run_id: input.runId, ...(name === undefined ? {} : { name }) },
    };
    await this.executor.trackExternalBackgroundTask(
      toolCall,
      { backgroundTaskId: amended.runId, status: "backgrounded" },
      traceContext,
      undefined,
    );
    enqueueSettingsTurn.call(this, {
      text: buildSettingsMessageText({
        ...(name === undefined ? {} : { name }),
        previous: input.runId,
        runId: amended.runId,
        superseded: amended.supersededRunId !== undefined,
        amend,
      }),
      meta: boundWorkflowLaunchMeta({
        runId: amended.runId,
        toolCallId,
        ...(name === undefined ? {} : { name }),
        ...(() => {
          const display = displayOfAnalysis(analysis);
          return display?.kind === "create_workflow" ? { display } : {};
        })(),
        amend,
      }),
      // The session must be in storage by now run), Title seeds are not used; give a fair value.
      titleInput: name ?? input.runId,
      traceContext,
    });
  } catch (error) {
    this.logger?.error(
      "Workflow settings amended but post-amend bookkeeping failed",
      error instanceof Error ? error : new Error(String(error)),
      {
        ...traceContextToLogContext(traceContext),
        event: "dynamic_workflow.settings.post_amend_failed",
        module: "core.runtime",
        runId: amended.runId,
        toolCallId,
      },
    );
  }

  return {
    ok: true,
    runId: amended.runId,
    toolCallId,
    ...(amended.supersededRunId === undefined ? {} : { supersededRunId: amended.supersededRunId }),
  };
}

/**
 * The set-up wheel does not fall directly in the command processing: the main agent may be in a wheel, user Not to enter the message. roll in the runtime line, free time
 * Run immediately, busy time and so on the current round end; with notification with priority, therefore, before the new run Any notification.
 */
function enqueueSettingsTurn(
  this: AgentRuntimeInternal,
  turn: {
    text: string;
    meta: ReturnType<typeof boundWorkflowLaunchMeta>;
    titleInput: string;
    traceContext: TraceContext;
  },
): void {
  this.enqueueRuntimeCommand({
    branchGeneration: this.branchGeneration,
    createdAt: new Date(),
    id: createRuntimeCommandId(),
    inputId: uuidv7(),
    mode: "control-only-turn",
    priority: "next",
    text: turn.text,
    titleInput: turn.titleInput,
    traceContext: turn.traceContext,
    workflowLaunch: turn.meta,
  });
}

function fromTo<T>(from: T | undefined, to: T | undefined): { from?: T; to?: T } {
  return { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) };
}

/**
 * Set the wheel model face (English, not local) — it enters provider transcript). Changes in setting; two `null`
 * The last word is to prevent the model from moving again run: It’s already running, progressing to notify back.
 */
function buildSettingsMessageText(input: {
  name?: string;
  previous: string;
  runId: string;
  superseded: boolean;
  amend: WorkflowSettingsAmendMeta;
}): string {
  const changes: string[] = [];
  const model = input.amend.subagentModel;
  if (model !== undefined) {
    changes.push(
      model.to === undefined
        ? "its subagents are back on the session model"
        : `its subagents now run on ${model.to}`,
    );
  }
  const bound = input.amend.maxConcurrency;
  if (bound !== undefined) {
    changes.push(
      bound.to === undefined
        ? "the limit on subagents at once is removed"
        : `at most ${bound.to} of them run at once`,
    );
  }
  const relation = input.superseded ? "supersedes" : "takes over from";
  return [
    `Changed the settings of workflow run ${input.previous}${input.name === undefined ? "" : ` ("${input.name}")`} from the GUI: ${changes.join("; ")}.`,
    `The same script continues as run ${input.runId}, which ${relation} run ${input.previous} and imports everything run ${input.previous} finished as cache.`,
    "Progress and results arrive as background notifications; do not amend, resume or restart it.",
  ].join(" ");
}

/**
 * The two settings on the quick picture. both are “No absence”: no designated model = Session model, not below the ceiling = Without its own world,
 * Therefore, the absence is supposed, and {@link RunSettings} The same reading.
 */
function runSettingsOfSnapshot(snapshot: DynamicWorkflowRunSnapshot): RunSettings {
  return {
    ...(snapshot.subagentModel === undefined ? {} : { subagentModel: snapshot.subagentModel }),
    ...(snapshot.maxConcurrency === undefined ? {} : { maxConcurrency: snapshot.maxConcurrency }),
  };
}
