import {
  legacySyntheticRuntimeMetadata,
  systemReminderRuntimeMetadata,
  todoReminderRuntimeMetadata,
  isRuntimeAttachmentEntry,
  type RuntimeMessageEntry,
  type RuntimeMessageMetadata,
} from "../../agent/message-history.js";
import type {
  CollaborationMode,
  OutputStylePromptConfig,
  SyntheticUserMessageSource,
  TodoItem,
} from "../deps.js";
import { ASK_USER_QUESTION_TOOL_NAME, EXIT_PLAN_MODE_TOOL_NAME } from "@orvlet/contracts";
import { EXPLORE_AGENT_TYPE } from "../../subagent/explore.js";

const RUNTIME_MODE_REMINDER_CONFIG = Object.freeze({
  TURNS_BETWEEN_ATTACHMENTS: 5,
  FULL_REMINDER_EVERY_N_ATTACHMENTS: 5,
});

const planResearchAgentCount = 3;

function buildPlanWorkflow() {
  return `## Planning Process

### Step 1: Investigate the codebase
Build an accurate picture of the request by reading source files and clarifying ambiguities. Restrict subagent delegation in this step to the ${EXPLORE_AGENT_TYPE} type.

1. Inspect the relevant modules and look for existing helpers, contracts, and conventions to reuse instead of duplicating logic.
2. **Run up to ${planResearchAgentCount} ${EXPLORE_AGENT_TYPE} subagents concurrently** when needed:
   - Stick to 1 subagent for localized changes or when exact files are already known.
   - Split across 2\u2013${planResearchAgentCount} subagents only when the request spans distinct areas (for instance, one tracing core logic, another checking tests or UI wiring), giving each a focused brief.

### Step 2: Draft the design
Combine the findings from Step 1 with the user's requirements into an actionable implementation plan:
- Reference exact file paths and module boundaries.
- Balance key trade-offs for the task (clarity vs. performance for features, root cause vs. mitigation for bugs, minimal diff vs. structural cleanup for refactors).

### Step 3: Verify alignment
Re-read load-bearing files to check assumptions, confirm every requirement is covered, and call ${ASK_USER_QUESTION_TOOL_NAME} for any remaining decisions that need user input.

### Step 4: Submit with ${EXIT_PLAN_MODE_TOOL_NAME}
Once questions are resolved and the plan is ready, call ${EXIT_PLAN_MODE_TOOL_NAME} to hand the plan to the user for review.
End a planning turn only by calling ${ASK_USER_QUESTION_TOOL_NAME} (for open requirements or design choices) or ${EXIT_PLAN_MODE_TOOL_NAME} (for plan sign-off).

**Rule:** Never ask for plan approval in plain text or through ${ASK_USER_QUESTION_TOOL_NAME} (do not ask whether the plan looks good or whether to start); calling ${EXIT_PLAN_MODE_TOOL_NAME} is the sole way to request approval.`;
}

const PLAN_MODE_FULL_REMINDER = [
  "Plan mode is currently enabled. Do not edit files, alter configuration, create commits, or run any state-changing tools until the user approves your plan. This read-only restriction overrides earlier instructions.",
  buildPlanWorkflow(),
];

const PLAN_MODE_SPARSE_REMINDER = [
  `Plan mode remains active (read-only; follow the planning steps above). Finish your turn with ${ASK_USER_QUESTION_TOOL_NAME} for open questions or ${EXIT_PLAN_MODE_TOOL_NAME} to submit the plan\u2014never ask for plan approval in chat text or via ${ASK_USER_QUESTION_TOOL_NAME}.`,
];

const PLAN_MODE_EXIT_REMINDER = [
  "## Exited Plan Mode",
  "",
  `Plan mode has ended. Editing files, running tools, and applying changes are now permitted.`,
];

const TODO_REMINDER_CONFIG = Object.freeze({
  TURNS_SINCE_WRITE: 10,
  TURNS_BETWEEN_REMINDERS: 10,
});

interface TodoReminderTurnCounts {
  turnsSinceLastTodoWrite: number;
  turnsSinceLastReminder: number;
}

/** Told to the model on a scheduled run's prompt (specs/scheduled-tasks.md, "A scheduled run reads current state"). */
export const SCHEDULED_RUN_REMINDER_BODY =
  "This message is a scheduled run, delivered later than the earlier messages in this conversation. " +
  "Stored state may have changed since then (your AgentData values, files, other systems). " +
  "Read the current values with your tools before reporting them; do not repeat values from earlier messages or tool results.";

export function buildDateChangeReminderBody(_previousDate: string, currentDate: string): string {
  return `The date has changed. Today's date is now ${currentDate}. DO NOT mention this to the user explicitly because they are already aware.`;
}

export function runtimeMetadataForSyntheticUserMessageSource(
  source: SyntheticUserMessageSource,
): RuntimeMessageMetadata {
  if (
    source === "background_task" ||
    source === "subagent_message" ||
    source === "shared_context"
  ) {
    return legacySyntheticRuntimeMetadata();
  }
  if (source === "subagent") {
    return systemReminderRuntimeMetadata("queued_system_notification");
  }
  if (source === "todo_reminder") {
    return todoReminderRuntimeMetadata();
  }
  if (source === "goal_state_change") {
    return systemReminderRuntimeMetadata("goal_state_change");
  }
  if (source === "plugin_reference") {
    return systemReminderRuntimeMetadata("plugin_reference");
  }
  if (source === "composer_context") {
    return systemReminderRuntimeMetadata("composer_context");
  }
  if (source === "selection_side_chat") {
    return systemReminderRuntimeMetadata("selection_side_chat");
  }
  if (source === "goal-continuation" || source === "interruption_resume") {
    return systemReminderRuntimeMetadata("target_continuation");
  }
  return systemReminderRuntimeMetadata("rewind_notice");
}

function getTodoReminderTurnCounts(
  entries: readonly RuntimeMessageEntry[],
): TodoReminderTurnCounts {
  let assistantTurnsAfterCurrentEntry = 0;
  let turnsSinceLastTodoWrite: number | undefined;
  let turnsSinceLastReminder: number | undefined;

  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (turnsSinceLastReminder === undefined && entry.metadata?.source === "todo_reminder") {
      turnsSinceLastReminder = assistantTurnsAfterCurrentEntry;
    }
    if (turnsSinceLastTodoWrite !== undefined && turnsSinceLastReminder !== undefined) {
      break;
    }

    if (isRuntimeAttachmentEntry(entry)) continue;
    if (entry.message.role !== "assistant") continue;

    if (
      turnsSinceLastTodoWrite === undefined &&
      entry.message.toolCalls?.some((toolCall) => toolCall.name === "TodoWrite")
    ) {
      turnsSinceLastTodoWrite = assistantTurnsAfterCurrentEntry;
    }
    assistantTurnsAfterCurrentEntry++;
    if (turnsSinceLastTodoWrite !== undefined && turnsSinceLastReminder !== undefined) {
      break;
    }
  }

  return {
    turnsSinceLastReminder: turnsSinceLastReminder ?? assistantTurnsAfterCurrentEntry,
    turnsSinceLastTodoWrite: turnsSinceLastTodoWrite ?? assistantTurnsAfterCurrentEntry,
  };
}

export function shouldBuildTodoReminder(entries: readonly RuntimeMessageEntry[]): boolean {
  const counts = getTodoReminderTurnCounts(entries);
  return (
    counts.turnsSinceLastTodoWrite >= TODO_REMINDER_CONFIG.TURNS_SINCE_WRITE &&
    counts.turnsSinceLastReminder >= TODO_REMINDER_CONFIG.TURNS_BETWEEN_REMINDERS
  );
}

export function buildTodoReminderBody(todos: readonly TodoItem[]): string {
  const lines = [
    "No recent TodoWrite updates have been recorded. When tracking multi-step work, update your checklist with TodoWrite and prune any completed or outdated items. Ignore this notice if a checklist is unnecessary for the current request.",
  ];
  if (todos.length > 0) {
    const currentTodos = `[${formatTodoListForReminder(todos).join("\n")}]`;
    lines.push("", "Current todo items:", "", currentTodos);
  }
  return lines.join("\n");
}

export function buildRuntimeModeReminderBody(
  entries: readonly RuntimeMessageEntry[],
  mode: CollaborationMode,
  planEnabled = mode === "plan",
): string | null {
  if (!planEnabled) return null;

  const { foundRuntimeModeReminder, humanTurnsSinceReminder } =
    getRuntimeModeReminderTurnCount(entries);
  if (
    foundRuntimeModeReminder &&
    humanTurnsSinceReminder < RUNTIME_MODE_REMINDER_CONFIG.TURNS_BETWEEN_ATTACHMENTS
  ) {
    return null;
  }

  const nextReminderCount = countRuntimeModeReminders(entries) + 1;
  const reminderLines =
    nextReminderCount % RUNTIME_MODE_REMINDER_CONFIG.FULL_REMINDER_EVERY_N_ATTACHMENTS === 1
      ? PLAN_MODE_FULL_REMINDER
      : PLAN_MODE_SPARSE_REMINDER;
  return reminderLines.join("\n");
}

export function buildPlanModeExitReminderBody(): string {
  return PLAN_MODE_EXIT_REMINDER.join("\n");
}

export function buildRuntimeOutputStyleReminderBody(
  outputStyle: OutputStylePromptConfig | undefined,
): string | null {
  const activePrompt = outputStyle?.prompt.trim();
  if (!outputStyle || !activePrompt) {
    return null;
  }

  const base = `${outputStyle.name} output style is active. Remember to follow the specific guidelines for this style.`;
  const extra = outputStyle.reminder?.trim();
  return extra ? `${base}\n${extra}` : base;
}

function formatTodoListForReminder(todos: readonly TodoItem[]): string[] {
  return todos.map((todo, index) => `${index + 1}. [${todo.status}] ${todo.content}`);
}

function getRuntimeModeReminderTurnCount(entries: readonly RuntimeMessageEntry[]): {
  foundRuntimeModeReminder: boolean;
  humanTurnsSinceReminder: number;
} {
  let humanTurnsSinceReminder = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.metadata?.source === "runtime_mode") {
      return { foundRuntimeModeReminder: true, humanTurnsSinceReminder };
    }
    if (isRuntimeAttachmentEntry(entry)) continue;
    if (entry.message.role === "user" && entry.metadata?.source === "real_user") {
      humanTurnsSinceReminder++;
    }
  }
  return { foundRuntimeModeReminder: false, humanTurnsSinceReminder };
}

function countRuntimeModeReminders(entries: readonly RuntimeMessageEntry[]): number {
  return entries.reduce(
    (count, entry) => count + (entry.metadata?.source === "runtime_mode" ? 1 : 0),
    0,
  );
}
