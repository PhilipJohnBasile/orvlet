// ============================================================
// escalate Tool Handler
// ============================================================
// The workflow actor (the child AgentRuntime) uses it to escalate a **genuinely blocked** situation to the main agent, creating this workflow and stopping
// At that point it asks and waits for the answer. The handler submits the question to the injected WorkflowEscalatePort and blocks until completion:
//   - answered → Return the answer text given by the owner agent; the actor continues its turn, and the ask settles as usual.
//   - refused  → Return the document written by the port (budget exhausted) / no running ask).
//
// Both are **normal tool results**, not ToolHandlerFailure. The distinction from submit_result's reject:
// An error tool_result is a "repair channel" (the model should retry), and there is nothing to repair here — the
// Rendering "escalation budget exhausted" as an error only makes the model repeatedly hit the same wall, whereas speculation is the behavior we want to eradicate.
//
// If the port is still absent, it is a ConfigurationError (like submit_result): this tool is only injected in the port actor session
// registering; reaching here is a wiring failure, not an end.

import {
  CoreErrorType,
  ESCALATE_TOOL_NAME,
  EscalateInputJsonSchema,
  EscalateInputSchema,
  EscalateOutputJsonSchema,
  EscalateOutputSchema,
  createCoreError,
  type EscalateInput,
  type EscalateOutput,
  type TraceContext,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";

/** The answer may be a whole explanation; like submit_result, it is surfaced as the same class. */
const MAX_ESCALATE_MODEL_BYTES = 16_000;

/**
 * The tool description = the discipline on the actor side. It is more important than this tool's mechanism: the mechanism only gives the actor the ability to ask,
 * The discipline only ensures it asks questions at the right moment. The document's four restrictions: the final means (not curiosity),
 * one focused problem at a time, blocking may last a long time, the per-ask upper limit is 3.
 */
const ESCALATE_DESCRIPTION = [
  "Escalates a question that is BLOCKING you to the main agent that created this workflow, and waits here for the answer.",
  "",
  "This is a LAST RESORT, for when you are genuinely stuck on something outside your reach:",
  "- a gate that is broken or impossible to pass (a check capped at 95 when the threshold is 96);",
  "- instructions that contradict each other, so no output can satisfy both;",
  "- a fact you cannot obtain (a tradeoff, an external convention, what 'good' means here) that only whoever started this run knows.",
  "",
  "Do NOT use it for curiosity, progress reports, asking permission, confirming a conclusion you could verify yourself, or thinking out loud. None of those are blocked — keep working.",
  "",
  "Ask ONE focused question that can be answered in a sentence, and put your evidence in `context`: what you already tried, and exactly where you are stuck. The quality of the answer depends on it.",
  "",
  "The cost: this call BLOCKS until the main agent answers, which may take a long time. You get at most 3 escalations per ask; the 4th tells you the budget is spent and to proceed on your own best judgement. Do not spend them on questions not worth waiting for.",
].join("\n");

const escalateHandler: ToolHandler = async (input, context) => {
  const parsed = EscalateInputSchema.parse(input) as EscalateInput;

  // Gate and submit_result are the same: the port exists as a judgment, and runtimeScope / taskType do not matter.
  if (!context.workflowEscalatePort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "Workflow escalate port is not configured for escalate",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: ESCALATE_TOOL_NAME,
        },
        recoverable: false,
      },
    );
  }

  const outcome = await context.workflowEscalatePort.escalate({
    toolCallId: context.toolCallId,
    question: parsed.question,
    ...(parsed.context === undefined ? {} : { context: parsed.context }),
    trace: resolveToolTraceContext(context),
  });

  if (outcome.kind === "answered") {
    return {
      status: "answered",
      message: outcome.answer,
      qid: outcome.qid,
    } satisfies EscalateOutput;
  }

  // The rejected document is written by the port (a statement of the current situation and the next step); this is the original text — keep the key and the document separate,
  // The two places later will say different words, and the reader here is a model.
  return {
    status: "refused",
    message: outcome.message,
    reason: outcome.reason,
  } satisfies EscalateOutput;
};

export const escalateToolEntry: ToolEntry = {
  capability: "Escalate a blocking question from a workflow subagent to the main agent and wait",
  metadata: {
    name: ESCALATE_TOOL_NAME,
    description: ESCALATE_DESCRIPTION,
    readOnly: false,
    destructive: false,
    // and submit_result difference: upgrade **not** the final tool. it does not end turn, not to exclude brotherhood tools —
    // This time, the call is not the whole actor.
    concurrentSafe: true,
    maxOutputBytes: MAX_ESCALATE_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: escalateHandler,
  formatModelContent: formatEscalateModelContent,
  inputSchema: EscalateInputJsonSchema,
  outputSchema: EscalateOutputJsonSchema,
  runtimeInputSchema: EscalateInputSchema,
  runtimeOutputSchema: EscalateOutputSchema,
  permission: {
    permission: "workflow.escalate",
    reason: "escalate asks the main agent a blocking question from inside a workflow run",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MAX_ESCALATE_MODEL_BYTES,
    maxModelBytes: MAX_ESCALATE_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: MAX_ESCALATE_MODEL_BYTES,
      direction: "head",
    },
  },
  // Waiting may be arbitrary long (not overtime according to the design) — "After overtime self-righteous judgment” is just reintroduced to speculation around)
  // The existing cancellation: driver of cancelAsk Upgrades in the standing deferred Rejected together.
  timeout: {
    kind: "none",
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "escalate was cancelled before the main agent answered",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

/** model read-only to a text: the answer itself, or the case of a rejection. The difference is not in the model. */
function formatEscalateModelContent(output: unknown): string {
  const parsed = EscalateOutputSchema.safeParse(output);
  if (!parsed.success) return "escalate returned an invalid result.";
  return parsed.data.message;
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
