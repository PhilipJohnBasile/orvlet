/**
 * Workflow Tool Results display, fifth in the series (GetWorkflowRun / ListWorkflowRuns /
 * EvalWorkflowSnippet / ListSavedWorkflows / ListModels) plus the ResumeWorkflowRun recovery card.
 *
 * It is an independent document, not a plugin result-display.ts (already 500 lines): these structural functions share the same
 * backbone: "safeParse output schema → display length independence → truncate on overflow", and the
 * createCreateWorkflowDisplay family is a component of its own.
 */

import {
  CREATE_WORKFLOW_DISPLAY_MAX_DIAGNOSTICS,
  CREATE_WORKFLOW_DISPLAY_MAX_MESSAGE_CHARS,
  EVAL_WORKFLOW_SNIPPET_TOOL_NAME,
  EvalWorkflowSnippetOutputSchema,
  GET_WORKFLOW_RUN_TOOL_NAME,
  GetWorkflowRunOutputSchema,
  LIST_MODELS_TOOL_NAME,
  ListModelsOutputSchema,
  LIST_SAVED_WORKFLOWS_TOOL_NAME,
  ListSavedWorkflowsOutputSchema,
  LIST_WORKFLOW_RUNS_TOOL_NAME,
  ListWorkflowRunsOutputSchema,
  RESUME_WORKFLOW_RUN_TOOL_NAME,
  ResumeWorkflowRunOutputSchema,
  WORKFLOW_OBSERVATION_DISPLAY_MAX_ACTORS,
  WORKFLOW_OBSERVATION_DISPLAY_MAX_LOG_CHARS,
  WORKFLOW_OBSERVATION_DISPLAY_MAX_LOG_ENTRIES,
  WORKFLOW_OBSERVATION_DISPLAY_MAX_META_CHARS,
  WORKFLOW_OBSERVATION_DISPLAY_MAX_MODELS,
  WORKFLOW_OBSERVATION_DISPLAY_MAX_PHASES,
  WORKFLOW_OBSERVATION_DISPLAY_MAX_RESULT_CHARS,
  WORKFLOW_OBSERVATION_DISPLAY_MAX_SUBAGENTS,
  type GetWorkflowRunOutput,
  type GetWorkflowRunToolResultDisplayPayload,
  type ToolResultDisplayPayload,
} from "@orvlet/contracts";

import { boundDisplayText } from "./display-text.js";

export function createWorkflowObservationDisplay(
  toolName: string,
  output: unknown,
): ToolResultDisplayPayload | undefined {
  return (
    createGetWorkflowRunDisplay(toolName, output) ??
    createListWorkflowRunsDisplay(toolName, output) ??
    createEvalWorkflowSnippetDisplay(toolName, output) ??
    createSavedWorkflowListDisplay(toolName, output) ??
    createListModelsDisplay(toolName, output) ??
    createResumeWorkflowRunDisplay(toolName, output)
  );
}

function createGetWorkflowRunDisplay(
  toolName: string,
  output: unknown,
): ToolResultDisplayPayload | undefined {
  if (toolName !== GET_WORKFLOW_RUN_TOOL_NAME) return undefined;
  const parsed = GetWorkflowRunOutputSchema.safeParse(output);
  if (!parsed.success) return undefined;

  const data = parsed.data;
  let truncated = false;

  const actors = data.actors.slice(0, WORKFLOW_OBSERVATION_DISPLAY_MAX_ACTORS);
  if (actors.length < data.actors.length) truncated = true;

  // Pitfall: the logTail value is "the latest advances" and is unbounded.
  const droppedLogEntries = Math.max(0, data.logTail.length - WORKFLOW_OBSERVATION_DISPLAY_MAX_LOG_ENTRIES);
  const logTail = data.logTail
    .slice(-WORKFLOW_OBSERVATION_DISPLAY_MAX_LOG_ENTRIES)
    .map((entry) => {
      const bounded = boundDisplayText(entry.message, WORKFLOW_OBSERVATION_DISPLAY_MAX_LOG_CHARS);
      if (bounded.truncated) truncated = true;
      // `at` is the original carrier (with time zone, never absent): the log age and the model page on the card `<log_tail>` share the same footing.
      return {
        sequence: entry.sequence,
        message: bounded.value,
        ...(entry.at === undefined ? {} : { at: entry.at }),
      };
    });
  if (droppedLogEntries > 0) truncated = true;

  let result: string | undefined;
  if (data.result !== undefined) {
    const bounded = boundDisplayText(data.result, WORKFLOW_OBSERVATION_DISPLAY_MAX_RESULT_CHARS);
    if (bounded.truncated) truncated = true;
    result = bounded.value;
  }

  // Errors on the card contain only code / message.
  // On the output side, `providerStop` is the diagnostic detail of the model channel; it remains only in the tool text and output, for use when rendering.
  // The mirror schema in packages/shared strictly validates each one; a single key in display causes the whole row to be rejected—
  // It once surfaced here as data.error, pinning a desktop session to fault.subscription.recoveryFailed at the top;
  // If display falls into tool part metadata, a write error is repeated on every cold start.
  const error =
    data.error === undefined ? undefined : { code: data.error.code, message: data.error.message };

  // Scope boundaries: the scope and the list of flows each have their own fields on the card page (display vs. result budget),
  // It was given the same truncation marker—the cards should show only the lines actually rendered.
  // These fields are optional in the schema (so that old persisted loads can still be parsed), but on the structural side
  // **Fill every time**: optionality is the door left open for reading old data, not a gap left for new calls.
  const phases = data.phases?.slice(0, WORKFLOW_OBSERVATION_DISPLAY_MAX_PHASES);
  if (phases !== undefined && phases.length < data.phases!.length) truncated = true;
  const subagents = data.subagents.slice(0, WORKFLOW_OBSERVATION_DISPLAY_MAX_SUBAGENTS);
  if (subagents.length < data.subagents.length || data.subagentsTruncated === true) truncated = true;

  return {
    kind: "get_workflow_run",
    runId: data.runId,
    label: data.label,
    status: data.status,
    ...(data.stopReason === undefined ? {} : { stopReason: data.stopReason }),
    ...(data.possiblyInterrupted === true ? { possiblyInterrupted: true } : {}),
    summary: data.summary,
    generatedAt: data.generatedAt,
    usage: data.usage,
    ...(phases === undefined || phases.length === 0 ? {} : { phases }),
    subagents: subagents.map(toDisplaySubagent),
    health: data.health,
    actors,
    logTail,
    ...(result !== undefined ? { result } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

/**
 * The tool-based embedded agent → the card is parallel. `currentAsk` is the latter half of this line
 * The free text for the waiting reason does not appear on the card (the card only requires "waiting slot" / "In the way" and how long to wait); the rest of the field
 * **absence is absence** — `0 tool calls` and "I don't know" are two different things.
 */
function toDisplaySubagent(
  subagent: GetWorkflowRunOutput["subagents"][number],
): NonNullable<GetWorkflowRunToolResultDisplayPayload["subagents"]>[number] {
  const ask = subagent.currentAsk;
  return {
    siteId: subagent.siteId,
    ordinal: subagent.ordinal,
    ...(subagent.name === undefined ? {} : { name: subagent.name }),
    state: subagent.state,
    ...(subagent.phaseName === undefined ? {} : { phaseName: subagent.phaseName }),
    ...(ask?.instructionsHead === undefined ? {} : { instructionsHead: ask.instructionsHead }),
    ...(ask?.startedAt === undefined ? {} : { startedAt: ask.startedAt }),
    ...(ask?.turn === undefined ? {} : { turn: ask.turn }),
    ...(ask?.toolCalls === undefined ? {} : { toolCalls: ask.toolCalls }),
    ...(ask?.lastTool === undefined ? {} : { lastTool: ask.lastTool }),
    ...(subagent.wait === undefined
      ? {}
      : {
          waitCause: subagent.wait.cause,
          ...(subagent.wait.retryAfterMs === undefined
            ? {}
            : { retryAfterMs: subagent.wait.retryAfterMs }),
          ...(subagent.wait.since === undefined ? {} : { waitSince: subagent.wait.since }),
        }),
    ...(subagent.parkedOn === undefined ? {} : { parkedOn: subagent.parkedOn }),
    stepsSettled: subagent.stepsSettled,
    stepsFailed: subagent.stepsFailed,
    tokens: subagent.tokens,
    ...(subagent.lastProgressAt === undefined ? {} : { lastProgressAt: subagent.lastProgressAt }),
  };
}

function createListWorkflowRunsDisplay(
  toolName: string,
  output: unknown,
): ToolResultDisplayPayload | undefined {
  if (toolName !== LIST_WORKFLOW_RUNS_TOOL_NAME) return undefined;
  const parsed = ListWorkflowRunsOutputSchema.safeParse(output);
  if (!parsed.success) return undefined;

  // For a run, all fields are small numbers / short text (label ≤ 80, name ≤ 64); the limit is capped at 50,
  // can be directed — the expression is derived from the output itself truncated to express.
  return {
    kind: "list_workflow_runs",
    runs: parsed.data.runs,
    ...(parsed.data.truncated === true ? { truncated: true } : {}),
  };
}

function createEvalWorkflowSnippetDisplay(
  toolName: string,
  output: unknown,
): ToolResultDisplayPayload | undefined {
  if (toolName !== EVAL_WORKFLOW_SNIPPET_TOOL_NAME) return undefined;
  const parsed = EvalWorkflowSnippetOutputSchema.safeParse(output);
  if (!parsed.success) return undefined;

  const data = parsed.data;
  let truncated = false;

  // createCreateWorkflowDisplay diagnostics use the same length budget: number slice plus single message characters.
  const diagnostics = data.diagnostics
    .slice(0, CREATE_WORKFLOW_DISPLAY_MAX_DIAGNOSTICS)
    .map((diagnostic) => ({
      line: diagnostic.line,
      column: diagnostic.column,
      code: diagnostic.code,
      message: diagnostic.message.slice(0, CREATE_WORKFLOW_DISPLAY_MAX_MESSAGE_CHARS),
    }));
  if (diagnostics.length < data.diagnostics.length) truncated = true;

  // Log pitfall: the snippet log is in arrival order, with the latest action at the end.
  const droppedLogs = Math.max(0, data.logs.length - WORKFLOW_OBSERVATION_DISPLAY_MAX_LOG_ENTRIES);
  const logs = data.logs.slice(-WORKFLOW_OBSERVATION_DISPLAY_MAX_LOG_ENTRIES).map((entry) => {
    const bounded = boundDisplayText(entry, WORKFLOW_OBSERVATION_DISPLAY_MAX_LOG_CHARS);
    if (bounded.truncated) truncated = true;
    return bounded.value;
  });
  if (droppedLogs > 0) truncated = true;

  const boundedResponse = boundDisplayText(data.response, WORKFLOW_OBSERVATION_DISPLAY_MAX_RESULT_CHARS);
  if (boundedResponse.truncated) truncated = true;

  return {
    kind: "eval_workflow_snippet",
    ok: data.ok,
    diagnostics,
    logs,
    response: boundedResponse.value,
    durationMs: data.durationMs,
    ...(truncated ? { truncated: true } : {}),
  };
}

function createSavedWorkflowListDisplay(
  toolName: string,
  output: unknown,
): ToolResultDisplayPayload | undefined {
  if (toolName !== LIST_SAVED_WORKFLOWS_TOOL_NAME) return undefined;
  const parsed = ListSavedWorkflowsOutputSchema.safeParse(output);
  if (!parsed.success) return undefined;

  const data = parsed.data;
  let truncated = false;

  const boundMeta = (value: string | undefined): string | undefined => {
    if (value === undefined) return undefined;
    const bounded = boundDisplayText(value, WORKFLOW_OBSERVATION_DISPLAY_MAX_META_CHARS);
    if (bounded.truncated) truncated = true;
    return bounded.value;
  };

  const workflows = data.workflows.map((entry) => ({
    name: entry.name,
    description: boundMeta(entry.description),
    whenToUse: boundMeta(entry.whenToUse),
    scope: entry.scope,
    path: entry.path,
    // args Only the name is retained: Declaration details (type)/described/The default value) refers to the Save Confirmation window, the list card does not repeat.
    argNames: entry.args === undefined ? [] : Object.keys(entry.args),
  }));

  const invalid = data.invalid?.map((entry) => ({
    path: entry.path,
    reason: boundMeta(entry.reason),
  }));

  return {
    kind: "saved_workflow_list",
    workflows,
    ...(invalid !== undefined && invalid.length > 0 ? { invalid } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

/**
 * The ListModels result card.
 *
 * The catalogue itself is a short id with a small number of values, so it can be transmitted; providerLabel / disabledReason are registered
 * free text and go to boundDisplayText. The number is capped at 100 — the tool's model channels are 24k and the budget covers them; display
 * no trails; one is gathering provider and the machine can list thousands of lines. Truncating says "not showing all", never reporting the numbers:
 * The numbers on the directory card should only be those it really painted.
 */
function createListModelsDisplay(
  toolName: string,
  output: unknown,
): ToolResultDisplayPayload | undefined {
  if (toolName !== LIST_MODELS_TOOL_NAME) return undefined;
  const parsed = ListModelsOutputSchema.safeParse(output);
  if (!parsed.success) return undefined;

  const data = parsed.data;
  let truncated = false;

  const boundMeta = (value: string | undefined): string | undefined => {
    if (value === undefined) return undefined;
    const bounded = boundDisplayText(value, WORKFLOW_OBSERVATION_DISPLAY_MAX_META_CHARS);
    if (bounded.truncated) truncated = true;
    return bounded.value;
  };

  const models = data.models.slice(0, WORKFLOW_OBSERVATION_DISPLAY_MAX_MODELS).map((model) => {
    const providerLabel = boundMeta(model.providerLabel);
    const disabledReason = boundMeta(model.disabledReason);
    return {
      id: model.id,
      providerId: model.providerId,
      modelId: model.modelId,
      ...(providerLabel === undefined ? {} : { providerLabel }),
      reasoningLevels: [...model.reasoningLevels],
      ...(model.defaultReasoningLevel === undefined
        ? {}
        : { defaultReasoningLevel: model.defaultReasoningLevel }),
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
      ...(disabledReason === undefined ? {} : { disabledReason }),
    };
  });
  if (models.length < data.models.length) truncated = true;

  return {
    kind: "list_models",
    // No one in the catalogue current Time absence (with tool output: the session option may indicate a deleted provider).
    ...(data.current === undefined ? {} : { current: data.current }),
    models,
    ...(truncated ? { truncated: true } : {}),
  };
}

/**
 * ResumeWorkflowRun the result card. load intentionally the smallest {runId} — the recovery card is to be communicated
 * "which one run Continue on the back.” response The guide is a model channel, UI have their own localized vocabulary;
 * There is no infinite length truncated the word.
 */
function createResumeWorkflowRunDisplay(
  toolName: string,
  output: unknown,
): ToolResultDisplayPayload | undefined {
  if (toolName !== RESUME_WORKFLOW_RUN_TOOL_NAME) return undefined;
  const parsed = ResumeWorkflowRunOutputSchema.safeParse(output);
  if (!parsed.success) return undefined;
  return { kind: "resume_workflow_run", runId: parsed.data.runId };
}
