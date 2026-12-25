import type { MessageSemantics, MessageVisibility, SyntheticUserMessageSource } from "../deps.js";
import { runtimeMetadataForSyntheticUserMessageSource } from "../helpers/index.js";

export function buildSyntheticUserNoticePartMetadata(
  source: SyntheticUserMessageSource,
  visibility: MessageVisibility,
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return {
    ...metadata,
    runtimeMessage:
      metadata?.runtimeMessage ?? runtimeMetadataForSyntheticUserMessageSource(source),
    source,
    visibility,
  };
}

export function buildSyntheticUserNoticeMessageMetadata(
  source: SyntheticUserMessageSource,
  visibility: MessageVisibility,
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const next = { ...metadata };
  delete next.runtimeMessage;
  return {
    ...next,
    source,
    visibility,
  };
}

export function buildSyntheticUserNoticeSemantics(
  source: SyntheticUserMessageSource,
  visibility: MessageVisibility,
): MessageSemantics {
  if (source === "shared_context") {
    return {
      origin: "import",
      kind: "shared_context",
      source,
      uiVisibility: "hidden",
      providerVisibility: "visible",
      transcriptVisibility: "visible",
    };
  }
  const providerVisible = visibility === "model-only";
  return {
    origin: "agent_runtime",
    kind: syntheticUserNoticeKind(source),
    source,
    uiVisibility: providerVisible ? "hidden" : "visible",
    providerVisibility: providerVisible ? "visible" : "hidden",
    // provider-visible of user-role runtime context Not the user transcript.
    // fork/goal/background Wait synthetic notice If it is marked transcript visible,
    // v4 hydration They are misconducted as real users turn.
    transcriptVisibility: providerVisible ? "hidden" : "visible",
  };
}

function syntheticUserNoticeKind(source: SyntheticUserMessageSource): MessageSemantics["kind"] {
  switch (source) {
    case "background_task":
      return "background_notification";
    case "fork":
      return "fork_notice";
    // goal_state_change is trajectory The new branch runtime The source ( target.ts Notification of changes to the objective,
    // and goal-continuation The Companion system reminder the word.
    case "goal_state_change":
      return "system_reminder";
    case "goal-continuation":
      return "system_reminder";
    case "plugin_reference":
      return "system_reminder";
    case "composer_context":
      return "system_reminder";
    case "rewind":
      return "rewind_notice";
    case "selection_side_chat":
      return "system_reminder";
    case "subagent":
      return "subagent_notification";
    case "subagent_message":
      // child -> parent of model-only runtime carrier,
      // If there is no synchronization of poverty, there will be permanent news kind=undefined, Cold recovery cannot maintain a literal equal price.
      return "subagent_notification";
    case "todo_reminder":
      return "todo_reminder";
    // The direct start wheel does not go this synthetic-notice The road (that is necessary) origin=real_user, kind=user_prompt,
    // by message-persistence This is the same list for the poor only kind.
    case "workflow_launch":
      return "user_prompt";
    case "shared_context":
      return "shared_context";
    // Resume after an interrupted turn (specs/interrupted-turns.md).
    case "interruption_resume":
      return "system_reminder";
  }
}
