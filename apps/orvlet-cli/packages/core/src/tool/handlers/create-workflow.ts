// ============================================================
// CreateWorkflow Tool Handler
// ============================================================
// Typechecks a dynamic-workflow script against the facade, and — once the user has
// confirmed at the gate — starts the run in the background through
// `DynamicWorkflowRunPort`.
//
// Two routes, which are determined by whether the port is injected:
//   1. The port is present (production connection): clean compile + Allow → port.submit → output
//      {status:"backgrounded", backgroundTaskId: runId}; after backgrounding, the pipeline returns to the master agent.
//   2. Port absent (non-connected host, unit test): preserve the pre-connection positioning behavior—only return diagnostics and cause maps; nothing is executed.
//
// The bad-script path is independent of the port and remains completely unchanged: `prepareApproval` cuts off the window, and the handler returns the diagnostics,
// Do not start or build a run (letting the user approve code that cannot compile would only be interrupted by an ineffective decision agent itself.
// Repeat the error test).

import {
  CreateWorkflowInputJsonSchema,
  CreateWorkflowInputSchema,
  CreateWorkflowOutputJsonSchema,
  CreateWorkflowOutputSchema,
  type CreateWorkflowInput,
  type CreateWorkflowOutput,
  type ModelMessageContent,
  type TraceContext,
  createWorkflowPhaseAlongside,
  createWorkflowPhaseNames,
} from "@orvlet/contracts";
import type { ToolApprovalGate, ToolEntry, ToolExecutionContext, ToolHandler } from "../types.js";
import { CREATE_WORKFLOW_TOOL_DESCRIPTION } from "./create-workflow-description.js";
import {
  resolveCreateWorkflowInput,
  validateCreateWorkflowSource,
} from "./create-workflow-source.js";
import { describeWorkflowSubagentModel, parseWorkflowSubagentModel } from "./model-reference.js";
import { boundGraphOfAnalysis, displayOfAnalysis } from "./workflow-analysis-display.js";
import { resolveWorkflowDraftName, writeWorkflowDraft } from "./workflow-drafts.js";
import {
  formatWorkflowDiagnosticLines,
  workflowLaunchedScriptSentence,
  workflowSavedDraftNote,
  workflowScriptFileNote,
  type WorkflowScriptLocation,
} from "./workflow-script-notes.js";
import { analyzeScript } from "./workflow-script-analysis.js";
import { describeWorkflowScriptPath } from "./workflow-script-path.js";

const CREATE_WORKFLOW_TOOL_NAME = "CreateWorkflow";
const CREATE_WORKFLOW_TIMEOUT_MS = 15_000;
const CREATE_WORKFLOW_MODEL_BYTES = 24_000;

// "Not implemented." NOTE: it is split into two words according to the path; each says that path is true.
// (PLACEHOLDER_HINT) The two assertions after engine connectivity became false: one says the execution model is still in development, and the other says the tool is only done
// Type check and clean script + the port has already started a background run. The text is the only reader of the model, and the cost of lying is
// It therefore refuses to submit or resubmit.
export const DIAGNOSTICS_NOT_EXECUTED_NOTE =
  "NOTE: The workflow was NOT executed — fix the errors above and resubmit.";
export const EXECUTION_UNAVAILABLE_NOTE =
  "NOTE: The workflow was NOT executed — workflow execution is not available in this session, so the script was only typechecked.";

const createWorkflowHandler: ToolHandler = async (input, context) => {
  // The entry has passed resolveInput to unify:`script` It is certain that the two sources are completely identical here.
  // `saved` just go to the pulse (run label the bottom of the box and the
  // real sign permanently read it), perform a byte not read it — therefore
  // a hook If it is re-written after the unification `saved`, is**intentionally ineffective**I can’t change what will run.
  const parsed = CreateWorkflowInputSchema.parse(input) as CreateWorkflowInput;
  const script = parsed.script;
  if (script === undefined) {
    // Not to: validateInput “Two do not give,” resolveInput sets saved Filled script.
    // It really happened that someone turned around executor The life cycle, telling out better than quietly running an empty script.
    throw new Error("CreateWorkflow handler received input without a resolved script");
  }
  const saved = parsed.saved;
  const cwd = context.workingDirectory;

  const analysis = analyzeScript(script);
  const { diagnostics, ok } = analysis;
  // Confirms that the window is read in the same static analysis as the persistence output: there is no model in the middle calling a reworded name.
  const causalityGraph = boundGraphOfAnalysis(analysis);

  // Copy of the script work**No matter how the results are compiled**All is broken:
  // Unconfigured scripts cannot go to the verifying window; the handler is
  // the only place it must go — not writing is the same as "the only one
  // that needs to be edited".
  // Screenshots instead do not have any files.” analytics ranks in front only for names: No `name` The name of the file is the first stage name and the name of the stage
  // on the picture. saved Copies of the source have been resolveInput I wrote,`path` The source is not written.
  const inlineDraft =
    saved === undefined && parsed.path === undefined
      ? await writeWorkflowDraft({
          cwd,
          name: resolveWorkflowDraftName(parsed.name, causalityGraph),
          source: script,
        })
      : undefined;
  const location = describeScriptLocation(parsed, inlineDraft?.path, cwd);

  if (!ok) {
    return {
      diagnostics,
      ok,
      response: [
        // The definition of preservation is**Their**The problem, not the input problem this call; not the name of the file, the model
        // I think I just wrote something wrong and then try it again.
        saved === undefined
          ? "The workflow script has errors:"
          : `The saved workflow '${saved.name}'${saved.path === undefined ? "" : ` (${saved.path})`} has errors:`,
        // The documents are**The document**The number can be attached straight into one time `Edit`); in the output `diagnostics` Number of groups
        // Keep the original text unchanged — the recording is the original
        // text.
        ...formatWorkflowDiagnosticLines(diagnostics, location),
        "",
        diagnosticsNote(parsed, location, cwd),
      ].join("\n"),
      ...(causalityGraph === undefined ? {} : { causalityGraph }),
    } satisfies CreateWorkflowOutput;
  }

  const port = context.dynamicWorkflowRunPort;
  if (port === undefined) {
    // Unconnected hosts: keep the position meaning. Deliberately not lower
    // to "presume that it started" — the model according to this is going to
    // wait for an unbeatable notification.
    return {
      diagnostics,
      ok,
      response: `The workflow script compiled cleanly.\n\n${EXECUTION_UNAVAILABLE_NOTE}`,
      ...(causalityGraph === undefined ? {} : { causalityGraph }),
    } satisfies CreateWorkflowOutput;
  }

  // run The record is always**The absolute path**: It is run Part of the identity, and session’s work directory changes. The model is written
  // by `location.described` Responsible (the other writing of the same absolute path, not the other source).
  const scriptPath = resolveSubmittedScriptPath(parsed, inlineDraft?.path);

  // Delivery failure (compilation of product damage, journal Unusable) upward blurry as a tool call failure: never sweat into a belt
  // backgroundTaskId Successful output, which will allow the back tracker to turn into a non-existent run.
  const submitted = await port.submit(
    {
      scriptText: script,
      cwd: context.workingDirectory,
      // Optional exhibition names fall dwf_run.name (submit → EngineConfig → createRun), Not to stay alone
      // The tool line and task title on the bottom chain — otherwise you’re
      // going to go over the session and add it up run it is just a naked
      // runId.
      ...(parsed.name === undefined ? {} : { name: parsed.name }),
      // Really go and name / scriptText / cwd The same metadata pathway: submit → EngineConfig →
      // createRun Writing dwf_run.args_json → Injection of the sandbox run No real sign, the whole field is absent,
      // The side of the sandbox describes the absence as `{}`(No change 7: `args` There is a permanent definition).
      // Two sources each have different points of departure:`saved` in the `saved.args`, `path` in the top `args`(The model is
      // The two cannot be present at the same time`validateInput` the `args` and `path` and attached to death).
      ...(() => {
        const args = parsed.args ?? saved?.args;
        return args === undefined ? {} : { args };
      })(),
      parentSessionId: context.sessionId,
      toolCallId: context.toolCallId,
      // Declares phase table in run-launched event for sidebar execution tracking.
      // Equal source counterparts: The subtitles point to the same table, and the separate calculation will be wrong.
      ...(() => {
        const phaseNames = createWorkflowPhaseNames(causalityGraph);
        if (phaseNames === undefined) return {};
        const phaseAlongside = createWorkflowPhaseAlongside(causalityGraph);
        return { phaseNames, ...(phaseAlongside === undefined ? {} : { phaseAlongside }) };
      })(),
      // The world is already in resolveInput Rihanna entered `[1, The roof]`(Confirm that the window shows the value that will enter into force);
      // The absence is the roof, so don’t create a empty shell key.
      ...(parsed.max_concurrency === undefined ? {} : { maxConcurrency: parsed.max_concurrency }),
      // The subsidiary model has also been resolveInput It is a normalized form (unresolved calls can not go here at all),
      // So here’s just taking that string back into a structured selection.
      // In absentia, inherits the session model, without the shell key — the
      // port is
      // "The field is present = This time run The model is selected,” read it.
      ...(() => {
        const subagentModel = parseWorkflowSubagentModel(parsed.subagent_model);
        return subagentModel === undefined ? {} : { subagentModel };
      })(),
      // The script’s house is entering `run-launched`, The final notification and `GetWorkflowRun` The whole field is absent when the draft cannot be written:
      // The port is on the field = This is run There is an edited file, read it, one undefined This word will turn into a lie.
      ...(scriptPath === undefined ? {} : { scriptPath }),
      // Only the permission flow sets this, from the user's explicit choice in this confirmation
      // (specs/dynamic-workflows.md, "Permission mode"); never from the model's input.
      ...(context.workflowActorsFullAccess === true ? { actorsFullAccess: true as const } : {}),
      trace: resolveTraceContext(context),
    },
    { signal: context.abortSignal },
  );

  const { runId } = submitted;

  return {
    diagnostics,
    ok,
    // documentation photo backgrounded Bash (bash-model-content.ts): Give them id, It says it is still running
    // The clear result returns in the form of notification. the positioning indication must disappear on this path.
    // The model got backgrounded immediately after the output TaskOutput Stop the waiting,
    // Give the exodus run it becomes a synchronic waiting — the document
    // must clearly prevent the default query (users clearly requested to wait
    // TaskOutput Still available, here only changes the default guidance, not changes the wording of the tool).
    response: `The workflow script compiled cleanly and the run started in the background with ID: ${runId}. It is still running — you will be notified with the final output when it completes. Do not wait for it or poll it with TaskOutput; continue with other work unless the user asked you to wait.${describeWorkflowConcurrencyLimit(parsed.max_concurrency, port.concurrencyCeiling?.())}${describeWorkflowSubagentModel(parsed.subagent_model)}${location === undefined ? "" : workflowLaunchedScriptSentence(location)}`,
    status: "backgrounded",
    backgroundTaskId: runId,
    ...(causalityGraph === undefined ? {} : { causalityGraph }),
  } satisfies CreateWorkflowOutput;
};

/**
 * This time run Which scripture file is (absolute path, with submitted journal): `path` The source is that document
 * `saved` The source is the newly written copies, and the United Nations is the new-written draft; all three may be absent (the draft cannot be written).
 */
function resolveSubmittedScriptPath(
  parsed: CreateWorkflowInput,
  inlineDraft: string | undefined,
): string | undefined {
  if (parsed.path !== undefined) return parsed.path;
  if (parsed.saved !== undefined) return parsed.saved.draft;
  return inlineDraft;
}

/** Screenshots are identified in the model page; the document is absent when no document (the draft cannot be written down) and the document returns to the old set. */
function describeScriptLocation(
  parsed: CreateWorkflowInput,
  inlineDraft: string | undefined,
  cwd: string,
): WorkflowScriptLocation | undefined {
  const absolute = resolveSubmittedScriptPath(parsed, inlineDraft);
  if (absolute === undefined) return undefined;
  return {
    // `path` the source file is the model itself given, not the tool just
    // written — the word is different.
    kind: parsed.path === undefined ? "draft" : "path",
    described: describeWorkflowScriptPath(absolute, cwd),
    lineOffset: parsed.script_line_offset ?? 0,
  };
}

/**
 * I can’t make it up NOTE. Three circumstances: saved The source name it copies from which definition, the rest of the file is the source name that file,
 * No file retain the old word before the change (the model on that route is actually only once submitted in line).
 */
function diagnosticsNote(
  parsed: CreateWorkflowInput,
  location: WorkflowScriptLocation | undefined,
  cwd: string,
): string {
  const saved = parsed.saved;
  if (location === undefined) {
    return saved === undefined
      ? DIAGNOSTICS_NOT_EXECUTED_NOTE
      : "NOTE: The workflow was NOT executed — the saved file needs fixing (edit it, or save a corrected version).";
  }
  if (saved !== undefined) {
    return workflowSavedDraftNote({
      savedName: saved.name,
      // The definition itself is also given according to the writing of the model: it follows if it is to change the definition, it is going to `SaveWorkflow`, But I read one
      // The absolute path and the rest of the path is workspace relative, and it’s thought to be something on another machine.
      savedPath:
        saved.path === undefined ? location.described : describeWorkflowScriptPath(saved.path, cwd),
      draft: location.described,
    });
  }
  return workflowScriptFileNote(location);
}

/**
 * A statement in the document of the results (`AmendWorkflow` to share).**It only appears when it is upper**: Running in
 * on the roof run Not to say, more than one word, “More than one.” N One’s only makes the model think of what he has set up.
 *
 * Limits maximum concurrency to allowed ceiling.
 * When the result has entered into force, and repeat a false number when the user is quoted.
 */
export function describeWorkflowConcurrencyLimit(
  limit: number | undefined,
  ceiling: number | undefined,
): string {
  if (limit === undefined) return "";
  const subject = limit === 1 ? "1 subagent runs" : `${limit} subagents run`;
  return ` At most ${subject} at once${limit === ceiling ? " (this machine's maximum)" : ""}.`;
}

/**
 * Port Contract requirements `trace` It is optional, and `context.traceContext` It is optional, so synthesized by separated fields.
 */
export function resolveTraceContext(context: ToolExecutionContext): TraceContext {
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
 * judgment"Run this script"The value is not worth interrupting the user and building the confirmation window to render a preview.
 *
 * **The two sources are the same code**: The entry has been entered `resolveInput` to be unified,`script` must be present,
 * So here neither do we know nor need to know whether the script is written inside or read from the disk. saved run Confirmation window therefore with the internal
 * Similarly by by — this is exactly the same script produced by two routes
 * display it’s the same thing that the test holds.
 *
 * The two forms of failure are directed handler Not to open the window: not to enter schema, Can’t compile. Let the user approve a paragraph
 * Untold code can only be interrupted by a decision that does not produce any effect agent Repeat your error cycle failure analysis
 * Sooner was `resolveInput` I’ve got it, I can’t get it anyway.)
 */
function prepareCreateWorkflowApproval(input: unknown): ToolApprovalGate {
  const parsed = CreateWorkflowInputSchema.safeParse(input);
  if (!parsed.success || parsed.data.script === undefined) return { gate: "proceed" };

  const analysis = analyzeScript(parsed.data.script);
  if (!analysis.ok) return { gate: "proceed" };

  // The window has its title and the image as the subject; display The same structural function with the direct-started start-wheel data.
  const display = displayOfAnalysis(analysis);
  return { gate: "ask", ...(display ? { display } : {}) };
}

export const createWorkflowToolEntry: ToolEntry = {
  capability:
    "Typecheck a dynamic-workflow TypeScript script against the facade and, once confirmed, start the run in the background",
  metadata: {
    name: CREATE_WORKFLOW_TOOL_NAME,
    description: CREATE_WORKFLOW_TOOL_DESCRIPTION,
    // After the engine connection, this call will start a sub-executive process with several actor session;read-only declaration to reverse with executable syntax
    readOnly: false,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: CREATE_WORKFLOW_TIMEOUT_MS,
    maxOutputBytes: CREATE_WORKFLOW_MODEL_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: true,
  },
  handler: createWorkflowHandler,
  // Source 2 Choose one for the model entry established (the two are present at the same time after the unification is legal implementation), so it lives here and
  // not schema on — see CreateWorkflowInputSchema of the note.
  validateInput: (input) => validateCreateWorkflowSource(input),
  // The whole process is only read once hook, Authorization rules, window confirmation and handler Everything we see is the same byte.
  // The roof is here to read: the roofing must occur before the verification window, otherwise the user approves a number that will not enter into force.
  // The model catalogue is read here:`subagent_model` It must be dissolved in a standard form before the verification window, otherwise the user approves one
  // Unrecognized names, and unresolved calls will fail only after approval.
  resolvedHookInput: { requiredSource: "script", editableFields: ["name"] },
  resolveInput: (input, context) =>
    resolveCreateWorkflowInput(
      input,
      context.workingDirectory ?? ".",
      context.dynamicWorkflowRunPort?.concurrencyCeiling?.(),
      context.modelCatalogPort,
    ),
  prepareApproval: prepareCreateWorkflowApproval,
  inputSchema: CreateWorkflowInputJsonSchema,
  outputSchema: CreateWorkflowOutputJsonSchema,
  runtimeInputSchema: CreateWorkflowInputSchema,
  runtimeOutputSchema: CreateWorkflowOutputSchema,
  formatModelContent: formatCreateWorkflowModelContent,
  permission: {
    permission: "createWorkflow",
    // Diagnostic, not user-oriented: confirm the window itself rendering the localized title, UI It also filters like internal information reason.
    reason: "createWorkflow.runConfirmation: user must confirm running the analyzed script",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: true,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
    // workflow A whole execution + Models calls, any permission models (including yolo / plan)Ask them first.
    alwaysAsk: true,
    // "Each call is different script” to save workflow No more: by name
    // When calling, the same name is always "the same" workflow. But the
    // “sama” workflow is not enough to support without confirmation —
    // Every time it is still to confirm, there are two reasons to be harder: run once
    // It is expensive and has real side effects; and the recorded documents may be changed at any time after approval (hand modified, git pull, and others submitted,
    // therefore"Last time approved this name"It cannot be launched"This time, or the code".**Permanent**Confirms that never dismisses.
    //
    // Release is**Session Field**: After the user has read and approved the first script of this session,
    // You can choose.” Always allow in this session"Let Ben session follow CreateWorkflow Authorization is only permitted
    // PermissionService In the memory of the instance, reboot / Cold recovery / `/new` It all starts from zero.
    askOptions: { allowAlways: "session" },
  },
  resultBudget: {
    maxInlineBytes: CREATE_WORKFLOW_MODEL_BYTES,
    maxModelBytes: CREATE_WORKFLOW_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: CREATE_WORKFLOW_MODEL_BYTES,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: CREATE_WORKFLOW_TIMEOUT_MS,
    maxMs: CREATE_WORKFLOW_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: false,
    cleanup: "none",
    userVisibleMessage: "CreateWorkflow typechecks synchronously and cannot be cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

function formatCreateWorkflowModelContent(output: unknown): ModelMessageContent {
  const parsed = CreateWorkflowOutputSchema.safeParse(output);
  if (!parsed.success) return "CreateWorkflow returned an invalid result.";
  return parsed.data.response;
}
