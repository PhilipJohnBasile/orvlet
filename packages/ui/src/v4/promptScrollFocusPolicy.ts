import type { InputRouting } from "@orvlet/shared/orvlet-protocol-v4";
import type { ConversationComposerSendOptions } from "@/v4/ConversationComposer.js";

interface PromptScrollFocusPolicyInput {
  draftMode: boolean;
  inputRoutingMode: InputRouting["mode"] | null;
  heldQueueDisposition?: ConversationComposerSendOptions["heldQueueDisposition"];
}

/**
 * New prompt Only when you really go to send the routes immediately you will focus on the bottom of the timeline.
 * The reason: enqueue To express the intention of the future, the user may currently read the above, and the team cannot take away the reading location;
 * held choice The two manifestations disposition It will be immediately startNow, It is the same as the normal direct.
 */
export function shouldFocusTimelineAfterComposerSend(input: PromptScrollFocusPolicyInput): boolean {
  if (input.draftMode) return true;
  if (input.heldQueueDisposition) return true;
  return input.inputRoutingMode === "startNow";
}
