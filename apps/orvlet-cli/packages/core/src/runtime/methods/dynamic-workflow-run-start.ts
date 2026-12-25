import { randomUUID } from "node:crypto";
import {
  CREATE_WORKFLOW_TOOL_NAME,
  boundWorkflowLaunchMeta,
  createWorkflowPhaseAlongside,
  createWorkflowPhaseNames,
  type SavedWorkflowScope,
  type TraceContext,
} from "@orvlet/contracts";
import type { CompileDiagnostic } from "@orvlet/dynamic-workflow";
import {
  resolveSavedWorkflow,
  validateWorkflowArgs,
} from "../../tool/handlers/saved-workflows/index.js";
import {
  boundGraphOfAnalysis,
  displayOfAnalysis,
} from "../../tool/handlers/workflow-analysis-display.js";
import { writeWorkflowDraft } from "../../tool/handlers/workflow-drafts.js";
import { analyzeScript } from "../../tool/handlers/workflow-script-analysis.js";
import type { ExecutableToolCall } from "../../tool/types.js";
import { uuidv7 } from "@orvlet/shared";
import type { TurnOrigin } from "@orvlet/shared/dec2026-audit-hardening";
import { createMessageId, traceContextToLogContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { emitControlOnlyUserTurn, persistWorkflowLaunchUserMessage } from "./control-only-turn.js";

/**
 * `startSavedWorkflowRun` structured result: on success, the two key links (`runId` ≡ backgroundTaskId ≡
 * the workId for cancelBackgroundWork; `toolCallId` → the tool card → the details page); on failure, `reason` is the key
 * (house rule: use error codes, not text, for control flow), while `message` is the human-readable reason shown in the GUI.
 */
export type StartSavedWorkflowRunResult =
  | { ok: true; runId: string; toolCallId: string }
  | {
      ok: false;
      reason:
        | "invalid_name"
        | "not_found"
        | "invalid_args"
        | "compile_failed"
        | "session_busy"
        | "start_failed";
      message?: string;
    };

/** Diagnostic snippet after combination (≈2KB): the diagnostic is the ACK of the `message` sent over the protocol; overly long output has no reading value. */
const COMPILE_DIAGNOSTICS_MAX_CHARS = 2_000;

/**
 * The center directly starts a saved workflow.
 *
 * It is the **second caller** of `port.submit`, alongside the `CreateWorkflow` tool route: the same saved-workflow normalization
 * (`resolveSavedWorkflow` + `validateWorkflowArgs`, not copied), the same background tracker
 * (`trackExternalBackgroundTask` plus a synthesized `CreateWorkflow` description), so the notification / cancel /
 * recovery / side-panel details produced by the run cannot be told apart.
 * The only differences are: no `ToolExecutor.execute` (permissions off +
 * `alwaysAsk` —
 * which is exactly the point of this feature: the user's click in the center is the consent), and a single controlOnly "start the wheel"; the user's
 * real action lands in the session (the model runs until completion) / (this is the first time this was heard to run).
 *
 * The order is fixed, and failures in ①② occur **before any persistence** (no run, no message, no event, no task); ④'s failure is remembered
 * rather than rolled back (the run is already in flight and can be canceled from the side panel), and still returns ok.
 */
export async function startSavedWorkflowRun(
  this: AgentRuntimeInternal,
  input: {
    name: string;
    scope?: SavedWorkflowScope;
    args?: Record<string, unknown>;
    /** The origin of the command (row #3453); absent: the person's own click in this window. */
    turnOrigin?: TurnOrigin;
    traceContext?: TraceContext;
  },
): Promise<StartSavedWorkflowRunResult> {
  const traceContext = input.traceContext ?? this.rootTraceContext;

  // (0) This method is only meaningful for a freshly created empty session; starting the activity in the same turn needs controlOnly
  // The round and provider grammar coordination (for the future "join the current session") is only sent to an empty meeting by the GUI, so it is not normally triggered.
  if (this.hasActiveOrQueuedTurnWork()) {
    return { ok: false, reason: "session_busy" };
  }

  const cwd = this.workingDirectory;

  // (1) Parse + validate: reuses the same section as create-workflow-source (second caller, not copied).
  const found = resolveSavedWorkflow({ cwd, name: input.name, scope: input.scope });
  if (!found.ok) {
    if (found.reason === "invalid_name") {
      return {
        ok: false,
        reason: "invalid_name",
        message: `'${input.name}' is not a usable workflow name: ${found.detail}`,
      };
    }
    if (found.reason === "not_found") {
      return {
        ok: false,
        reason: "not_found",
        message:
          input.scope === undefined
            ? `No saved workflow named '${input.name}' in this project or globally.`
            : `No ${input.scope} workflow named '${input.name}'.`,
      };
    }
    // parse_error / read_error: The document is broken GUI The next step with “no” is the same (this name does not run)
    // Rise up and return not_found; but message It was a question of documents, not names, so that users could fix documents rather than change names.
    return {
      ok: false,
      reason: "not_found",
      message: `The saved workflow '${input.name}' at ${found.path} could not be read: ${found.detail}`,
    };
  }

  const validated = validateWorkflowArgs(found.meta.args, input.args);
  if (!validated.ok) {
    return {
      ok: false,
      reason: "invalid_args",
      message: [
        `The arguments for saved workflow '${found.name}' are not valid:`,
        ...validated.errors.map((error) => `- ${error}`),
      ].join("\n"),
    };
  }

  // (2) No diagnosis is rejected — and CreateWorkflow the same principle
  // of processing the script unable to compile (playing a deceived failure)
  // run Just delay the same error message, There are boundaries.
  const analysis = analyzeScript(found.script);
  if (!analysis.ok || analysis.diagnostics.length > 0) {
    return {
      ok: false,
      reason: "compile_failed",
      message: boundedCompileDiagnostics(
        `The saved workflow '${found.name}' has errors:`,
        analysis.diagnostics,
      ),
    };
  }

  // — no side effects: no run, no news, no events, no tasks. —

  const port = this.dynamicWorkflowRunPort;
  if (port === undefined) {
    // The port is absent ( stub / The single host: GUI Get the ability not to support the face. deliberately not lower to “hyse started”.
    return { ok: false, reason: "start_failed", message: "dynamic workflow port unavailable" };
  }

  // Initialize context and persistence parent session before submission. actor of session_task_link through
  // parent_session_id Quote parent session; first when the parent does not exist actor Creation will fail due to external key boundaries.
  // Father session is the first entry title with the workflow name, followed by the start of the round session and reuse GUI in receiving
  // rejected ACK After passing deleteSession Recycling session.
  await this.ensureContextInitialized(traceContext);
  await this.ensureSessionPersisted(found.name, traceContext);

  // (3) toolCallId: `launch-` Frontline, logs and tool cards can be identified in the model tool call id (`tool_*`)and resume The heavy arm.
  const toolCallId = `launch-${randomUUID()}`;
  const hasArgs = Object.keys(validated.args).length > 0;
  // Start point: Direct start without user wheel, rolling one UUID v7 At the same time serving
  // run of `run-launched.inputId` and below controlOnly start the wheel
  // inputId — start the wheel run card and subsidiary
  // agent_step So hanging on the same message and down.
  const launchInputId = uuidv7();
  // Submitted declaration stage reading and starting wheels display The same analysis results → The graph of display (phase from the control flow layer,
  // There is no step in the course, and the same step
  // createWorkflowPhaseNames — the two roads paint the same script on the
  // same side bar orbit.
  const launchGraph = boundGraphOfAnalysis(analysis);
  const phaseNames = createWorkflowPhaseNames(launchGraph);
  // "At the same time running the tables below indicate `phaseNames`, So it must come from the same picture, the same projection.
  const phaseAlongside =
    phaseNames === undefined ? undefined : createWorkflowPhaseAlongside(launchGraph);

  // (3b) The work copy. the center directly starts with `CreateWorkflow` of saved The source is the same thing, so the copy is the same
  // Rule of writing: by byte (metadata blocks together), the definition of
  // saved itself is one word not moving `scriptPath` — run as usual,
  // Only any file that can be edited in the final notification can be indicated.
  const draft = await writeWorkflowDraft({ cwd, name: found.name, source: found.source });

  // (4) Submitted to start. Submitted to failure (rejected / remove before
  // the wheel starts — never put on the belt runId of success.
  let runId: string;
  try {
    const submitted = await port.submit({
      scriptText: found.script,
      cwd,
      name: found.name,
      ...(hasArgs ? { args: validated.args } : {}),
      parentSessionId: this.sessionId,
      toolCallId,
      launchInputId,
      ...(phaseNames === undefined ? {} : { phaseNames }),
      ...(phaseAlongside === undefined ? {} : { phaseAlongside }),
      ...(draft === undefined ? {} : { scriptPath: draft.path }),
      // The run's actors take the origin of this command (row #3453).
      turnOrigin: input.turnOrigin ?? "human-interactive",
      trace: traceContext,
    });
    runId = submitted.runId;
  } catch (error) {
    return { ok: false, reason: "start_failed", message: describeError(error) };
  }

  const launchText = buildLaunchMessageText(found.name, found.scope, runId, validated.args);
  // Picture and script with the start of the round: run Detailed sideboard and round run Card to toolCallId Search for “start” display.causalityGraph
  // and input.script, Starting directly without any tool line, put the same part display With the script hanging on the start metadata
  // (Otherwise it starts directly run No scripts and no scripts). display Go with CreateWorkflow The same analysis results → Showing the picture.”
  // 3 layers, 3 layers (site) / the stage / the subsidiary card is present
  // — there is only a handful and a handful, and only a picture
  // The picture has a site but has no stage with the sub-agent card, so the side board has only one empty spinal line left.
  const display = displayOfAnalysis(analysis);
  const meta = boundWorkflowLaunchMeta({
    runId,
    toolCallId,
    name: found.name,
    scope: found.scope,
    path: found.path,
    ...(hasArgs ? { args: validated.args } : {}),
    description: found.meta.description,
    ...(display?.kind === "create_workflow" ? { display } : {}),
    script: found.script,
  });

  // ④ After failure, the logs are not rolling back: run It is already flying, can be canceled on the side board; withdraw it back and make a unreliable orphan run.
  try {
    // (5) Start the wheel: user See the news ( synthetic + workflowLaunch The data)+ history + controlOnly turn
    // boundaries;session title = The name of work ( ensureSessionPersisted The first entry title).
    const messageId = createMessageId();
    await emitControlOnlyUserTurn.call(this, {
      messageId,
      titleInput: found.name,
      historyText: launchText,
      turnInput: launchText,
      traceContext,
      inputId: launchInputId,
      inputSource: "workflow_launch",
      workflowLaunch: meta,
      persistMessage: () =>
        persistWorkflowLaunchUserMessage.call(this, {
          messageID: messageId,
          text: launchText,
          meta,
          traceContext,
        }),
    });

    // (6) Background tracking: synthesizing one CreateWorkflow The description goes executor The same one trackBackgroundTask
    // (runtime-task registry Registration = session recovery bar, BackgroundTaskStarted, The final waiter, The announcement of payment).
    // `input.name` Notification of the subject ( workflowTaskSubject), `name: CreateWorkflow` let per-tool The life cycle
    // Division to "workflow" — complete the notification / cancel / recovery
    // / the details of the side panel 0 changes.
    const toolCall: ExecutableToolCall = {
      id: toolCallId,
      name: CREATE_WORKFLOW_TOOL_NAME,
      input: {
        name: found.name,
        saved: {
          name: found.name,
          scope: found.scope,
          ...(hasArgs ? { args: validated.args } : {}),
        },
      },
    };
    await this.executor.trackExternalBackgroundTask(
      toolCall,
      { backgroundTaskId: runId, status: "backgrounded" },
      traceContext,
      undefined,
    );
  } catch (error) {
    this.logger?.error(
      "Saved workflow launched but post-submit bookkeeping failed",
      error instanceof Error ? error : new Error(String(error)),
      {
        ...traceContextToLogContext(traceContext),
        event: "dynamic_workflow.launch.post_submit_failed",
        module: "core.runtime",
        runId,
        toolCallId,
      },
    );
  }

  return { ok: true, runId, toolCallId };
}

/**
 * Starting the wheel model face (English, not localized) — it enters
 * provider transcript, it’s what the model read next round.)
 * At the time of the truth JSON It is the end of the word, unconditionally, to prevent the re-start ( run It has been flying, and the progress returns in the form of notification).
 */
function buildLaunchMessageText(
  name: string,
  scope: SavedWorkflowScope,
  runId: string,
  args: Record<string, unknown>,
): string {
  const lines = [
    `Started the saved workflow "${name}" (${scope}) from the workflows hub as run ${runId}.`,
  ];
  if (Object.keys(args).length > 0) {
    lines.push("", "Arguments:", "```json", JSON.stringify(args, null, 2), "```");
  }
  lines.push("", "Progress and results arrive as background notifications; do not start it again.");
  return lines.join("\n");
}

/**
 * Compilation of the diagnosis into a limited text (`L{line}:C{column} {message}` The center starts and GUI"The “sharing” is:
 * Both are diagnosed ACK of `message` given to GUI A wide range of limits.
 */
export function boundedCompileDiagnostics(
  heading: string,
  diagnostics: readonly CompileDiagnostic[],
): string {
  const body = [
    heading,
    ...diagnostics.map(
      (diagnostic) => `L${diagnostic.line}:C${diagnostic.column} ${diagnostic.message}`,
    ),
  ].join("\n");
  return body.length > COMPILE_DIAGNOSTICS_MAX_CHARS
    ? `${body.slice(0, COMPILE_DIAGNOSTICS_MAX_CHARS - 1)}…`
    : body;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
