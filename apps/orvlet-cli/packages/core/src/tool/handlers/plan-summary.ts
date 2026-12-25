// ============================================================
// WritePlanSummary tool entry (specs/plan-pr-summary.md)
// ============================================================
// Accepts the finished plan's summary only when every step of the session's plan is completed and the text has
// the form "## Summary / ## Changes / ## Testing" with a verification item per step. It stores nothing itself:
// the call and its input stay in the conversation, where Create pull request reads the newest valid one.

import {
  PLAN_SUMMARY_TOOL_NAME,
  WritePlanSummaryInputJsonSchema,
  WritePlanSummaryInputSchema,
  WritePlanSummaryOutputJsonSchema,
  WritePlanSummaryOutputSchema,
  type ModelMessageContent,
  type WritePlanSummaryOutput,
} from "@orvlet/contracts";
import { planSummaryTitle, validatePlanSummary } from "@orvlet/shared/plan-summary";
import type { ToolEntry, ToolHandler } from "../types.js";

const TIMEOUT_MS = 15_000;

export const writePlanSummaryHandler: ToolHandler = async (input, context) => {
  const parsed = WritePlanSummaryInputSchema.parse(input);
  const fail = (error: string): WritePlanSummaryOutput => ({ status: "failed", error });
  if (!context.sessionStore) return fail("SessionStorePort is not configured for WritePlanSummary.");
  const todos = await context.sessionStore.readTodos({ sessionID: context.sessionId });
  if (todos.length === 0) return fail("There is no plan in this session. Write a plan with TodoWrite and finish it first.");
  const open = todos.filter((todo) => todo.status !== "completed");
  if (open.length > 0) {
    return fail(`The plan is not done: ${open.length} of ${todos.length} step${todos.length === 1 ? "" : "s"} remain (${open.slice(0, 3).map((todo) => `"${todo.content}"`).join(", ")}${open.length > 3 ? ", …" : ""}). Finish them, then write the summary.`);
  }
  const checked = validatePlanSummary(parsed.summary, { stepCount: todos.length });
  if (!checked.ok) return fail(checked.error);
  return { status: "success", steps: todos.length, testingItems: checked.summary.testingItems.length, title: planSummaryTitle(checked.summary) } satisfies WritePlanSummaryOutput;
};

export function formatWritePlanSummaryModelContent(raw: unknown): ModelMessageContent {
  const parsed = WritePlanSummaryOutputSchema.safeParse(raw);
  if (!parsed.success) return "WritePlanSummary returned an invalid result.";
  const output = parsed.data;
  if (output.status === "failed") return `WritePlanSummary failed: ${output.error ?? "unknown error"}`;
  return `Recorded the plan summary (${output.steps} steps, ${output.testingItems} verification items). "Create pull request…" in the Git pane now uses it as the description; when you open a pull request yourself, pass it as the body.`;
}

export const writePlanSummaryToolEntry: ToolEntry = {
  capability: "Record the finished plan's summary as the pull request description",
  metadata: {
    name: PLAN_SUMMARY_TOOL_NAME,
    description:
      'When the whole plan (TodoWrite) is completed, call this once with a summary in exactly this form: "## Summary" (what and why), "## Changes" (what changed, as a list) and "## Testing" (a list with the verification of each plan step: the command or check and its result). ' +
      'The Git pane\'s "Create pull request…" uses it as the pull request description, and so should you if you open the pull request yourself. It fails while a step is not completed or a step has no verification item. It changes no file.',
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: TIMEOUT_MS,
    maxOutputBytes: 4_000,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: writePlanSummaryHandler,
  inputSchema: WritePlanSummaryInputJsonSchema,
  outputSchema: WritePlanSummaryOutputJsonSchema,
  runtimeInputSchema: WritePlanSummaryInputSchema,
  runtimeOutputSchema: WritePlanSummaryOutputSchema,
  formatModelContent: formatWritePlanSummaryModelContent,
  permission: {
    permission: "read",
    reason: "WritePlanSummary only checks the summary against the session's plan",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 4_000, maxModelBytes: 4_000, strategy: "truncate", preview: { maxBytes: 4_000, direction: "head" } },
  timeout: { kind: "timed", defaultMs: TIMEOUT_MS, maxMs: TIMEOUT_MS, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "WritePlanSummary was cancelled before it answered" },
  trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "summary" },
};
