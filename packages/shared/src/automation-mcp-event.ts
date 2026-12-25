// MCP event triggers (specs/automation-triggers.md "MCP events"): validation of the server address,
// the event name and the arguments. Pure.
import type { OrvletAutomationEventTrigger } from "./automation-event-trigger.js";
import { InvalidAutomationEventTriggerError } from "./automation-event-trigger-error.js";

/** Event ids kept for de-duplicating MCP event deliveries. */
export const MCP_EVENT_SEEN_LIMIT = 200;
export const MCP_EVENT_ARGUMENTS_MAX_BYTES = 4 * 1024;
const MCP_EVENT_NAME = /^[A-Za-z0-9._:/-]{1,200}$/;

/** True for an `http:` URL on 127.0.0.1, localhost or [::1] with an explicit port. */
export function isLoopbackMcpServerUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "http:" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
    url.port !== "" &&
    url.username === "" &&
    url.password === "" &&
    url.hash === ""
  );
}

export function normalizeMcpEventTrigger(input: object): OrvletAutomationEventTrigger {
  const record = input as { serverUrl?: unknown; event?: unknown; arguments?: unknown };
  const serverUrl = typeof record.serverUrl === "string" ? record.serverUrl.trim() : "";
  if (!isLoopbackMcpServerUrl(serverUrl)) {
    throw new InvalidAutomationEventTriggerError(
      "Enter the MCP server's address on this computer, for example http://127.0.0.1:8123/mcp. Only servers on this computer can deliver events.",
    );
  }
  const event = typeof record.event === "string" ? record.event.trim() : "";
  if (!MCP_EVENT_NAME.test(event)) {
    throw new InvalidAutomationEventTriggerError("Enter the event name (letters, digits and . _ : / -, at most 200).");
  }
  let args: unknown = record.arguments ?? {};
  if (typeof args === "string") {
    try {
      args = args.trim() ? JSON.parse(args) : {};
    } catch {
      throw new InvalidAutomationEventTriggerError("Arguments must be a JSON object.");
    }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new InvalidAutomationEventTriggerError("Arguments must be a JSON object.");
  }
  if (new TextEncoder().encode(JSON.stringify(args)).length > MCP_EVENT_ARGUMENTS_MAX_BYTES) {
    throw new InvalidAutomationEventTriggerError("Arguments are at most 4 KiB of JSON.");
  }
  return { kind: "mcp-event", serverUrl, event, arguments: args as Record<string, unknown> };
}
