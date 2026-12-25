import {
  SUBMIT_OUTPUT_TOOL_NAME,
  SubmitOutputInputJsonSchema,
  SubmitOutputInputSchema,
  SubmitOutputOutputJsonSchema,
  SubmitOutputOutputSchema,
  type SubmitOutputInput,
  type SubmitOutputOutput,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler, ToolHandlerFailure } from "../types.js";

const MAX_SUBMIT_OUTPUT_MODEL_BYTES = 4_096;
const SUBMIT_OUTPUT_REJECTED_ERROR_CODE = 1;

const submitOutputHandler: ToolHandler = async (input, context) => {
  const parsed = SubmitOutputInputSchema.parse(input) as SubmitOutputInput;
  if (!context.turnOutputSubmitPort) {
    return {
      result: false,
      errorCode: SUBMIT_OUTPUT_REJECTED_ERROR_CODE,
      message: "This turn was not asked for a structured output. Reply in your message instead.",
    } satisfies ToolHandlerFailure;
  }

  const verdict = await context.turnOutputSubmitPort.submit(
    parsed.json,
    context.turnId === undefined ? undefined : String(context.turnId),
  );

  if (verdict.accepted) {
    return {
      status: "accepted",
      runId: verdict.runId,
    } satisfies SubmitOutputOutput;
  }

  return {
    result: false,
    errorCode: SUBMIT_OUTPUT_REJECTED_ERROR_CODE,
    message: verdict.reason,
  } satisfies ToolHandlerFailure;
};

/**
 * Built-in `submit_output` tool for caller-requested structured turn outputs
 * (specs/typed-turn-outputs.md).
 *
 * Permission invariant: `readOnly: true`, `destructive: false`, `needsApproval: false`,
 * `allowedInPlanMode: true`. It writes only to the caller's own turn result record and
 * never mutates workspace files or external systems.
 */
export const submitOutputToolEntry: ToolEntry = {
  capability: "Submit the structured JSON output required by the current turn's JSON Schema",
  metadata: {
    name: SUBMIT_OUTPUT_TOOL_NAME,
    description:
      "Submit the structured JSON output required by this turn. Pass `json` as a JSON string matching the turn's JSON Schema. If validation fails, fix every reported field path and call `submit_output` again.",
    readOnly: true,
    destructive: false,
    concurrentSafe: false,
    stopTurnOnSuccess: false,
    alwaysLoad: true,
    allowedInPlanMode: true,
    maxOutputBytes: MAX_SUBMIT_OUTPUT_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: submitOutputHandler,
  formatModelContent: formatSubmitOutputModelContent,
  inputSchema: SubmitOutputInputJsonSchema,
  outputSchema: SubmitOutputOutputJsonSchema,
  runtimeInputSchema: SubmitOutputInputSchema,
  runtimeOutputSchema: SubmitOutputOutputSchema,
  permission: {
    permission: "session.submitOutput",
    reason: "submit_output records the turn's validated structured output on the caller's own run record",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MAX_SUBMIT_OUTPUT_MODEL_BYTES,
    maxModelBytes: MAX_SUBMIT_OUTPUT_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: MAX_SUBMIT_OUTPUT_MODEL_BYTES,
      direction: "head",
    },
  },
  timeout: {
    kind: "none",
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "submit_output was cancelled before validation completed",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

function formatSubmitOutputModelContent(output: unknown): string {
  const parsed = SubmitOutputOutputSchema.safeParse(output);
  if (!parsed.success) return "submit_output returned an invalid result.";
  return `Structured output accepted for run ${parsed.data.runId}.`;
}
