import { ORVLET_ENGINE_TEMPLATE_ID } from "@orvlet/shared/orvlet-engine";
import {
  isRuntimeAttachmentEntry,
  systemReminderAttachmentEntry,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { resolveRuntimePromptProfile, type RuntimePromptProfileConfigCarrier } from "../helpers/prompt-profile.js";
import { isTurnUserEntry } from "./always-instructions.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";

const CALL = "If the request requires a tool, call it using <tool_call> followed by the tool JSON and </tool_call>. Wait for the result before answering. Never print the tool call as your answer.";
const FORMAT = "Follow the user's requested answer format. If only one value was requested and verified, your entire final answer is that value alone. Omit labels, sentences, citations and Markdown. If blocked or uncertain, say so.";

// This native envelope was verified with this engine and model pair only. Text mode has
// its own parser and instructions. Never treat assistant text as authority to run a tool.
export function withLocalReplyGuidance(
  runtime: RuntimePromptProfileConfigCarrier,
  state: Pick<RegularTurnLoopState, "model" | "input" | "outputSchema" | "automationId">,
  entries: readonly RuntimeMessageEntry[],
): readonly RuntimeMessageEntry[] {
  const { model } = state;
  if (
    model.providerId !== ORVLET_ENGINE_TEMPLATE_ID ||
    model.modelId !== "orvlet/Qwen3-1.7B-4bit" ||
    model.toolCalling !== "native" ||
    state.outputSchema ||
    state.automationId
  ) return entries;
  const profile = resolveRuntimePromptProfile(runtime, model);
  if (profile !== "compact" && profile !== "minimal") return entries;

  const index = entries.findLastIndex(isTurnUserEntry);
  const user = entries[index];
  if (!user || isRuntimeAttachmentEntry(user) || user.message.content !== state.input) return entries;
  const following = entries.slice(index + 1);
  if (following.some(e => !isRuntimeAttachmentEntry(e) && e.message.role === "tool" && e.message.isError)) {
    return entries;
  }

  // Reconstruct the same prefix for the next step without committing either reminder.
  const projected = [
    ...entries.slice(0, index + 1),
    systemReminderAttachmentEntry("local_reply_format", CALL),
    ...following,
  ];
  const last = following.at(-1);
  if (
    last && !isRuntimeAttachmentEntry(last) &&
    last.message.role === "tool" && last.message.toolName === "Read" && last.message.isError === false
  ) {
    projected.push(systemReminderAttachmentEntry("local_reply_format", FORMAT));
  }
  return projected;
}
