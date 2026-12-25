// What a window does for a chat message (specs/messaging-channels.md, "Messages and tasks" and
// "Approvals"). Pure. A task from a chat only ever starts or continues in Ask before changes; a
// follow-up goes only to a settled task that is not in Edit automatically or Full access, and an
// approval answer is re-validated with the remote-control rules (one-time allow or deny only).
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { decideRemoteAction, remoteCanReply, type RemoteActionDecision } from "@/remote-control/remoteControlProjection.js";

import { channelTaskInput, type ChannelTaskInput } from "@orvlet/shared/remote-control-policy/startInput";
export { channelTaskInput, type ChannelTaskInput } from "@orvlet/shared/remote-control-policy/startInput";

export interface ChannelModelChoice {
  provider: string;
  model: string;
  reasoningLevel?: string;
}

/** A chat-started task's first input with the model the chat chose, already re-validated (row 1620). */
export function channelStartInput(
  text: string,
  options: { planEnabled?: boolean; model?: ChannelModelChoice },
): ChannelTaskInput & { modelSelection?: { providerId: string; modelId: string; options?: { reasoningLevel: string } } } {
  const model = options.model;
  return {
    ...channelTaskInput(text, options.planEnabled),
    ...(model
      ? {
          modelSelection: {
            providerId: model.provider,
            modelId: model.model,
            ...(model.reasoningLevel ? { options: { reasoningLevel: model.reasoningLevel } } : {}),
          },
        }
      : {}),
  };
}

/** Modes a chat may never continue a task in. */
const UNSAFE_MODES = new Set(["edit", "yolo"]);

export type ChannelFollowUpDecision =
  | { kind: "send"; input: ChannelTaskInput; baselineItemId: number }
  | { kind: "busy"; message: string }
  | { kind: "refused"; message: string };

/** The last conversation row id of the snapshot (-1 when there is none). */
export function lastRowId(snapshot: ConversationSnapshot): number {
  let last = -1;
  for (const row of snapshot.rows.window) if (row.rowId > last) last = row.rowId;
  return last;
}

export function decideChannelFollowUp(snapshot: ConversationSnapshot, text: string, planEnabled = false): ChannelFollowUpDecision {
  if (UNSAFE_MODES.has(snapshot.config.mode)) {
    return {
      kind: "refused",
      message:
        "This task is set to change files without asking in Orvlet, so it cannot be continued from a chat. Continue it in Orvlet, or send /new to start a new task.",
    };
  }
  if (!remoteCanReply(snapshot)) {
    return { kind: "busy", message: "Orvlet is still working on this task. Send your message again when it has answered." };
  }
  return { kind: "send", input: channelTaskInput(text, planEnabled), baselineItemId: lastRowId(snapshot) };
}

export function decideChannelAnswer(
  action: "approve" | "deny",
  interactionId: string,
  snapshot: ConversationSnapshot,
): RemoteActionDecision {
  return decideRemoteAction({ action, interactionId }, snapshot);
}
