import type { ModelStreamEvent } from "@orvlet/contracts";

// Note: these events are buffered, not yielded, until a committed stream boundary appears.
// If a network reset happens first, the partial tool-input attempt can be discarded.
// not empty reasoning_delta It is the first output that the user perceives token, You cannot wait until the original text or tool boundaries are released.
const RETRY_SAFE_PRELUDE_STREAM_EVENT_TYPES = new Set<ModelStreamEvent["type"]>([
  "start",
  "text_start",
  "text_end",
  "reasoning_start",
  "reasoning_end",
  "tool_input_start",
  "tool_input_end",
]);

export function isRetrySafePreludeStreamEvent(event: ModelStreamEvent): boolean {
  // SDK Turn the signature into empty reasoning_delta; See it as lost adapter retry,
  // while core No text, no complete tool calls cannot be restored delta The game is suspended, and the signature order is released when successful.
  if (event.type === "reasoning_delta" || event.type === "text_delta") {
    return event.text.length === 0;
  }
  // A non-empty tool-input delta is the first output the user perceives of a streaming tool call
  // (row 1960: an MCP App view follows growing arguments). It commits the stream and releases the
  // buffered tool_input_start before it.
  if (event.type === "tool_input_delta") {
    return event.delta.length === 0;
  }
  return RETRY_SAFE_PRELUDE_STREAM_EVENT_TYPES.has(event.type);
}
