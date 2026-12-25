/**
 * mapToolStatus — maps ChatToolCall.status to the ToolPart["state"] expected by the ai-elements Tool component
 *
 * Reason: the ai-elements Tool component uses the state of ai-sdk's ToolUIPart/DynamicToolUIPart,
 * while our Orvlet Agent layer uses a custom state string. This display bridge connects the two.
 */
import type { ToolPart } from "../components/ai-elements/tool.js";

const statusMap: Record<string, ToolPart["state"]> = {
  pending: "input-streaming",
  in_progress: "input-available",
  completed: "output-available",
  failed: "output-error",
  stopped: "output-error",
  denied: "output-denied", // TODO: no field for this in the Orvlet schema definition
};

export function mapToolStatus(status: string): ToolPart["state"] {
  return statusMap[status] ?? "input-streaming";
}
