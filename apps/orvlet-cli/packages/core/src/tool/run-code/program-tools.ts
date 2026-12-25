// Which tools a RunCode program may call, and the typed SDK declaration generated for them
// (specs/programmatic-tool-calling.md, "Which tools a program may call" and "The tool SDK").
import {
  AMEND_WORKFLOW_TOOL_NAME,
  CREATE_WORKFLOW_TOOL_NAME,
  DISMISS_SUGGESTED_TASK_TOOL_NAME,
  ESCALATE_TOOL_NAME,
  EVAL_WORKFLOW_SNIPPET_TOOL_NAME,
  GET_WORKFLOW_RUN_TOOL_NAME,
  LIST_MODELS_TOOL_NAME,
  LIST_SAVED_WORKFLOWS_TOOL_NAME,
  LIST_WORKFLOW_RUNS_TOOL_NAME,
  MARK_CHAPTER_TOOL_NAME,
  RESOLVE_WORKFLOW_QUESTION_TOOL_NAME,
  RESUME_WORKFLOW_RUN_TOOL_NAME,
  SAVE_WORKFLOW_TOOL_NAME,
  SUBMIT_RESULT_TOOL_NAME,
  SUGGEST_TASK_TOOL_NAME,
  TOOL_SEARCH_TOOL_NAME,
  type JsonSchema,
  type ModelMessageContent,
} from "@orvlet/contracts";
import { ANSWER_CARD_TOOL_NAME } from "@orvlet/shared/answer-card-tool";
import type { ToolEntry, NestedToolDescriptor } from "../types.js";

export const RUN_CODE_TOOL_NAME = "RunCode";

/** Tools a program never runs, whatever the step offered. */
export const PROGRAM_EXCLUDED_TOOL_NAMES: ReadonlySet<string> = new Set([
  RUN_CODE_TOOL_NAME,
  "RemoteRunCode",
  TOOL_SEARCH_TOOL_NAME,
  "Agent",
  "Task",
  "SendMessage",
  "RespondToCoordinator",
  "Skill",
  "AskUserQuestion",
  "AskUserQuestionAsync",
  "EnterPlanMode",
  "ExitPlanMode",
  "Workflow",
  CREATE_WORKFLOW_TOOL_NAME,
  AMEND_WORKFLOW_TOOL_NAME,
  SAVE_WORKFLOW_TOOL_NAME,
  LIST_SAVED_WORKFLOWS_TOOL_NAME,
  LIST_MODELS_TOOL_NAME,
  EVAL_WORKFLOW_SNIPPET_TOOL_NAME,
  LIST_WORKFLOW_RUNS_TOOL_NAME,
  GET_WORKFLOW_RUN_TOOL_NAME,
  RESUME_WORKFLOW_RUN_TOOL_NAME,
  RESOLVE_WORKFLOW_QUESTION_TOOL_NAME,
  MARK_CHAPTER_TOOL_NAME,
  ANSWER_CARD_TOOL_NAME,
  SUGGEST_TASK_TOOL_NAME,
  DISMISS_SUGGESTED_TASK_TOOL_NAME,
  SUBMIT_RESULT_TOOL_NAME,
  ESCALATE_TOOL_NAME,
]);

export function isProgramCallableTool(entry: ToolEntry): boolean {
  const name = entry.metadata.name;
  if (PROGRAM_EXCLUDED_TOOL_NAMES.has(name)) return false;
  if (entry.metadata.invokesTools === true && entry.metadata.nestedToolSelection !== "read") return false;
  if (entry.metadata.requiresUserInteraction === true || entry.requiresUserInteraction === true) {
    return false;
  }
  if (entry.metadata.stopTurnOnSuccess === true) return false;
  if (entry.metadata.providerVisible === false) return false;
  return true;
}

/**
 * The offered names a program may call, resolved to registered entries (a registry alias counts
 * as its tool), deduplicated and sorted for a stable SDK.
 */
export function selectProgramTools(
  offeredNames: Iterable<string>,
  lookup: (name: string) => ToolEntry | undefined,
): NestedToolDescriptor[] {
  const byName = new Map<string, NestedToolDescriptor>();
  for (const offered of offeredNames) {
    const entry = lookup(offered);
    if (!entry || !isProgramCallableTool(entry)) continue;
    const name = entry.metadata.name;
    if (byName.has(name)) continue;
    byName.set(name, {
      name,
      ...(entry.metadata.description ? { description: entry.metadata.description } : {}),
      inputSchema: entry.inputSchema,
    });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const MAX_TYPE_DEPTH = 6;
const MAX_DOC_CHARS = 160;

/** TypeScript declaration of one tool's SDK function. */
export function describeProgramTool(tool: NestedToolDescriptor): string {
  const doc = firstSentence(tool.description);
  const key = IDENTIFIER.test(tool.name) ? tool.name : JSON.stringify(tool.name);
  const lines: string[] = [];
  if (doc) lines.push(`/** ${doc} */`);
  lines.push(`${key}(input: ${schemaToTypeScript(tool.inputSchema, 0, "")}): Promise<string>;`);
  return lines.join("\n");
}

/** The whole generated SDK: `declare const tools: { … }`. */
export function generateProgramToolSdk(tools: readonly NestedToolDescriptor[]): string {
  const members = tools.map((tool) => indent(describeProgramTool(tool), "  "));
  return [
    "declare const tools: {",
    ...members,
    "  /** Names of the tools this program may call. */",
    "  readonly $names: readonly string[];",
    "  /** The TypeScript declaration of one tool, or of all tools. */",
    "  $describe(name?: string): string;",
    "};",
    "declare function print(...values: unknown[]): void;",
  ].join("\n");
}

function schemaToTypeScript(schema: unknown, depth: number, pad: string): string {
  if (!isRecord(schema) || depth > MAX_TYPE_DEPTH) return "unknown";
  if ("const" in schema) return literal(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map(literal).join(" | ");
  }
  const union = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : undefined;
  if (union && union.length > 0) {
    return union.map((member) => schemaToTypeScript(member, depth + 1, pad)).join(" | ");
  }
  const type = schema.type;
  if (Array.isArray(type)) {
    return type.map((member) => schemaToTypeScript({ ...schema, type: member }, depth, pad)).join(" | ");
  }
  switch (type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array": {
      const item = schemaToTypeScript(schema.items, depth + 1, pad);
      return /[|&]/u.test(item) ? `Array<${item}>` : `${item}[]`;
    }
    case "object":
    case undefined:
      if (!isRecord(schema.properties)) {
        return type === "object" ? "Record<string, unknown>" : "unknown";
      }
      return objectToTypeScript(schema, depth, pad);
    default:
      return "unknown";
  }
}

function objectToTypeScript(schema: JsonSchema, depth: number, pad: string): string {
  const properties = schema.properties as Record<string, unknown>;
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const inner = `${pad}  `;
  const lines: string[] = [];
  for (const [name, property] of Object.entries(properties)) {
    const doc = isRecord(property) ? firstSentence(property.description) : undefined;
    if (doc) lines.push(`${inner}/** ${doc} */`);
    const key = IDENTIFIER.test(name) ? name : JSON.stringify(name);
    const optional = required.has(name) ? "" : "?";
    lines.push(`${inner}${key}${optional}: ${schemaToTypeScript(property, depth + 1, inner)};`);
  }
  if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) {
    lines.push(`${inner}[key: string]: unknown;`);
  }
  if (lines.length === 0) return "{}";
  return `{\n${lines.join("\n")}\n${pad}}`;
}

function literal(value: unknown): string {
  return value === undefined ? "undefined" : JSON.stringify(value);
}

function firstSentence(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  const flat = text.replace(/\s+/gu, " ").trim();
  if (!flat) return undefined;
  const end = flat.search(/\.\s/u);
  const sentence = end > 0 ? flat.slice(0, end + 1) : flat;
  const clipped = sentence.length > MAX_DOC_CHARS ? `${sentence.slice(0, MAX_DOC_CHARS - 1)}…` : sentence;
  return clipped.replace(/\*\//gu, "*\\/");
}

function indent(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => prefix + line)
    .join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The text a program receives for a tool result: text blocks joined, other blocks named. */
export function modelContentToProgramText(content: ModelMessageContent | undefined): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content
    .map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "image") return "[image]";
      if (block.type === "reasoning") return "";
      return `[${block.type}]`;
    })
    .filter((text) => text.length > 0)
    .join("\n\n");
}
