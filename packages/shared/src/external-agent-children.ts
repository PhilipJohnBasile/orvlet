/**
 * Shared wire schema and bounded reader for external-reported child tasks, native child sessions,
 * and child batches (specs/external-agents.md, "Provider-reported child tasks (row 3103)").
 * Pure module with no Node imports so both runtime persistence and UI rendering share one contract.
 */
import { z } from "zod";

/**
 * Tool name persisted on parent session tool parts for external-reported child activity.
 * Kept distinct from Orvlet's own interactive subagent tool names (`Agent`, `Task`, `subagent`)
 * so cold hydration and projection never synthesize Orvlet child sessions.
 */
export const EXTERNAL_AGENT_CHILD_TOOL_NAME = "Subagent";

export const MAX_EXTERNAL_AGENT_CHILD_STEPS = 48;
export const MAX_EXTERNAL_AGENT_CHILD_TEXT_CHARS = 8_000;
export const MAX_EXTERNAL_AGENT_CHILD_ID_CHARS = 200;
export const MAX_EXTERNAL_AGENT_CHILD_ROLE_CHARS = 120;

export const externalAgentChildSourceKindSchema = z.enum([
  "task_tool",
  "native_child_session",
  "batch",
]);
export type ExternalAgentChildSourceKind = z.infer<typeof externalAgentChildSourceKindSchema>;

export const externalAgentChildRecordStatusSchema = z.enum([
  "pending",
  "running",
  "completed",
  "failed",
  "incomplete",
  "cancelled",
]);
export type ExternalAgentChildRecordStatus = z.infer<typeof externalAgentChildRecordStatusSchema>;

export const externalAgentChildStepStatusSchema = z.enum([
  "pending",
  "running",
  "completed",
  "failed",
  "incomplete",
]);
export type ExternalAgentChildStepStatus = z.infer<typeof externalAgentChildStepStatusSchema>;

export const externalAgentChildStepSchema = z.object({
  id: z.string().min(1).max(MAX_EXTERNAL_AGENT_CHILD_ID_CHARS),
  title: z.string().min(1).max(MAX_EXTERNAL_AGENT_CHILD_TEXT_CHARS),
  status: externalAgentChildStepStatusSchema,
  detail: z.string().max(MAX_EXTERNAL_AGENT_CHILD_TEXT_CHARS).optional(),
});
export type ExternalAgentChildStepRecord = z.infer<typeof externalAgentChildStepSchema>;

export const externalAgentChildProvenanceSchema = z.object({
  agentId: z.string().min(1).max(MAX_EXTERNAL_AGENT_CHILD_ID_CHARS),
  agentTitle: z.string().min(1).max(MAX_EXTERNAL_AGENT_CHILD_ROLE_CHARS),
  integration: z.string().min(1).max(MAX_EXTERNAL_AGENT_CHILD_ID_CHARS).optional(),
  model: z.string().min(1).max(MAX_EXTERNAL_AGENT_CHILD_ID_CHARS).optional(),
});
export type ExternalAgentChildProvenance = z.infer<typeof externalAgentChildProvenanceSchema>;

export const externalAgentChildRecordSchema = z.object({
  externalChild: z.literal(true),
  childId: z.string().min(1).max(MAX_EXTERNAL_AGENT_CHILD_ID_CHARS),
  rawChildId: z.string().min(1).max(MAX_EXTERNAL_AGENT_CHILD_ID_CHARS),
  nativeSessionId: z.string().min(1).max(MAX_EXTERNAL_AGENT_CHILD_ID_CHARS).optional(),
  parentToolCallId: z.string().min(1).max(MAX_EXTERNAL_AGENT_CHILD_ID_CHARS).optional(),
  batchId: z.string().min(1).max(MAX_EXTERNAL_AGENT_CHILD_ID_CHARS).optional(),
  batchIndex: z.number().int().nonnegative().optional(),
  batchSize: z.number().int().positive().optional(),
  sourceKind: externalAgentChildSourceKindSchema,
  provenance: externalAgentChildProvenanceSchema,
  role: z.string().min(1).max(MAX_EXTERNAL_AGENT_CHILD_ROLE_CHARS).optional(),
  title: z.string().min(1).max(MAX_EXTERNAL_AGENT_CHILD_TEXT_CHARS).optional(),
  prompt: z.string().min(1).max(MAX_EXTERNAL_AGENT_CHILD_TEXT_CHARS).optional(),
  status: externalAgentChildRecordStatusSchema,
  steps: z.array(externalAgentChildStepSchema).max(MAX_EXTERNAL_AGENT_CHILD_STEPS),
  stepsTruncated: z.boolean().optional(),
  result: z.string().min(1).max(MAX_EXTERNAL_AGENT_CHILD_TEXT_CHARS).optional(),
  incompleteReason: z.string().min(1).max(MAX_EXTERNAL_AGENT_CHILD_TEXT_CHARS).optional(),
});
export type ExternalAgentChildRecord = z.infer<typeof externalAgentChildRecordSchema>;

export function boundedExternalChildText(value: string, maxChars = MAX_EXTERNAL_AGENT_CHILD_TEXT_CHARS): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function isExternalAgentChildRecordInput(input: unknown): boolean {
  return (
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    (input as Record<string, unknown>).externalChild === true
  );
}

function tryParseRecordJson(raw: string | undefined): unknown {
  if (!raw || !raw.trim().startsWith("{")) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * Validates a projected tool row's input/output against {@link externalAgentChildRecordSchema}.
 * Output JSON takes precedence when valid because terminal completion writes the final settled record
 * to both input and output; if either side is malformed, falls back safely without guessing fields.
 */
export function parseExternalAgentChildRecord(
  input: unknown,
  outputText?: string,
  rowStatus?: "inputStreaming" | "running" | "pendingApproval" | "success" | "error" | "cancelled",
): ExternalAgentChildRecord | null {
  const fromOutput = tryParseRecordJson(outputText);
  if (fromOutput !== undefined) {
    const parsedOutput = externalAgentChildRecordSchema.safeParse(fromOutput);
    if (parsedOutput.success) return parsedOutput.data;
  }
  const parsedInput = externalAgentChildRecordSchema.safeParse(input);
  if (!parsedInput.success) return null;
  const record = parsedInput.data;
  if (rowStatus === "cancelled" && record.status !== "cancelled") {
    return {
      ...record,
      status: "cancelled",
      incompleteReason: record.incompleteReason ?? "Stopped.",
    };
  }
  if (
    rowStatus === "error" &&
    (record.status === "pending" || record.status === "running")
  ) {
    return {
      ...record,
      status: "incomplete",
      incompleteReason:
        record.incompleteReason ??
        (outputText?.trim() || `${record.provenance.agentTitle} did not report a final result.`),
    };
  }
  return record;
}
