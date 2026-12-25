// Existing Claude control-channel permission path, extracted unchanged to keep the driver bounded.
import type { ExternalAgentToolCallState, ExternalAgentTurnHandlers } from "@orvlet/contracts";
import { asRecord } from "./acp-wire.js";
import { claudeToolUseToToolCall } from "./claude-tools.js";
function text(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
export async function handleClaudeControlPermission(options: {
  message: Record<string, unknown>;
  toolCalls: Map<string, ExternalAgentToolCallState>;
  active: { handlers: ExternalAgentTurnHandlers; controller: AbortController } | undefined;
  write(payload: Record<string, unknown>): void;
}): Promise<void> {
    const message = options.message;
    const requestId = text(message.request_id) ?? "";
    const request = asRecord(message.request);
    const reply = (response: Record<string, unknown>) =>
      options.write({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
    if (request.subtype !== "can_use_tool") {
      options.write({ type: "control_response", response: { subtype: "error", request_id: requestId, error: "Unsupported request." } });
      return;
    }
    const active = options.active;
    const toolUseId = text(request.tool_use_id) ?? requestId;
    const input = asRecord(request.input);
    const known =
      options.toolCalls.get(toolUseId) ??
      claudeToolUseToToolCall({ id: toolUseId, name: text(request.tool_name) ?? "Tool", input }) ?? {
        id: toolUseId,
        title: text(request.tool_name) ?? "Tool call",
        kind: "other" as const,
        status: "pending" as const,
        content: [],
        locations: [],
      };
    if (!active || active.controller.signal.aborted) {
      reply({ behavior: "deny", message: "The turn was cancelled.", interrupt: true });
      return;
    }
    let answer: "allow_once" | "allow_always" | "reject" | "cancelled";
    let feedback: string | undefined;
    try {
      answer = await active.handlers.requestPermission(
        { toolCall: { ...known, status: "pending" }, hasAllowOnce: true, denyFeedback: (text) => { feedback = text; } },
        active.controller.signal,
      );
    } catch {
      answer = "cancelled";
    }
    if ((answer === "allow_once" || answer === "allow_always") && !active.controller.signal.aborted) reply({ behavior: "allow", updatedInput: input });
    else reply({ behavior: "deny", message: answer === "reject" ? (feedback ? `The user denied this action: ${feedback}` : "The user denied this action.") : "The turn was cancelled.", ...(answer === "cancelled" ? { interrupt: true } : {}) });
  }
