// Instructions applied every turn (specs/personalization.md, "Instructions applied every turn"). The
// text is read once at the start of a user turn. An `always_instructions` system reminder is added to
// the turn's history append-only (specs/anthropic-5x-compatibility.md, "Per-turn reminders"): at the
// first turn, when the text changed, when the last copy is gone, and every few user turns otherwise.
// It was once sent with each request and dropped afterwards, which changed the history in front of
// every earlier reply and so invalidated prompt caches and replayed thinking on every turn.
import {
  isRuntimeAttachmentEntry,
  systemReminderAttachmentEntry,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { isPresentedInput } from "../helpers/provider-entry-origins.js";
import type { AgentRuntimeInternal } from "../internal.js";

/** The reminder body for this turn, or undefined (no port, a child runtime, no text or a read error). */
export async function readTurnAlwaysInstructions(runtime: AgentRuntimeInternal): Promise<string | undefined> {
  const port = runtime.alwaysInstructionsPort;
  if (!port) return undefined;
  // Subagents and workflow actors have their own prompts and never receive it.
  if (runtime.config.subagentContext || runtime.config.workflowActor) return undefined;
  const workspaceRoot = runtime.config.workspacePath ?? runtime.config.workingDirectory;
  if (!workspaceRoot) return undefined;
  try {
    const text = await port.read({
      workspaceRoot,
      ...(runtime.config.workspaceIdentity ? { workspaceIdentity: String(runtime.config.workspaceIdentity) } : {}),
    });
    return text?.trim() ? text : undefined;
  } catch (error) {
    runtime.logger?.warn("Every-turn instructions could not be read", {
      error: error instanceof Error ? error.message : String(error),
      event: "runtime.always_instructions.read_failed",
      module: "core.runtime",
      status: "failed",
    });
    return undefined;
  }
}

export function isTurnUserEntry(entry: RuntimeMessageEntry): boolean {
  if (isRuntimeAttachmentEntry(entry)) return false;
  if (isPresentedInput(entry)) return true;
  return (
    entry.message.role === "user" &&
    !entry.message.toolCallId &&
    !entry.message.toolName &&
    (!entry.metadata || entry.metadata.source === "real_user")
  );
}

/** User turns after which an unchanged copy is added again, so the instructions do not fade. */
export const ALWAYS_INSTRUCTIONS_REFRESH_TURNS = 5;

/**
 * The reminder to add to the history at this turn's start, or undefined when the latest copy in the
 * history has the same text and fewer than {@link ALWAYS_INSTRUCTIONS_REFRESH_TURNS} user turns
 * (this one included) came after it. Earlier copies are never moved or removed.
 */
export function alwaysInstructionsEntryToAdd(
  entries: readonly RuntimeMessageEntry[],
  body: string | undefined,
): RuntimeMessageEntry | undefined {
  if (!body) return undefined;
  let turnsSince = 0;
  for (let position = entries.length - 1; position >= 0; position--) {
    const entry = entries[position]!;
    if (isRuntimeAttachmentEntry(entry) && entry.metadata.source === "always_instructions") {
      if (entry.content === body && turnsSince < ALWAYS_INSTRUCTIONS_REFRESH_TURNS) return undefined;
      break;
    }
    if (isTurnUserEntry(entry)) turnsSince += 1;
  }
  return systemReminderAttachmentEntry("always_instructions", body);
}
