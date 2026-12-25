// ============================================================
// submit_result Tool Handler
// ============================================================
// Workflow actor (the child AgentRuntime) submits the structured final result for this ask; the handler returns the result
// Injected WorkflowSubmitPort; blocks until the engine's decision:
//   - accept → Returns a success output; the executor suspends on the successful result's turnControl until the turn ends.
//   - reject → Returns the list of violations via ToolHandlerFailure; it becomes an error tool_result,
//     without turnControl, the cycle continues and the model is tried again in the same session — this is the repair channel.
// Specifically, the per-ask schema is not in the tool declaration, but is downloaded in the ask's instruction epilogue (frozen-tool cache
// No change; this handler is only a general pass-through; the schema is validated on the engine port side.

import {
  CoreErrorType,
  SUBMIT_RESULT_TOOL_NAME,
  SubmitResultInputJsonSchema,
  SubmitResultInputSchema,
  SubmitResultOutputJsonSchema,
  SubmitResultOutputSchema,
  createCoreError,
  typedSubmitResultInputSchema,
  type JsonSchema,
  type SubmitResultInput,
  type SubmitResultOutput,
  type SubmitViolation,
  type TraceContext,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler, ToolHandlerFailure } from "../types.js";

const MAX_SUBMIT_RESULT_MODEL_BYTES = 16_000;

// The list of violations from reject maps to errorCode here, which maps to the code field of the error tool_result.
const SUBMIT_RESULT_REJECTED_ERROR_CODE = 1;

const submitResultHandler: ToolHandler = async (input, context) => {
  const parsed = SubmitResultInputSchema.parse(input) as SubmitResultInput;

  // Gate: the workflow actor is only the session's workflowSubmitPort. It is not judged by runtimeScope — workflow
  // actor has taskType "workflow_child", while the runtimeScope is currently "main"; whether the port exists or not
  // and taskType is not judged correctly.
  if (!context.workflowSubmitPort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "Workflow submit port is not configured for submit_result",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: SUBMIT_RESULT_TOOL_NAME,
        },
        recoverable: false,
      },
    );
  }

  const verdict = await context.workflowSubmitPort.respond({
    toolCallId: context.toolCallId,
    result: parsed.result,
    trace: resolveToolTraceContext(context),
  });

  if (verdict.accept) {
    return { status: "accepted" } satisfies SubmitResultOutput;
  }

  // reject: using ToolHandlerFailure to return, call-runner convert it into error tool_result,
  // List of irregularities as modelContent Survive; not hanging turnControl, The cycle continues → Repair the model during the session.
  return submitResultRejection(verdict.violations);
};

/**
 * submit_result The tool item. not carrying schema = The General Statement (`result` by arbitrary JSON, per-ask schema go to ask and the note;
 * with schema = dwf mono The child agent typed The statement (`result` That should be actor The only ask Results schema, to that actor
 * Cold and crossed ask It does not change, therefore does not damage the cache front diagram), and the mark `strict` Qualifications to Anthropic adapter Originally it is bound.
 * Both are only provider the visible statement is different from the description: handler, authority, combination, termination, budget per byte the same —
 * The engine side test is consistent with both, typed The statement is to give provider You can also see (and compell when supporting) this form.
 */
export function createSubmitResultToolEntry(resultSchema?: JsonSchema): ToolEntry {
  const typed = resultSchema !== undefined;
  return {
    capability: "Submit the structured terminal result for a workflow subagent's ask",
    metadata: {
      name: SUBMIT_RESULT_TOOL_NAME,
      description: typed
        ? "Submit the structured result for the current ask. The `result` argument must match this tool's schema."
        : "Submit the structured result for the current ask. The required JSON shape is described in the ask instructions.",
      readOnly: false,
      destructive: false,
      // Character of cargo: declaration concurrentSafe:false, The moderators will put it into a separate series group. such an effective submission
      // (Success is a request to end turn)When performed, the brother instrument later than it is mediated will receive the existing synthesis ToolCancelled,
      // Before it was completed — the termination does not require additional mechanisms.
      concurrentSafe: false,
      // Terminal tool: once effective submission (engine) accept)Success and must end actor of turn. with declaration
      // metadata expressing the inner ability, executor The General withTerminalToolTurnStop This is based on the successful results
      // turnControl, No need to code hard by the tool name at the execution point, and no need to handler Added side stop The signal channel.
      stopTurnOnSuccess: true,
      maxOutputBytes: MAX_SUBMIT_RESULT_MODEL_BYTES,
      sideEffectScope: "session",
      riskLevel: "low",
      needsApproval: false,
    },
    handler: submitResultHandler,
    formatModelContent: formatSubmitResultModelContent,
    inputSchema: typed ? typedSubmitResultInputSchema(resultSchema) : SubmitResultInputJsonSchema,
    ...(typed ? { strict: true } : {}),
    outputSchema: SubmitResultOutputJsonSchema,
    // when operating zod The two are the same ( result by arbitrary JSON): per-ask The shape is scaled by the engine on the port side and gives repairable violations.
    runtimeInputSchema: SubmitResultInputSchema,
    runtimeOutputSchema: SubmitResultOutputSchema,
    permission: {
      permission: "workflow.submitResult",
      reason: "submit_result delivers the subagent's terminal result to the workflow engine",
      riskLevel: "low",
      sideEffectScope: "session",
      needsApproval: false,
      patternSources: ["toolName"],
      alwaysAllowPatternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    resultBudget: {
      maxInlineBytes: MAX_SUBMIT_RESULT_MODEL_BYTES,
      maxModelBytes: MAX_SUBMIT_RESULT_MODEL_BYTES,
      strategy: "truncate",
      preview: {
        maxBytes: MAX_SUBMIT_RESULT_MODEL_BYTES,
        direction: "head",
      },
    },
    // The engine decision may take arbitrary time; kind:"none" No wall clock overtime, cancelled by suspended tool call (abort)to deal.
    timeout: {
      kind: "none",
    },
    cancellation: {
      supported: true,
      cleanup: "none",
      userVisibleMessage: "submit_result was cancelled before the engine returned a verdict",
    },
    trace: {
      required: true,
      propagateToAdapters: true,
      recordInput: "summary",
      recordOutput: "summary",
    },
  };
}

/** Article of the General Declaration (the one in the In-Building Tools Table). */
export const submitResultToolEntry: ToolEntry = createSubmitResultToolEntry();

function submitResultRejection(violations: readonly SubmitViolation[]): ToolHandlerFailure {
  return {
    result: false,
    errorCode: SUBMIT_RESULT_REJECTED_ERROR_CODE,
    message: formatSubmitViolations(violations),
  };
}

// The irregularity and dynamic-workflow Synthesized side consistency: one line one,`<path>: expected <expected>, got <got>`,
// It is easy to repair the model by line.
function formatSubmitViolations(violations: readonly SubmitViolation[]): string {
  const header = "The submitted result does not match the required schema:";
  if (violations.length === 0) {
    return `${header}\n(no details provided)`;
  }
  const lines = violations.map(
    (violation) => `${violation.path}: expected ${violation.expected}, got ${violation.got}`,
  );
  return [header, ...lines].join("\n");
}

function formatSubmitResultModelContent(output: unknown): string {
  const parsed = SubmitResultOutputSchema.safeParse(output);
  if (!parsed.success) return "submit_result returned an invalid result.";
  return "The result was accepted.";
}

function resolveToolTraceContext(context: Parameters<ToolHandler>[1]): TraceContext {
  return (
    context.traceContext ?? {
      traceId: context.traceId,
      spanId: context.spanId,
      parentSpanId: context.parentSpanId,
      sessionId: context.sessionId,
      turnId: context.turnId,
    }
  );
}
