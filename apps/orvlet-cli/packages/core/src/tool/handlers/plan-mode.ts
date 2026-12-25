// ============================================================
// Plan Mode Tool Handlers
// ============================================================

import {
  CoreErrorType,
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  PLAN_APPROVAL_MAX_COMMENTS,
  PlanApprovalCommentSchema,
  formatPlanApprovalComments,
  EnterPlanModeInputJsonSchema,
  EnterPlanModeInputSchema,
  EnterPlanModeOutputJsonSchema,
  EnterPlanModeOutputSchema,
  ExitPlanModeInputJsonSchema,
  ExitPlanModeInputSchema,
  ExitPlanModeOutputJsonSchema,
  ExitPlanModeOutputSchema,
  createCoreError,
  isFileSystemPortError,
  type EnterPlanModeOutput,
  type ExitPlanModeInput,
  type ExitPlanModeOutput,
  type TodoItem,
  type ToolPermissionSpec,
} from "@orvlet/contracts";
import { PLAN_STEPS_SEEDED_PHRASE, extractPlanSteps } from "@orvlet/shared";
import type { ToolEntry, ToolExecutionContext, ToolHandler } from "../types.js";
import { writeApprovedPlanFile } from "../../runtime/helpers/plan-file-continuity.js";
import {
  ENTER_PLAN_MODE_PROVIDER_DESCRIPTION,
  createEnterPlanModeProviderDescription,
  EXIT_PLAN_MODE_MODEL_INSTRUCTIONS,
} from "./plan-mode-prompts.js";

const MAX_PLAN_MODE_MODEL_BYTES = 100_000;

const EXIT_PLAN_MODE_DESCRIPTION = EXIT_PLAN_MODE_MODEL_INSTRUCTIONS[0];

const enterPlanModeHandler: ToolHandler = async (input, context) => {
  EnterPlanModeInputSchema.parse(input);
  assertSessionModePort(context, ENTER_PLAN_MODE_TOOL_NAME);

  const transition = await context.sessionModePort.enterPlanMode({
    toolCallId: context.toolCallId,
    traceContext: {
      traceId: context.traceId,
      spanId: context.spanId,
      parentSpanId: context.parentSpanId,
      turnId: context.turnId,
    },
  });

  return {
    message:
      "Plan mode is now active; inspect the repository and design the implementation before making edits.",
    mode: transition.mode,
    previousMode: transition.previousMode,
    planEnabled: transition.planEnabled,
    previousPlanEnabled: transition.previousPlanEnabled,
  } satisfies EnterPlanModeOutput;
};

const exitPlanModeHandler: ToolHandler = async (input, context) => {
  const parsed = ExitPlanModeInputSchema.parse(input) as ExitPlanModeInput;
  assertSessionModePort(context, EXIT_PLAN_MODE_TOOL_NAME);

  if (
    !(context.sessionModePort.isPlanEnabled?.() ?? context.sessionModePort.getMode() === "plan")
  ) {
    throw createCoreError(
      CoreErrorType.InvalidStateTransition,
      "You are not in plan mode. This tool is only for exiting plan mode after writing a plan. If your plan was already approved, continue with implementation.",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: EXIT_PLAN_MODE_TOOL_NAME,
        },
        recoverable: true,
      },
    );
  }

  await persistApprovedPlanFileBeforeExitPlanMode({
    context,
    plan: parsed.plan,
  });

  const transition = await context.sessionModePort.exitPlanMode({
    toolCallId: context.toolCallId,
    traceContext: {
      traceId: context.traceId,
      spanId: context.spanId,
      parentSpanId: context.parentSpanId,
      turnId: context.turnId,
    },
  });

  // Set by the plan approval broker when the user approved with block comments (specs/plan-approval.md).
  const approvalComments = PlanApprovalCommentSchema.array()
    .max(PLAN_APPROVAL_MAX_COMMENTS)
    .safeParse((input as { approvalComments?: unknown }).approvalComments);
  const planEditedByUser = (input as { planEditedByUser?: unknown }).planEditedByUser === true;
  // Set by the plan approval broker when the user typed a note with the approval.
  const rawApprovalNote = (input as { approvalNote?: unknown }).approvalNote;
  const approvalNote =
    typeof rawApprovalNote === "string" && rawApprovalNote.trim() ? rawApprovalNote.trim().slice(0, 500) : undefined;
  // Set only by the broker when the user chose a fresh context: a new task will carry the plan.
  const implementInFreshContext = (input as { implementInFreshContext?: unknown }).implementInFreshContext === true;
  // Execution follows the plan: its steps become the task's todo list (specs/plan-approval.md); a
  // fresh task seeds its own list from the plan, so this task's list stays as it is.
  const todos = implementInFreshContext ? [] : await seedTodosFromPlanSteps(context, parsed.plan);

  return {
    allowedPrompts: parsed.allowedPrompts,
    ...(approvalComments.success && approvalComments.data.length > 0
      ? { approvalComments: approvalComments.data }
      : {}),
    ...(planEditedByUser ? { planEditedByUser: true } : {}),
    ...(approvalNote ? { approvalNote } : {}),
    ...(implementInFreshContext ? { implementInFreshContext: true } : {}),
    ...(todos.length > 0 ? { todos } : {}),
    approved: true,
    planEnabled: transition.planEnabled,
    previousPlanEnabled: transition.previousPlanEnabled,
    mode: transition.mode,
    plan: parsed.plan,
    previousMode: transition.previousMode,
  } satisfies ExitPlanModeOutput;
};

export const enterPlanModeToolEntry: ToolEntry = {
  capability: "Enter read-only planning mode before implementation",
  requiresUserInteraction: false,
  metadata: {
    name: ENTER_PLAN_MODE_TOOL_NAME,
    description: ENTER_PLAN_MODE_PROVIDER_DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    requiresUserInteraction: false,
    timeoutMs: 30000,
    maxOutputBytes: MAX_PLAN_MODE_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: enterPlanModeHandler,
  formatModelContent: formatEnterPlanModeModelContent,
  inputSchema: EnterPlanModeInputJsonSchema,
  outputSchema: EnterPlanModeOutputJsonSchema,
  runtimeInputSchema: EnterPlanModeInputSchema,
  runtimeOutputSchema: EnterPlanModeOutputSchema,
  permission: planModePermission("plan.enter", "EnterPlanMode changes session mode to plan", false),
  resultBudget: planModeResultBudget(),
  timeout: planModeTimeout(),
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "EnterPlanMode was cancelled before plan mode was entered",
  },
  trace: planModeTracePolicy(),
};

export function createEnterPlanModeToolEntry(
  options: {
    embeddedSearchEnabled?: boolean;
  } = {},
): ToolEntry {
  return {
    ...enterPlanModeToolEntry,
    metadata: {
      ...enterPlanModeToolEntry.metadata,
      description: createEnterPlanModeProviderDescription(options),
    },
  };
}

export const exitPlanModeToolEntry: ToolEntry = {
  capability: "Request user approval for the plan and exit planning mode before coding",
  requiresUserInteraction: true,
  metadata: {
    name: EXIT_PLAN_MODE_TOOL_NAME,
    description: EXIT_PLAN_MODE_DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    requiresUserInteraction: true,
    timeoutMs: 30000,
    maxOutputBytes: MAX_PLAN_MODE_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: true,
  },
  handler: exitPlanModeHandler,
  formatModelContent: formatExitPlanModeModelContent,
  inputSchema: ExitPlanModeInputJsonSchema,
  outputSchema: ExitPlanModeOutputJsonSchema,
  runtimeInputSchema: ExitPlanModeInputSchema,
  runtimeOutputSchema: ExitPlanModeOutputSchema,
  permission: planModePermission(
    "plan.exit",
    "ExitPlanMode changes session mode after user plan approval",
  ),
  resultBudget: planModeResultBudget(),
  timeout: planModeTimeout(),
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "ExitPlanMode was cancelled before plan mode was exited",
  },
  trace: planModeTracePolicy(),
};

function assertSessionModePort(
  context: ToolExecutionContext,
  toolName: typeof ENTER_PLAN_MODE_TOOL_NAME | typeof EXIT_PLAN_MODE_TOOL_NAME,
): asserts context is ToolExecutionContext & {
  sessionModePort: NonNullable<ToolExecutionContext["sessionModePort"]>;
} {
  if (context.sessionModePort) return;

  throw createCoreError(
    CoreErrorType.ConfigurationError,
    `SessionModePort is not configured for ${toolName}`,
    {
      context: {
        toolCallId: context.toolCallId,
        toolName,
      },
      recoverable: false,
    },
  );
}

async function persistApprovedPlanFileBeforeExitPlanMode(input: {
  context: ToolExecutionContext;
  plan: string;
}): Promise<void> {
  const { context } = input;
  if (!context.fileSystemPort) return;

  try {
    await writeApprovedPlanFile({
      abortSignal: context.abortSignal,
      fileSystemPort: context.fileSystemPort,
      plan: input.plan,
      sessionId: context.sessionId,
      traceContext: createPlanModeToolTraceContext(context),
      workspaceRoot: context.workspaceRoot,
    });
  } catch (error) {
    if (isPlanFilePersistenceCancellation(error, context.abortSignal)) {
      throw createCoreError(
        CoreErrorType.ToolCancelled,
        "ExitPlanMode was cancelled before plan mode was exited",
        {
          cause: error instanceof Error ? error : undefined,
          context: {
            toolCallId: context.toolCallId,
            toolName: EXIT_PLAN_MODE_TOOL_NAME,
          },
          recoverable: true,
        },
      );
    }
  }
}

function createPlanModeToolTraceContext(context: ToolExecutionContext) {
  return {
    traceId: context.traceId,
    spanId: context.spanId,
    parentSpanId: context.parentSpanId,
    turnId: context.turnId,
  };
}

function isPlanFilePersistenceCancellation(error: unknown, abortSignal: AbortSignal): boolean {
  return abortSignal.aborted || (isFileSystemPortError(error) && error.code === "cancelled");
}

function formatEnterPlanModeModelContent(output: unknown): string {
  const result = output as EnterPlanModeOutput;
  return `${result.message}

While in plan mode:
1. Inspect relevant files and existing architecture in the workspace
2. Evaluate candidate designs and trade-offs
3. Clarify open decisions with AskUserQuestion if needed
4. Draft a concrete implementation checklist
5. Call ExitPlanMode to hand the finished plan to the user for approval

Keep this phase strictly read-only—do not edit or create files until the plan is approved.`;
}

/** Replaces the task's todo list with the approved plan's steps; nothing when it has none. */
async function seedTodosFromPlanSteps(context: ToolExecutionContext, plan: string): Promise<TodoItem[]> {
  const steps = extractPlanSteps(plan);
  if (steps.length === 0 || !context.sessionStore) return [];
  const todos: TodoItem[] = steps.map((content) => ({ content, status: "pending", priority: "medium" }));
  try {
    await context.sessionStore.updateTodos({ sessionID: context.sessionId, todos });
    return todos;
  } catch {
    // The plan is approved either way; without a stored list the model keeps its own TodoWrite.
    return [];
  }
}

function formatExitPlanModeModelContent(output: unknown): string {
  const result = output as ExitPlanModeOutput;
  const plan = result.plan?.trim();
  if (!plan) {
    return "User has approved exiting plan mode. You can now proceed.";
  }

  if (result.implementInFreshContext) {
    return "User has approved your plan and chose to implement it in a fresh context. A new task that carries only the approved plan is starting now. Do not implement the plan in this task and do not edit files; answer with one short sentence confirming the handoff.";
  }
  const comments = formatPlanApprovalComments(result.approvalComments);
  const steps = result.todos?.length
    ? `\n\nThe approved plan's ${result.todos.length} ${PLAN_STEPS_SEEDED_PHRASE}. Work through them in order: mark a step in_progress with TodoWrite when you start it and completed when it is done. Keep the step texts.`
    : " Start with updating your todo list if applicable.";
  return `User has approved your plan. You can now start coding.${steps}${
    result.planEditedByUser ? "\n\nThe user edited the plan before approving it. Follow this version." : ""
  }${
    result.approvalNote ? `\n\nThe user approved with this note: ${result.approvalNote}` : ""
  }${
    comments
      ? `\n\nThe user approved with these comments on parts of the plan. Take them into account while implementing:\n${comments}`
      : ""
  }

## Approved Plan:
${plan}`;
}

function planModePermission(
  permission: string,
  reason: string,
  needsApproval = true,
): ToolPermissionSpec {
  return {
    permission,
    reason,
    riskLevel: "low" as const,
    sideEffectScope: "session" as const,
    needsApproval,
    patternSources: ["toolName", "input"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk" as const,
  };
}

function planModeResultBudget() {
  return {
    maxInlineBytes: MAX_PLAN_MODE_MODEL_BYTES,
    maxModelBytes: MAX_PLAN_MODE_MODEL_BYTES,
    strategy: "truncate" as const,
    preview: {
      maxBytes: MAX_PLAN_MODE_MODEL_BYTES,
      direction: "head" as const,
    },
  };
}

function planModeTimeout() {
  return {
    defaultMs: 30000,
    maxMs: 30000,
    allowCallOverride: false,
  };
}

function planModeTracePolicy() {
  return {
    required: true as const,
    propagateToAdapters: false,
    recordInput: "summary" as const,
    recordOutput: "summary" as const,
  };
}
