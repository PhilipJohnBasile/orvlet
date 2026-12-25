// Text protocol for tool calls (specs/local-model-agent-aids.md "Tool calling"): describes tools in
// the prompt, replays earlier calls and results as text and parses calls out of a model's reply.
// Pure functions; parsing lives in text-tool-call-parser.ts and the executor wrapper in
// text-tool-call-executor.ts owns the request lifecycle.

import type {
  ModelInputMessage,
  ModelMessageContent,
  ModelMessageContentBlock,
  ModelToolCall,
  ModelToolContract,
} from "@orvlet/contracts";

export const CALL_OPEN = "<tool_call>";
export const CALL_CLOSE = "</tool_call>";
export const RESULT_OPEN_PREFIX = "<tool_result";
const TOOL_DESCRIPTION_MAX_CHARS = 300;
const PARAMETER_DESCRIPTION_MAX_CHARS = 120;
const NESTED_TYPE_MAX_DEPTH = 2;

/** Tools the text protocol can offer: client-executed tools only. */
export function textProtocolTools(tools: readonly ModelToolContract[] | undefined): ModelToolContract[] {
  return (tools ?? []).filter(
    (tool) => tool.executionMode !== "providerNative" && tool.providerNative === undefined,
  );
}

// ---------------------------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------------------------

/** The tools section appended to the system prompt. Deterministic for a given tool list. */
export function renderTextToolInstructions(tools: readonly ModelToolContract[]): string {
  const lines = [
    "# Tools",
    "",
    "You can use the tools below. To call a tool, write a block in exactly this form:",
    CALL_OPEN,
    '{"name": "TOOL_NAME", "arguments": {"PARAMETER": "VALUE"}}',
    CALL_CLOSE,
    "- \"arguments\" is a JSON object with the tool's parameters; parameters marked ? are optional.",
    "- Write one block per call. After your last block, stop and wait: each result comes back in a <tool_result> block.",
    "- Never write <tool_result> blocks yourself.",
    "- When you do not need a tool, answer normally without a block.",
    "",
    "Available tools:",
  ];
  for (const tool of tools) {
    const schema = asRecord(tool.inputSchema) ?? {};
    const properties = asRecord(schema.properties) ?? {};
    const required = new Set(stringArray(schema.required));
    const parameters = Object.entries(properties).map(
      ([name, value]) => `${name}${required.has(name) ? "" : "?"}: ${renderType(value, 1)}`,
    );
    const summary = shortDescription(tool.description, TOOL_DESCRIPTION_MAX_CHARS);
    lines.push(`- ${tool.name}(${parameters.join(", ")})${summary ? `: ${summary}` : ""}`);
    for (const [name, value] of Object.entries(properties)) {
      const description = shortDescription(
        asRecord(value)?.description as string | undefined,
        PARAMETER_DESCRIPTION_MAX_CHARS,
      );
      if (description) lines.push(`  - ${name}: ${description}`);
    }
  }
  return lines.join("\n");
}

function renderType(value: unknown, depth: number): string {
  const schema = asRecord(value);
  if (!schema) return "any";
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map((item) => JSON.stringify(item)).join("|");
  }
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  const variants = (Array.isArray(schema.anyOf) ? schema.anyOf : undefined) ??
    (Array.isArray(schema.oneOf) ? schema.oneOf : undefined);
  if (variants) {
    const rendered = [...new Set(variants.map((variant) => renderType(variant, depth)))];
    return rendered.filter((type) => type !== "null").join("|") || "any";
  }
  const type = Array.isArray(schema.type)
    ? schema.type.filter((item): item is string => typeof item === "string" && item !== "null")
    : typeof schema.type === "string"
      ? [schema.type]
      : [];
  if (type.length > 1) return type.join("|");
  if (type[0] === "array" || (type.length === 0 && schema.items !== undefined)) {
    const item = renderType(schema.items, depth);
    return item.includes("|") && !item.startsWith("{") ? `(${item})[]` : `${item}[]`;
  }
  if (type[0] === "object" || (type.length === 0 && schema.properties !== undefined)) {
    const properties = asRecord(schema.properties);
    if (!properties || Object.keys(properties).length === 0 || depth >= NESTED_TYPE_MAX_DEPTH) {
      return "object";
    }
    const required = new Set(stringArray(schema.required));
    const fields = Object.entries(properties).map(
      ([name, child]) => `${name}${required.has(name) ? "" : "?"}: ${renderType(child, depth + 1)}`,
    );
    return `{${fields.join(", ")}}`;
  }
  return type[0] ?? "any";
}

function shortDescription(value: string | undefined, maxChars: number): string {
  if (typeof value !== "string") return "";
  const paragraph = value.trim().split(/\n\s*\n/)[0]?.replace(/\s+/g, " ").trim() ?? "";
  if (paragraph.length <= maxChars) return paragraph;
  const window = paragraph.slice(0, maxChars);
  const sentenceEnd = Math.max(window.lastIndexOf(". "), window.lastIndexOf("; "));
  if (sentenceEnd > maxChars / 3) return window.slice(0, sentenceEnd + 1);
  const wordEnd = window.lastIndexOf(" ");
  return `${window.slice(0, wordEnd > 0 ? wordEnd : maxChars)}…`;
}

/**
 * Small models quote numbers and booleans ("offset": "0", "replace_all": "false") and change the
 * case of parameter names ("COMMAND"). A top-level argument whose name matches a parameter only
 * when case is ignored takes the parameter's name, and one whose schema type is integer, number or
 * boolean and whose value is a string spelling exactly such a value is converted; everything else
 * is left for the executor's validation.
 */
export function coerceTextToolArguments(
  input: Record<string, unknown>,
  inputSchema: unknown,
): Record<string, unknown> {
  const properties = asRecord(asRecord(inputSchema)?.properties);
  if (!properties) return input;
  const names = Object.keys(properties);
  let output: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(input)) {
    let name = key;
    if (!(key in properties)) {
      const match = names.find((candidate) => candidate.toLowerCase() === key.toLowerCase());
      if (match !== undefined && !(match in input)) {
        output ??= { ...input };
        delete output[key];
        output[match] = value;
        name = match;
      }
    }
    if (typeof value !== "string") continue;
    const coerced = coerceScalar(value.trim(), asRecord(properties[name]));
    if (coerced === undefined) continue;
    output ??= { ...input };
    output[name] = coerced;
  }
  return output ?? input;
}

function coerceScalar(value: string, schema: Record<string, unknown> | undefined): unknown {
  const types = Array.isArray(schema?.type) ? schema.type : [schema?.type];
  if (types.includes("string")) return undefined;
  if (types.includes("boolean") && (value === "true" || value === "false")) return value === "true";
  if (types.includes("integer") && /^-?\d+$/.test(value)) return Number(value);
  if (types.includes("number") && /^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  return undefined;
}

/** The message that asks the model to repair a tool call it could not have executed. */
export function textToolCallCorrection(reason: string): string {
  return [
    `Your last reply tried to call a tool, but the call could not be used: ${reason}`,
    "Write the call again as a block in exactly this form, with valid JSON and one of the listed tool names:",
    CALL_OPEN,
    '{"name": "TOOL_NAME", "arguments": {"PARAMETER": "VALUE"}}',
    CALL_CLOSE,
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------------------------

/**
 * Rewrites a request's history for the text protocol: the tools section is appended to the first
 * system message, earlier tool calls become `<tool_call>` blocks in the assistant's text, and tool
 * results become user messages. Consecutive results and a following user message are merged.
 */
export function projectMessagesForTextToolCalls(
  messages: readonly ModelInputMessage[],
  instructions: string,
): ModelInputMessage[] {
  const projected: ModelInputMessage[] = [];
  let instructionsPlaced = false;
  let previousWasToolResult = false;
  // Without instructions (a request without tools) only the history is rewritten.
  if (instructions.length === 0) instructionsPlaced = true;
  for (const message of messages) {
    if (message.role === "system" && !instructionsPlaced) {
      projected.push({ ...message, content: appendContent(message.content, instructions) });
      instructionsPlaced = true;
      previousWasToolResult = false;
      continue;
    }
    if (message.role === "tool") {
      const content = renderToolResult(message);
      const previous = projected.at(-1);
      if (previousWasToolResult && previous?.role === "user") {
        projected[projected.length - 1] = {
          ...previous,
          content: appendContent(previous.content, content),
        };
      } else {
        projected.push({ role: "user", content });
      }
      previousWasToolResult = true;
      continue;
    }
    if (message.role === "user" && previousWasToolResult) {
      const previous = projected.at(-1)!;
      projected[projected.length - 1] = {
        ...message,
        content: appendContent(previous.content, message.content),
      };
      previousWasToolResult = false;
      continue;
    }
    previousWasToolResult = false;
    if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
      const { toolCalls, ...rest } = message;
      const blocks = toolCalls.map(renderToolCall).join("\n");
      projected.push({ ...rest, content: appendContent(message.content, blocks) });
      continue;
    }
    projected.push(message);
  }
  if (!instructionsPlaced) projected.unshift({ role: "system", content: instructions });
  return projected;
}

function renderToolCall(call: ModelToolCall): string {
  return `${CALL_OPEN}\n${JSON.stringify({ name: call.name, arguments: call.input ?? {} })}\n${CALL_CLOSE}`;
}

function renderToolResult(message: ModelInputMessage): ModelMessageContent {
  const name = message.toolName ? ` name="${message.toolName.replace(/"/g, "'")}"` : "";
  const error = message.isError ? ' error="true"' : "";
  const open = `${RESULT_OPEN_PREFIX}${name}${error}>`;
  const close = "</tool_result>";
  if (typeof message.content === "string") return `${open}\n${message.content}\n${close}`;
  return [
    { type: "text", text: open },
    ...message.content,
    { type: "text", text: close },
  ];
}

function appendContent(base: ModelMessageContent, addition: ModelMessageContent): ModelMessageContent {
  if (typeof base === "string" && typeof addition === "string") {
    return base.length === 0 ? addition : `${base}\n\n${addition}`;
  }
  const blocks: ModelMessageContentBlock[] = [...toBlocks(base), ...toBlocks(addition)];
  return blocks;
}

function toBlocks(content: ModelMessageContent): ModelMessageContentBlock[] {
  if (typeof content !== "string") return content;
  return content.length === 0 ? [] : [{ type: "text", text: content }];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
