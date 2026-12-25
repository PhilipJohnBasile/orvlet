import { escapeUnsafeDisplayText } from "./server-env-policy.js";

export const MCP_ELICITATION_MAX_MESSAGE_CHARS = 4_000;
export const MCP_ELICITATION_MAX_NAME_CHARS = 128;
export const MCP_ELICITATION_MAX_TEXT_CHARS = 1_000;

export class McpElicitationSchemaError extends Error {
  constructor(message: string) {
    super(`Unsupported elicitation schema: ${message}`);
    this.name = "McpElicitationSchemaError";
  }
}

/** Server text as shown: control, text-direction and invisible characters escaped (visible). */
export function displayMcpElicitationText(text: string, keepLineBreaks = false): string {
  const escaped = escapeUnsafeDisplayText(text);
  return keepLineBreaks
    ? escaped.replace(/\\u\{000A\}/gu, "\n").replace(/\\u\{0009\}/gu, "\t")
    : escaped.slice(0, MCP_ELICITATION_MAX_TEXT_CHARS);
}
