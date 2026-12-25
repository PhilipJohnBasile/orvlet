import type { ToolResultDisplayPayload } from "@orvlet/contracts";
import { seededPlanStepsFromExitPlanResult } from "@orvlet/shared";
import type {
  SubagentRow,
  ToolCallDisplay,
  UserInputQuestionPayload,
} from "@orvlet/shared/orvlet-protocol-v4";

export function isAskUserQuestionToolName(value: string | undefined): boolean {
  return value === "AskUserQuestion";
}

/**
 * the core of tool display shortened to v4 The types of contracts that can be carried kind.
 *
 * This white list was originally written in each projection point, and was introduced to the
 * create_workflow display Time lost one of them, real-time projections lost the whole picture, and hydration The road is not filtered
 * So the desktop end only can be seen after recharge. after a term is collected, all projections are shared with the same list.
 */
export function toProtocolToolCallDisplay(
  display: ToolResultDisplayPayload | undefined,
): ToolCallDisplay | undefined {
  if (!display) return undefined;
  switch (display.kind) {
    case "node_repl_images":
    case "task_output":
    case "respond_to_coordinator":
    case "mcp_tool":
    case "create_workflow":
    // Five working flow tools display kind — shared side of toolCallDisplaySchema has been synchronized
    // Members, here after release UI can be row.display Structured loading.
    case "get_workflow_run":
    case "list_workflow_runs":
    case "eval_workflow_snippet":
    case "saved_workflow_list":
    case "list_models":
    // ResumeWorkflowRun The Recovery Card.
    case "resume_workflow_run":
      return display;
    default:
      return undefined;
  }
}

export function stringifyToolInput(input: unknown): string {
  try {
    return JSON.stringify(input ?? {}) ?? "{}";
  } catch {
    return "{}";
  }
}

export function isExitPlanModeToolName(value: string | undefined): boolean {
  return value === "ExitPlanMode";
}

/**
 * An approved plan's steps seeded as the todo list (specs/plan-approval.md): the plan state starts
 * with them, all pending, exactly like a TodoWrite result; later TodoWrite results tick them.
 */
export function seededExitPlanSteps(toolName: string, content: string) {
  if (!isExitPlanModeToolName(toolName)) return null;
  const steps = seededPlanStepsFromExitPlanResult(content);
  return steps
    ? steps.map((title) => ({ id: title, title, status: "pending" as const }))
    : null;
}

export function createExitPlanModeApprovalQuestion(reason: string): UserInputQuestionPayload {
  return {
    question: reason,
    header: "Plan",
    options: [
      {
        value: "approve",
        label: "Approve",
        description: "Exit plan mode and start implementation.",
      },
      {
        value: "implement_fresh_context",
        label: "Approve and implement in a fresh context",
        description: "Approve the plan and start a new task that carries only the plan.",
      },
    ],
  };
}

export function readAskUserQuestionPayloadQuestions(input: unknown): UserInputQuestionPayload[] {
  const rawQuestions = readRawAskUserQuestions(input);
  return rawQuestions
    .map(normalizeAskUserQuestionPayloadQuestion)
    .filter((question): question is UserInputQuestionPayload => question !== null);
}

export function readRawAskUserQuestions(input: unknown): unknown[] {
  if (!isPlainRecord(input)) {
    return [];
  }
  if (Array.isArray(input.questions)) {
    return input.questions;
  }
  return typeof input.question === "string" && Array.isArray(input.options) ? [input] : [];
}

export function normalizeAskUserQuestionPayloadQuestion(value: unknown): UserInputQuestionPayload | null {
  if (!isPlainRecord(value)) {
    return null;
  }
  const question = nonEmptyString(value.question);
  const header = nonEmptyString(value.header) ?? question;
  const rawOptions = Array.isArray(value.options) ? value.options : [];
  const options = rawOptions
    .map(normalizeAskUserQuestionPayloadOption)
    .filter((option): option is UserInputQuestionPayload["options"][number] => option !== null);
  if (!question || !header || options.length === 0) {
    return null;
  }
  return {
    question,
    header,
    options,
    ...(value.multiSelect === true ? { multiSelect: true } : {}),
  };
}

export function normalizeAskUserQuestionPayloadOption(
  value: unknown,
): UserInputQuestionPayload["options"][number] | null {
  if (!isPlainRecord(value)) {
    return null;
  }
  const label = nonEmptyString(value.label) ?? nonEmptyString(value.value);
  const optionValue = nonEmptyString(value.value) ?? label;
  if (!label || !optionValue) {
    return null;
  }
  return {
    value: optionValue,
    label,
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    ...(typeof value.preview === "string" ? { preview: value.preview } : {}),
  };
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A stopped subagent no longer waits for memory (specs/local-model-agent-aids.md). */
export function withoutMemoryWait(row: SubagentRow): SubagentRow {
  if (row.memoryWait === undefined && row.slotWait === undefined) return row;
  const { memoryWait: _memoryWait, slotWait: _slotWait, ...rest } = row;
  return rest;
}
