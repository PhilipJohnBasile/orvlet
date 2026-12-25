// ============================================================
// EvalWorkflowSnippet Tool Handler
// ============================================================
// Dynamic Workflow Creation Experimental Channels: Sync Compilation and Running Parts
// scratch-facade snippet, by `DynamicWorkflowSnippetPort` given to bootstrap of execution.
// Full transient: No backstage task, no persistence. Confirmed door only world.run the order snippet on
// (prepareApproval).
//
// Two routes, which are determined by whether the port is injected:
//   1. Port Presence (Production Connection): Compilation + Execution and Return {ok, diagnostics, logs, response}.
//   2. Port absence (non-connected host, single test): honest business
//      failure — never pretend to be executed.

import {
  EVAL_WORKFLOW_SNIPPET_DEFAULT_TIMEOUT_MS,
  EVAL_WORKFLOW_SNIPPET_SOURCE_ERROR,
  EVAL_WORKFLOW_SNIPPET_TOOL_NAME,
  EvalWorkflowSnippetInputJsonSchema,
  EvalWorkflowSnippetInputSchema,
  EvalWorkflowSnippetOutputJsonSchema,
  EvalWorkflowSnippetOutputSchema,
  serializeWorkflowArtifact,
  type EvalWorkflowSnippetInput,
  type EvalWorkflowSnippetOutput,
  type ModelMessageContent,
  type TraceContext,
} from "@orvlet/contracts";
import {
  collectDiagnostics,
  collectSites,
  collectWorldRunCommands,
  createWorkflowProgram,
  SNIPPET_FACADE_DTS,
} from "@orvlet/dynamic-workflow";
import type {
  ToolApprovalGate,
  ToolEntry,
  ToolExecutionContext,
  ToolHandler,
  ToolInputResolutionResult,
  ToolInputValidationResult,
} from "../types.js";
import { EVAL_WORKFLOW_SNIPPET_TOOL_DESCRIPTION } from "./eval-workflow-snippet-description.js";
import { readWorkflowScriptFile } from "./workflow-path-source.js";
import { formatWorkflowDiagnosticLines } from "./workflow-script-notes.js";
import { describeWorkflowScriptPath } from "./workflow-script-path.js";

// The supertime tool is**The outer floor**, not snippet The Wall Clock: Into timeoutMs (≤600s)Driving harness
// to a point kill the subprocess and normal return to failure; here is
// the remainder of compilation and end —
// The normal path is always the inner level first.
const EVAL_WORKFLOW_SNIPPET_TOOL_TIMEOUT_MS = 660_000;
const EVAL_WORKFLOW_SNIPPET_MODEL_BYTES = 24_000;

const NOT_EXECUTED_NOTE = "NOTE: The snippet was NOT executed — fix the errors above and call the tool again.";
const UNAVAILABLE_NOTE =
  "NOTE: The snippet was NOT executed — snippet evaluation is not available in this session.";

const EVAL_WORKFLOW_SNIPPET_FAILURE_CODE = 400;

/**
 * Source 1 and only right**The model issued**Submission: After the reunification `code` and `path` At the same time, it is legal
 * (Reasons and `CreateWorkflow` The same, see create-workflow-source.ts).
 */
function validateEvalWorkflowSnippetInput(input: unknown): ToolInputValidationResult {
  const parsed = EvalWorkflowSnippetInputSchema.safeParse(input);
  if (!parsed.success) return { result: true };
  const hasCode = parsed.data.code !== undefined;
  const hasPath = parsed.data.path !== undefined;
  if (hasCode === hasPath) {
    return {
      result: false,
      errorCode: EVAL_WORKFLOW_SNIPPET_FAILURE_CODE,
      message: EVAL_WORKFLOW_SNIPPET_SOURCE_ERROR,
    };
  }
  return { result: true };
}

/**
 * `path` the source is unified `code`. The entire file is a piece (not
 * analyzed metadata blocks), the path is written in absolute shape —
 * confirm the door
 * (`prepareApproval` read `code` Find out `world.run` The site and handler Everything we see is the same set of bits.
 */
async function resolveEvalWorkflowSnippetInput(
  input: unknown,
  cwd: string,
): Promise<ToolInputResolutionResult> {
  const parsed = EvalWorkflowSnippetInputSchema.safeParse(input);
  if (!parsed.success || parsed.data.path === undefined) return { result: true, input };
  const read = await readWorkflowScriptFile({
    cwd,
    inputPath: parsed.data.path,
    parseFrontmatter: false,
  });
  if (!read.ok) {
    return { result: false, errorCode: EVAL_WORKFLOW_SNIPPET_FAILURE_CODE, message: read.message };
  }
  return {
    result: true,
    input: {
      ...parsed.data,
      code: read.file.source,
      path: read.file.path,
    } satisfies EvalWorkflowSnippetInput,
  };
}

const evalWorkflowSnippetHandler: ToolHandler = async (input, context) => {
  const parsed = EvalWorkflowSnippetInputSchema.parse(input) as EvalWorkflowSnippetInput;
  const code = parsed.code;
  if (code === undefined) {
    // Not to: validateInput Stop “two don’t give” resolveInput sets `path` Read to `code`.
    throw new Error("EvalWorkflowSnippet handler received input without resolved code");
  }
  // The documents are**The document**Report diagnosis (a piece has no metadata blocks, so the transition is permanent) 0).
  const location =
    parsed.path === undefined
      ? undefined
      : {
          kind: "path" as const,
          described: describeWorkflowScriptPath(parsed.path, context.workingDirectory),
          lineOffset: 0,
        };
  const startedAt = Date.now();

  const port = context.dynamicWorkflowSnippetPort;
  if (port === undefined) {
    // Unconnected hosts: Honest downgrade ( CreateWorkflow of EXECUTION_UNAVAILABLE The same word).
    return {
      ok: false,
      diagnostics: [],
      logs: [],
      response: UNAVAILABLE_NOTE,
      durationMs: 0,
    } satisfies EvalWorkflowSnippetOutput;
  }

  const result = await port.evalSnippet(
    {
      code,
      cwd: context.workingDirectory,
      timeoutMs: parsed.timeoutMs ?? EVAL_WORKFLOW_SNIPPET_DEFAULT_TIMEOUT_MS,
      trace: resolveTraceContext(context),
    },
    { signal: context.abortSignal },
  );
  const durationMs = Math.max(0, Date.now() - startedAt);

  if (result.kind === "diagnostics") {
    return {
      ok: false,
      diagnostics: result.diagnostics,
      logs: [],
      response: [
        "The snippet has errors:",
        ...formatWorkflowDiagnosticLines(result.diagnostics, location),
        "",
        NOT_EXECUTED_NOTE,
      ].join("\n"),
      durationMs,
    } satisfies EvalWorkflowSnippetOutput;
  }

  const logsSection = renderLogs(result.logs, result.logsTruncated);

  if (result.kind === "failed") {
    return {
      ok: false,
      diagnostics: [],
      logs: result.logs,
      response: [
        `The snippet failed (${result.error.code}): ${result.error.message}`,
        ...logsSection,
      ].join("\n"),
      durationMs,
    } satisfies EvalWorkflowSnippetOutput;
  }

  // completed. `undefined` the product is “no return value » — in fact,
  // it is not to invent an empty object.
  const serialized = serializeWorkflowArtifact(result.artifact);
  return {
    ok: true,
    diagnostics: [],
    logs: result.logs,
    response: [
      `The snippet completed in ${durationMs}ms.`,
      serialized === undefined ? "It returned no value." : `Return value:\n${serialized}`,
      ...logsSection,
    ].join("\n"),
    durationMs,
  } satisfies EvalWorkflowSnippetOutput;
};

/** logs rendering into response (formatModelContent Only give response, logs Models outside the field cannot see them.) */
function renderLogs(logs: string[], truncated: boolean): string[] {
  if (logs.length === 0) return [];
  return [
    "",
    "Logs:",
    ...logs.map((message) => `- ${message}`),
    ...(truncated ? ["- … (logs truncated)"] : []),
  ];
}

/** Port Contract requirements trace Non-optional; synthesized by separated fields, with CreateWorkflow handler the same treatment. */
function resolveTraceContext(context: ToolExecutionContext): TraceContext {
  return (
    context.traceContext ??
    ({
      traceId: context.traceId,
      spanId: context.spanId,
      parentSpanId: context.parentSpanId,
      sessionId: context.sessionId,
      turnId: context.turnId,
    } as TraceContext)
  );
}

/**
 * snippet Confirmation of the door: Only carrying
 * world.run the site snippet it is worth interrupting users — purely
 * read snippet (files/git + and the silence of silence,
 * permit even compilation failures ( handler By port back diagnosis, interruption of an unconfigured code confirmation has no meaning,
 * and CreateWorkflow of gate the same position).
 *
 * v1 is**Ordinary authority ask**(There is no preview): display ...permissions schema On the desktop that is installed .strict(),
 * A new type of loading will let the old desk go away permission.requested
 * event — confirming the door itself disappears (like
 * The user can read the command set directly from
 * The code ( cmd It is the literal volume of the compilation period, which is precisely the readability purchased by the literal amount rule).
 *
 * The summary of the summary and summary of this summary is two times ( gate in core, implemented in bootstrap, ts.Program not to share the package);
 * snippet Small size, two copies of the cost gate Not dependent on the port.
 */
function prepareEvalWorkflowSnippetApproval(input: unknown): ToolApprovalGate {
  const parsed = EvalWorkflowSnippetInputSchema.safeParse(input);
  // After the unification `code` must be present (`path` It has been read in it; the absence is someone who has circumvented the life cycle, leaving it to handler.
  if (!parsed.success || parsed.data.code === undefined) return { gate: "proceed" };
  const workflow = createWorkflowProgram(parsed.data.code, { facadeDts: SNIPPET_FACADE_DTS });
  if (collectDiagnostics(workflow.program).length > 0) return { gate: "proceed" };
  const { commands, diagnostics } = collectWorldRunCommands(workflow, collectSites(workflow));
  if (diagnostics.length > 0) return { gate: "proceed" };
  return commands.length > 0 ? { gate: "ask" } : { gate: "proceed" };
}

export const evalWorkflowSnippetToolEntry: ToolEntry = {
  capability:
    "Compile and synchronously run a small dynamic-workflow TypeScript snippet (world reads + pure logic) against the real workflow execution path, fully ephemerally",
  metadata: {
    name: EVAL_WORKFLOW_SNIPPET_TOOL_NAME,
    description: EVAL_WORKFLOW_SNIPPET_TOOL_DESCRIPTION,
    // world.run After the land snippet Explainable effects: readOnly Turn the door, confirm the door prepareApproval
    // (carrying world.run The site ask).
    readOnly: false,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: EVAL_WORKFLOW_SNIPPET_TOOL_TIMEOUT_MS,
    maxOutputBytes: EVAL_WORKFLOW_SNIPPET_MODEL_BYTES,
    sideEffectScope: "workspace",
    riskLevel: "low",
    needsApproval: true,
  },
  prepareApproval: prepareEvalWorkflowSnippetApproval,
  handler: evalWorkflowSnippetHandler,
  // Source 2 Choose one for the model;`path` Read in the unification `code`, Confirming the door and handler So the same.
  validateInput: (input) => validateEvalWorkflowSnippetInput(input),
  resolvedHookInput: { requiredSource: "code", editableFields: ["timeoutMs"] },
  resolveInput: (input, context) =>
    resolveEvalWorkflowSnippetInput(input, context.workingDirectory ?? "."),
  inputSchema: EvalWorkflowSnippetInputJsonSchema,
  outputSchema: EvalWorkflowSnippetOutputJsonSchema,
  runtimeInputSchema: EvalWorkflowSnippetInputSchema,
  runtimeOutputSchema: EvalWorkflowSnippetOutputSchema,
  formatModelContent: formatEvalWorkflowSnippetModelContent,
  permission: {
    permission: "evalWorkflowSnippet",
    reason:
      "evalWorkflowSnippet.runConfirmation: snippets carrying world.run commands must be confirmed",
    riskLevel: "low",
    sideEffectScope: "workspace",
    needsApproval: true,
    // Input is a code text, no route subject: the modes match only by the tool name.
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
    // Ordinary authority
    // alwaysAsk it belongs only CreateWorkflow — the whole workflow
    // load-bearing it is expensive, worth overturning everything
    // Release the branch. snippet Cheap, instantly and Bash according to the standard model / Regulation of the Procedure ( always-allow,
    // Workflow snippets are lightweight and follow standard execution approval rules.
    // snippet"Returns proceed, The firewall only falls on the real carrying command snippet to the top.
  },
  resultBudget: {
    maxInlineBytes: EVAL_WORKFLOW_SNIPPET_MODEL_BYTES,
    maxModelBytes: EVAL_WORKFLOW_SNIPPET_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: EVAL_WORKFLOW_SNIPPET_MODEL_BYTES,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: EVAL_WORKFLOW_SNIPPET_TOOL_TIMEOUT_MS,
    maxMs: EVAL_WORKFLOW_SNIPPET_TOOL_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    // abort Signals are on the way harness, kill The Sand Box Process ( bestEffort: The process of closing the competition may have been withdrawn).
    cleanup: "bestEffort",
    userVisibleMessage: "Snippet evaluation cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

function formatEvalWorkflowSnippetModelContent(output: unknown): ModelMessageContent {
  const parsed = EvalWorkflowSnippetOutputSchema.safeParse(output);
  if (!parsed.success) return "EvalWorkflowSnippet returned an invalid result.";
  return parsed.data.response;
}
