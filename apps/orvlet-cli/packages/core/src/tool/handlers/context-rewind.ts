// ============================================================
// ContextCheckpoint / ContextRewind (specs/context-rewind-tools.md)
// ============================================================
// The agent marks a point before exploratory work and later replaces everything after it with a
// report. The runtime applies the rewind before the next model step; these handlers only record.

import {
  CONTEXT_CHECKPOINT_TOOL_NAME,
  CONTEXT_REWIND_TOOL_NAME,
  ContextCheckpointInputJsonSchema,
  ContextCheckpointInputSchema,
  ContextRewindInputJsonSchema,
  ContextRewindInputSchema,
  ContextRewindToolOutputJsonSchema,
  ContextRewindToolOutputSchema,
  type ContextRewindToolOutput,
  type ModelMessageContent,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";

const TIMEOUT_MS = 5_000;
const MAX_OUTPUT_BYTES = 4_000;
const UNAVAILABLE = "Context checkpoints are not available in this session.";

const contextCheckpointHandler: ToolHandler = async (input, context) => {
  const parsed = ContextCheckpointInputSchema.parse(input);
  const port = context.contextRewindPort;
  if (!port) return { status: "unavailable", text: UNAVAILABLE } satisfies ContextRewindToolOutput;
  const { checkpointId } = port.checkpoint({ label: parsed.label, toolCallId: context.toolCallId });
  return {
    status: "success",
    checkpointId,
    text: `Checkpoint ${checkpointId} ("${parsed.label}") set. When the exploration is done, call ${CONTEXT_REWIND_TOOL_NAME} with this id and a report of what you learned to drop the exploration from your context.`,
  } satisfies ContextRewindToolOutput;
};

const contextRewindHandler: ToolHandler = async (input, context) => {
  const parsed = ContextRewindInputSchema.parse(input);
  const port = context.contextRewindPort;
  if (!port) return { status: "unavailable", text: UNAVAILABLE } satisfies ContextRewindToolOutput;
  const result = port.requestRewind({
    checkpointId: parsed.checkpoint_id,
    report: parsed.report,
    toolCallId: context.toolCallId,
  });
  if (!result.accepted) {
    return { status: "failed", text: `Not rewound: ${result.reason}`, checkpointId: parsed.checkpoint_id } satisfies ContextRewindToolOutput;
  }
  return {
    status: "success",
    checkpointId: parsed.checkpoint_id,
    text: `Rewind to ${parsed.checkpoint_id} scheduled: before your next step, everything after the checkpoint is replaced by your report. If it cannot be applied, a notice says why and your context stays as it is.`,
  } satisfies ContextRewindToolOutput;
};

function formatModelContent(output: unknown): ModelMessageContent {
  const parsed = ContextRewindToolOutputSchema.safeParse(output);
  return parsed.success ? parsed.data.text : "The context tool returned an invalid result.";
}

function entry(input: {
  name: string;
  capability: string;
  description: string;
  handler: ToolHandler;
  inputSchema: ToolEntry["inputSchema"];
  runtimeInputSchema: ToolEntry["runtimeInputSchema"];
  modelInstructions?: readonly string[];
}): ToolEntry {
  return {
    capability: input.capability,
    metadata: {
      name: input.name,
      description: input.description,
      ...(input.modelInstructions ? { modelInstructions: input.modelInstructions } : {}),
      readOnly: false,
      destructive: false,
      concurrentSafe: false,
      allowedInPlanMode: true,
      timeoutMs: TIMEOUT_MS,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      // Changes only what the model sees, like TodoWrite changes session state.
      sideEffectScope: "session",
      riskLevel: "low",
      needsApproval: false,
    },
    handler: input.handler,
    formatModelContent,
    inputSchema: input.inputSchema,
    outputSchema: ContextRewindToolOutputJsonSchema,
    runtimeInputSchema: input.runtimeInputSchema,
    runtimeOutputSchema: ContextRewindToolOutputSchema,
    permission: {
      permission: "session.context",
      reason: `${input.name} only changes what the model sees in this task`,
      riskLevel: "low",
      sideEffectScope: "session",
      needsApproval: false,
      patternSources: ["toolName"],
      alwaysAllowPatternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    resultBudget: {
      maxInlineBytes: MAX_OUTPUT_BYTES,
      maxModelBytes: MAX_OUTPUT_BYTES,
      strategy: "truncate",
      preview: { maxBytes: MAX_OUTPUT_BYTES, direction: "head" },
    },
    timeout: { kind: "timed", defaultMs: TIMEOUT_MS, maxMs: TIMEOUT_MS, allowCallOverride: false },
    cancellation: { supported: true, cleanup: "none", userVisibleMessage: `${input.name} was cancelled` },
    trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "summary" },
  };
}

export const contextCheckpointToolEntry = entry({
  name: CONTEXT_CHECKPOINT_TOOL_NAME,
  capability: "Mark a point in your context before exploratory work",
  description:
    "Marks the current point of your context before exploratory work (searching, reading around, trying approaches). Returns an id for ContextRewind.",
  handler: contextCheckpointHandler,
  inputSchema: ContextCheckpointInputJsonSchema,
  runtimeInputSchema: ContextCheckpointInputSchema,
  modelInstructions: [
    "Before a long exploration whose details you will not need afterwards, call ContextCheckpoint; when done, call ContextRewind with a concise report to drop the exploration from your context.",
  ],
});

export const contextRewindToolEntry = entry({
  name: CONTEXT_REWIND_TOOL_NAME,
  capability: "Replace exploratory work since a checkpoint with a report",
  description:
    "Removes everything after a ContextCheckpoint from your context and keeps your report instead. Only your context changes: files, the user's messages and the transcript stay. Put every fact you still need into the report.",
  handler: contextRewindHandler,
  inputSchema: ContextRewindInputJsonSchema,
  runtimeInputSchema: ContextRewindInputSchema,
});

export const contextRewindToolEntries: readonly ToolEntry[] = [contextCheckpointToolEntry, contextRewindToolEntry];
