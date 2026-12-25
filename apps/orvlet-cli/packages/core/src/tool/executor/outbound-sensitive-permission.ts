// Outbound sensitive-data check (specs/outbound-sensitive-guard.md; row 1814): before the agent
// sends a message or form on the user's behalf, card numbers and government IDs are refused
// outright, and health or personal-finance details are refused unless the user's own words
// instructed that send. Local only; it runs in every mode and after every allow.

import { reviewOutboundTexts, outboundSensitiveMessage } from "@orvlet/shared/outbound-sensitive-guard";
import { NODE_REPL_JS_TOOL_NAME, inspectBrowserSiteCell, readNodeReplCellCode } from "../../permission/browser-site-cell.js";
import { userTextOf } from "../url-provenance.js";

export const OUTBOUND_SENSITIVE_RULE_ID = "outbound.sensitive";

const MAX_TEXTS = 200;
const ROUTING_FIELDS = new Set(["operation", "account", "resolved", "channel", "to", "cc", "bcc", "thread_id", "reply_to"]);
/** MCP tools that send a message or submit a form: the verb is in the tool part of `mcp__server__tool`. */
const MCP_SEND_TOOL = /(?:^|[_-])(?:send|post|reply|forward|submit|publish|message|email|mail|dm|comment)(?:$|[_-])/iu;

function stringsOf(value: unknown, skipRouting: boolean, depth = 0, out: string[] = []): string[] {
  if (out.length >= MAX_TEXTS || depth > 6) return out;
  if (typeof value === "string") {
    if (value.trim()) out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) stringsOf(item, skipRouting, depth + 1, out);
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (skipRouting && depth === 0 && ROUTING_FIELDS.has(key)) continue;
      stringsOf(item, skipRouting, depth + 1, out);
    }
  }
  return out;
}

/** The text a call would send for the user and where it goes, or undefined when it sends nothing. */
export function outboundPayload(toolName: string, input: unknown): { texts: string[]; destination: string } | undefined {
  if (toolName === "AccountWrite") {
    const operation = (input as { operation?: unknown } | null)?.operation;
    if (operation !== "mail_send" && operation !== "slack_post") return undefined;
    return { texts: stringsOf(input, true), destination: operation === "mail_send" ? "this email" : "this Slack post" };
  }
  if (toolName === NODE_REPL_JS_TOOL_NAME) {
    const code = readNodeReplCellCode(input);
    const inspection = code ? inspectBrowserSiteCell(code) : undefined;
    if (!inspection?.ok || inspection.enteredTexts.size === 0) return undefined;
    return { texts: [...inspection.enteredTexts], destination: "this form entry" };
  }
  if (toolName === "computer_use_type_text") {
    const text = (input as { text?: unknown } | null)?.text;
    return typeof text === "string" && text.trim() ? { texts: [text], destination: "this typed message" } : undefined;
  }
  if (toolName.startsWith("mcp__")) {
    const tool = toolName.split("__").slice(2).join("__");
    if (!MCP_SEND_TOOL.test(tool)) return undefined;
    const texts = stringsOf(input, true);
    return texts.length > 0 ? { texts, destination: "this message" } : undefined;
  }
  return undefined;
}

/** The refusal for a call that would send a card number, a government ID or an unrequested health or finance detail. */
export function outboundSensitiveRefusal(sessionId: string, toolName: string, input: unknown): string | undefined {
  const payload = outboundPayload(toolName, input);
  if (!payload) return undefined;
  const review = reviewOutboundTexts(payload.texts, userTextOf(sessionId));
  return review ? outboundSensitiveMessage(review, payload.destination) : undefined;
}
