type SystemReminderDeliveryChannel =
  | "request_prefix"
  | "current_turn"
  | "tool_result"
  | "history_continuity"
  | "mid_turn_event"
  | "real_user";

type SystemReminderLifecycle =
  | "request_prefix"
  | "per_current_turn"
  | "runtime_local"
  | "tool_result"
  | "resume_history"
  | "mid_turn_event"
  | "real_user";

type SystemReminderProviderVisibility = "provider_visible" | "provider_hidden";

export const SYSTEM_REMINDER_PREFIX_SOURCES = ["context_prefix", "skills_listing"] as const;

export const SYSTEM_REMINDER_PERSISTED_SOURCES = [
  "todo_reminder",
  "task_status",
  "tool_result_warning",
  "resume_referenced_session_context",
  "plan_file_reference",
  "resume_goal_state",
  "goal_state_change",
  "plugin_reference",
  "composer_context",
  "target_continuation",
  "goal_completion_verification",
  "rewind_notice",
  "conversation_fork",
  "selection_side_chat",
  "queued_system_notification",
  "shell_environment_change",
  "working_folder_change",
  "scoped_rule",
  "nested_agents_md",
  "design_outline",
  "design_deviation",
  // A plugin's keyed instruction change, appended once at the step boundary
  // (specs/plugin-keyed-instructions.md).
  "plugin_instructions",
] as const;

export const SYSTEM_REMINDER_PER_REQUEST_SOURCES = [
  "project_interview",
  "incoming_message",
  "hook_context",
  "runtime_mode",
  "plan_mode_exit",
  "output_style",
  "always_instructions",
  "date_change",
  "scheduled_run",
  "referenced_session_context",
  "relevant_memory",
  "model_anomaly",
  "stream_rule",
  "loop_monitor",
  "tool_reflection",
  "tool_step_limit",
  "ecloop_completion_check",
  "prompt_attachment",
  "diagnostics",
  "capability_selection",
  "review_feedback",
  "feedback_report_offer",
  "post_compact_skills",
  "request_reanchor",
  "local_reply_format",
  "structured_output",
] as const;

export type SystemReminderPrefixSource = (typeof SYSTEM_REMINDER_PREFIX_SOURCES)[number];
export type SystemReminderPersistedSource = (typeof SYSTEM_REMINDER_PERSISTED_SOURCES)[number];
export type SystemReminderPerRequestSource = (typeof SYSTEM_REMINDER_PER_REQUEST_SOURCES)[number];

export type SystemReminderSource =
  | SystemReminderPrefixSource
  | SystemReminderPersistedSource
  | SystemReminderPerRequestSource;

interface SystemReminderSourceDescriptor {
  source: SystemReminderSource;
  channel: SystemReminderDeliveryChannel;
  lifecycle: SystemReminderLifecycle;
  isMeta: boolean;
  providerVisibility: SystemReminderProviderVisibility;
  evidenceLabel: string;
}

type DescriptorShape = Omit<SystemReminderSourceDescriptor, "source">;

const SYSTEM_REMINDER_TAG_PATTERN = /<\/?system-reminder\b/i;
const SYSTEM_REMINDER_NESTED_TAG_PATTERN = /<\/?system-reminder\b/gi;
const SYSTEM_REMINDER_TRAILING_NEWLINE_SOURCES = new Set<SystemReminderSource>(["context_prefix"]);
const NON_MID_CONVERSATION_SYSTEM_SOURCES = new Set<SystemReminderSource>([
  "context_prefix",
  "resume_referenced_session_context",
  // The boundaries of the Fork supporting dialogue must be placed before the new issue; after the MCS issue is transferred, the following order will change.
  "conversation_fork",
  "selection_side_chat",
  "plan_file_reference",
  "target_continuation",
  "tool_result_warning",
  "goal_completion_verification",
  // The engine template expects this native call guidance in a user-role reminder.
  "local_reply_format",
]);

const SYSTEM_REMINDER_DESCRIPTORS: Record<SystemReminderSource, DescriptorShape> = {
  incoming_message: descriptor("mid_turn_event", "mid_turn_event", true, "sr.incoming_message"),
  context_prefix: descriptor("request_prefix", "request_prefix", true, "sr.context_prefix"),
  skills_listing: descriptor("request_prefix", "request_prefix", true, "sr.skills_listing"),
  hook_context: descriptor("current_turn", "per_current_turn", true, "sr.hook_context"),
  // Advisor review concerns and self-critique violations (specs/model-routing-and-review-loops.md),
  // added to the history like Stop hook context.
  review_feedback: descriptor("current_turn", "per_current_turn", true, "sr.review_feedback"),
  feedback_report_offer: descriptor("current_turn", "per_current_turn", true, "sr.feedback_report_offer"),
  // Loaded skill bodies restored after a compaction (specs/skill-reattach-after-compaction.md); never stored.
  post_compact_skills: descriptor("current_turn", "per_current_turn", true, "sr.post_compact_skills"),
  // The original request re-inserted after a long tool trajectory (specs/agent-loop-reanchor.md).
  // Appended to the current request only; never stored in the conversation history.
  request_reanchor: descriptor("current_turn", "per_current_turn", true, "sr.request_reanchor"),
  local_reply_format: descriptor("current_turn", "per_current_turn", true, "sr.local_reply_format"),
  runtime_mode: descriptor("current_turn", "per_current_turn", true, "sr.runtime_mode"),
  plan_mode_exit: descriptor("current_turn", "runtime_local", true, "sr.plan_mode_exit"),
  output_style: descriptor("current_turn", "per_current_turn", true, "sr.output_style"),
  structured_output: descriptor("current_turn", "per_current_turn", true, "sr.structured_output"),
  // A stream rule's correction for the rest of the turn (specs/stream-rules.md).
  stream_rule: descriptor("current_turn", "per_current_turn", true, "sr.stream_rule"),
  // The loop monitor's reminder after it stopped a repeating step (specs/loop-monitor.md).
  loop_monitor: descriptor("current_turn", "per_current_turn", true, "sr.loop_monitor"),
  tool_reflection: descriptor("current_turn", "per_current_turn", true, "sr.tool_reflection"),
  // A profile's tool-step bound was reached; the last step reports without tools (specs/dots.md).
  tool_step_limit: descriptor("current_turn", "per_current_turn", true, "sr.tool_step_limit"),
  // Opt-in ECLoop unverified completion-claim check (specs/evidence-conditioned-execution.md).
  ecloop_completion_check: descriptor("current_turn", "per_current_turn", true, "sr.ecloop_completion_check"),
  // Instructions applied every turn (specs/personalization.md): added to every model request of a
  // user turn, never stored in the history.
  always_instructions: descriptor(
    "current_turn",
    "per_current_turn",
    true,
    "sr.always_instructions",
  ),
  date_change: descriptor("current_turn", "runtime_local", true, "sr.date_change"),
  // A scheduled (automation) run's prompt: earlier results in the history may be stale
  // (specs/scheduled-tasks.md, "A scheduled run reads current state").
  scheduled_run: descriptor("current_turn", "runtime_local", true, "sr.scheduled_run"),
  // Tools and skills selected for the turn's request (specs/provider-neutral-models.md); never stored.
  capability_selection: descriptor(
    "current_turn",
    "per_current_turn",
    true,
    "sr.capability_selection",
  ),
  referenced_session_context: descriptor(
    "current_turn",
    "per_current_turn",
    true,
    "sr.referenced_session_context",
  ),
  // Project memories recalled automatically for the user's message, added once before it
  // (specs/memory-auto-recall.md). Appended only; never persisted or rebuilt.
  relevant_memory: descriptor("current_turn", "per_current_turn", true, "sr.relevant_memory"),
  // Plugin conversation reference: generated when the wheel is produced.
  // model-only synthetic notices are fixed and only appended afterwards, never rewritten; cold recovery rebuilds from the original text to keep the cache pre-sign.
  plugin_reference: descriptor("current_turn", "per_current_turn", true, "sr.plugin_reference"),
  // Output of composer references, attached once at turn start (specs/composer-context-references.md).
  composer_context: descriptor("current_turn", "per_current_turn", true, "sr.composer_context"),
  todo_reminder: descriptor("current_turn", "per_current_turn", true, "sr.todo_reminder"),
  task_status: descriptor("mid_turn_event", "mid_turn_event", true, "sr.task_status"),
  // Only used to read the content of the union warning in Read Wait tool results, not persisted as a synthetic user notice.
  tool_result_warning: descriptor("tool_result", "tool_result", true, "sr.tool_result_warning"),
  resume_referenced_session_context: descriptor(
    "history_continuity",
    "resume_history",
    true,
    "sr.resume_referenced_session_context",
  ),
  plan_file_reference: descriptor(
    "history_continuity",
    "resume_history",
    true,
    "sr.plan_file_reference",
  ),
  resume_goal_state: descriptor(
    "history_continuity",
    "resume_history",
    true,
    "sr.resume_goal_state",
  ),
  goal_state_change: descriptor("mid_turn_event", "mid_turn_event", true, "sr.goal_state_change"),
  target_continuation: descriptor("real_user", "real_user", false, "sr.target_continuation"),
  goal_completion_verification: descriptor(
    "tool_result",
    "tool_result",
    true,
    "sr.goal_completion_verification",
  ),
  model_anomaly: descriptor("mid_turn_event", "mid_turn_event", true, "sr.model_anomaly"),
  rewind_notice: descriptor("history_continuity", "resume_history", true, "sr.rewind_notice"),
  conversation_fork: descriptor(
    "history_continuity",
    "resume_history",
    true,
    "sr.conversation_fork",
  ),
  selection_side_chat: descriptor(
    "history_continuity",
    "resume_history",
    true,
    "sr.selection_side_chat",
  ),
  prompt_attachment: descriptor("current_turn", "per_current_turn", true, "sr.prompt_attachment"),
  queued_system_notification: descriptor(
    "mid_turn_event",
    "mid_turn_event",
    true,
    "sr.queued_system_notification",
  ),
  shell_environment_change: descriptor(
    "mid_turn_event",
    "mid_turn_event",
    true,
    "sr.shell_environment_change",
  ),
  diagnostics: descriptor("mid_turn_event", "mid_turn_event", true, "sr.diagnostics"),
  // `/cd` moved the task's working folder (specs/core-slash-commands.md, "Working folder").
  working_folder_change: descriptor(
    "mid_turn_event",
    "mid_turn_event",
    true,
    "sr.working_folder_change",
  ),
  // A rule inherited from another agent tool, attached after a tool touched a matching file
  // (specs/config-inheritance.md, "Scoped rules"). Appended only; never rewrites the prefix.
  scoped_rule: descriptor("mid_turn_event", "mid_turn_event", true, "sr.scoped_rule"),
  // A subfolder's AGENTS.md, attached once after a tool touched a file under it
  // (specs/project-knowledge.md, "Nested AGENTS.md files"). Appended only; never rewrites the prefix.
  nested_agents_md: descriptor("mid_turn_event", "mid_turn_event", true, "sr.nested_agents_md"),
  // The user's locked design outline and the deviations found in the agent's file changes
  // (specs/design-first-mode.md). Appended only; never rewrites the prefix.
  project_interview: descriptor("current_turn", "per_current_turn", true, "sr.project_interview"),
  design_outline: descriptor("mid_turn_event", "mid_turn_event", true, "sr.design_outline"),
  design_deviation: descriptor("mid_turn_event", "mid_turn_event", true, "sr.design_deviation"),
  // Appended once after the latest tool result or user message; never rewrites earlier text.
  plugin_instructions: descriptor("mid_turn_event", "mid_turn_event", true, "sr.plugin_instructions"),
};

export const SYSTEM_REMINDER_SOURCES = Object.freeze([
  ...SYSTEM_REMINDER_PREFIX_SOURCES,
  ...SYSTEM_REMINDER_PERSISTED_SOURCES,
  ...SYSTEM_REMINDER_PER_REQUEST_SOURCES,
]);

const MID_CONVERSATION_SYSTEM_SOURCES = new Set<SystemReminderSource>(
  SYSTEM_REMINDER_SOURCES.filter((source) => !NON_MID_CONVERSATION_SYSTEM_SOURCES.has(source)),
);

export function getSystemReminderDescriptor(
  source: SystemReminderSource,
): SystemReminderSourceDescriptor {
  const descriptor = SYSTEM_REMINDER_DESCRIPTORS[source];
  return {
    source,
    ...descriptor,
  };
}

export function isMidConversationSystemSource(source: SystemReminderSource): boolean {
  return MID_CONVERSATION_SYSTEM_SOURCES.has(source);
}

export function wrapSystemReminderForSource(
  source: SystemReminderSource,
  body: string | readonly string[],
): string {
  const sourceDescriptor = getSystemReminderDescriptor(source);
  if (sourceDescriptor.providerVisibility !== "provider_visible") {
    throw new Error(`System reminder source ${source} is not provider-visible`);
  }
  const wrapped = wrapSystemReminder(sanitizeSystemReminderBody(body));

  return SYSTEM_REMINDER_TRAILING_NEWLINE_SOURCES.has(source) ? `${wrapped}\n` : wrapped;
}

export function wrapSystemReminder(body: string | readonly string[]): string {
  const content = typeof body === "string" ? body : body.join("\n");
  if (content.length === 0) {
    throw new Error("System reminder body cannot be empty");
  }
  if (SYSTEM_REMINDER_TAG_PATTERN.test(content)) {
    throw new Error("System reminder body must not include nested system-reminder tags");
  }
  return ["<system-reminder>", content, "</system-reminder>"].join("\n");
}

export function sanitizeSystemReminderBody(body: string | readonly string[]): string {
  return escapeNestedSystemReminderTags(body);
}

function descriptor(
  channel: SystemReminderDeliveryChannel,
  lifecycle: SystemReminderLifecycle,
  isMeta: boolean,
  evidenceLabel: string,
): DescriptorShape {
  return {
    channel,
    lifecycle,
    isMeta,
    providerVisibility: "provider_visible",
    evidenceLabel,
  };
}

function escapeNestedSystemReminderTags(body: string | readonly string[]): string {
  const content = typeof body === "string" ? body : body.join("\n");
  // and wrapper Rules of refusal consistent, containing space/The small-size variants are closed and start only <.
  return content.replace(SYSTEM_REMINDER_NESTED_TAG_PATTERN, (tag) => `&lt;${tag.slice(1)}`);
}
