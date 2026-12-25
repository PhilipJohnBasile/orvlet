// Native tool items on the OpenAI Responses wire (specs/model-capability-lifecycle.md, "Tools on the
// wire"). When a model's declaration names them, Orvlet's ApplyPatch and Bash tools travel as the
// native `apply_patch` and `shell` tools (`apply_patch_call`/`shell_call` items and their
// `*_output` items), or ApplyPatch as a custom tool whose plain-text input follows a Lark grammar.
// Core never sees these forms: calls are projected back to ApplyPatch and Bash before the tool
// executor, so approvals, the working folder, cancellation and duplicate defenses stay Orvlet's.

import { openai } from "@ai-sdk/openai";
import type { ToolSet } from "ai";
import { modelMessageContentToText, type ModelMessageContent, type ModelStreamEvent, type ModelToolCall } from "@orvlet/contracts";
import type { ModelToolWirePlan } from "@orvlet/provider";

export const APPLY_PATCH_TOOL_NAME = "ApplyPatch";
export const BASH_TOOL_NAME = "Bash";
/** The AI SDK tool-set keys of the native tools; the SDK maps these names to the wire items. */
export const NATIVE_APPLY_PATCH_KEY = "apply_patch";
export const NATIVE_SHELL_KEY = "shell";
/** Bash's own timeout limit (`MAX_BASH_TIMEOUT_MS` of the Bash contract). */
const MAX_BASH_TIMEOUT_MS = 600_000;

/**
 * A Lark grammar of the patch format ApplyPatch reads (specs/patch-and-structural-edit-tools.md),
 * written for Orvlet from that specification. The model's custom tool input must match it.
 */
export const APPLY_PATCH_LARK_GRAMMAR = [
  "start: begin_patch file_section+ end_patch",
  'begin_patch: "*** Begin Patch" LF',
  'end_patch: "*** End Patch" LF?',
  "file_section: add_file | delete_file | update_file",
  'add_file: "*** Add File: " path LF added_line+',
  'delete_file: "*** Delete File: " path LF',
  'update_file: "*** Update File: " path LF move_to? hunk+',
  'move_to: "*** Move to: " path LF',
  "hunk: hunk_header? hunk_line+ end_of_file?",
  'hunk_header: "@@" ANCHOR? LF',
  // An empty line inside a hunk is an empty context line.
  "hunk_line: (CONTEXT_LINE | REMOVED_LINE | ADDED_LINE)? LF",
  'added_line: "+" TEXT? LF',
  'end_of_file: "*** End of File" LF',
  "path: /[^\\n]+/",
  "ANCHOR: / [^\\n]*/",
  "TEXT: /[^\\n]+/",
  "CONTEXT_LINE: / [^\\n]*/",
  "REMOVED_LINE: /-[^\\n]*/",
  "ADDED_LINE: /\\+[^\\n]*/",
  "LF: /\\n/",
].join("\n");

const APPLY_PATCH_GRAMMAR_DESCRIPTION =
  "Edits files with a patch in plain text, from '*** Begin Patch' to '*** End Patch', with Add File, Update File (optionally Move to) and Delete File sections. Paths are relative to the working folder.";

/** The wire name of an Orvlet tool under a plan, or undefined when it travels as a function tool. */
export function nativeWireName(toolName: string, plan: ModelToolWirePlan | undefined): string | undefined {
  if (!plan) return undefined;
  if (toolName === APPLY_PATCH_TOOL_NAME && plan.applyPatch === "native") return NATIVE_APPLY_PATCH_KEY;
  if (toolName === BASH_TOOL_NAME && plan.shell === "native") return NATIVE_SHELL_KEY;
  return undefined;
}

/** The Orvlet tool a native wire name stands for under a plan. */
function orvletToolForWireName(wireName: string, plan: ModelToolWirePlan): string | undefined {
  if (wireName === NATIVE_APPLY_PATCH_KEY && plan.applyPatch === "native") return APPLY_PATCH_TOOL_NAME;
  if (wireName === NATIVE_SHELL_KEY && plan.shell === "native") return BASH_TOOL_NAME;
  return undefined;
}

/**
 * The AI SDK tool for an Orvlet tool that travels in a native or grammar form, keyed by its wire
 * name, or undefined for a function tool. No `execute`: Core runs the tool after projection.
 */
export function nativeWireTool(
  toolName: string,
  description: string,
  plan: ModelToolWirePlan | undefined,
): [string, ToolSet[string]] | undefined {
  if (!plan) return undefined;
  if (toolName === APPLY_PATCH_TOOL_NAME && plan.applyPatch === "native") {
    return [NATIVE_APPLY_PATCH_KEY, openai.tools.applyPatch({}) as ToolSet[string]];
  }
  if (toolName === APPLY_PATCH_TOOL_NAME && plan.applyPatch === "grammar") {
    return [
      APPLY_PATCH_TOOL_NAME,
      openai.tools.customTool({
        name: APPLY_PATCH_TOOL_NAME,
        description: description.trim().length > 0 ? description : APPLY_PATCH_GRAMMAR_DESCRIPTION,
        format: { type: "grammar", syntax: "lark", definition: APPLY_PATCH_LARK_GRAMMAR },
      }) as ToolSet[string],
    ];
  }
  if (toolName === BASH_TOOL_NAME && plan.shell === "native") {
    return [NATIVE_SHELL_KEY, openai.tools.shell({}) as ToolSet[string]];
  }
  return undefined;
}

type PatchOperation =
  | { readonly type: "create_file"; readonly path: string; readonly diff: string }
  | { readonly type: "update_file"; readonly path: string; readonly diff: string }
  | { readonly type: "delete_file"; readonly path: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function withoutFinalNewline(text: string): string {
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

/** Control characters (a newline would start another patch line). */
// eslint-disable-next-line no-control-regex -- the point is to find control characters.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;
const END_OF_FILE_MARKER = "*** End of File";

/**
 * Whether an update diff stays inside one file section: after the parser's line normalization no
 * line may read as a patch header (`*** Begin Patch`, `*** End Patch`, a file header or
 * `*** Move to:`); only the end-of-file marker is allowed.
 */
function isSingleSectionDiff(diff: string): boolean {
  return diff
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .every((line) => {
      const trimmed = line.trim();
      return !trimmed.startsWith("***") || trimmed === END_OF_FILE_MARKER;
    });
}

/**
 * A native `apply_patch_call` operation as one ApplyPatch patch. A path with a control character,
 * or an update diff with a patch header line, is not one file operation: it is refused (undefined,
 * which ApplyPatch then refuses as an empty patch) rather than expanded into extra sections.
 */
export function patchTextFromOperation(operation: unknown): string | undefined {
  if (!isRecord(operation) || typeof operation.path !== "string" || operation.path.trim().length === 0) return undefined;
  if (CONTROL_CHARACTER.test(operation.path)) return undefined;
  const path = operation.path;
  switch (operation.type) {
    case "delete_file":
      return `*** Begin Patch\n*** Delete File: ${path}\n*** End Patch`;
    case "create_file": {
      if (typeof operation.diff !== "string") return undefined;
      const lines = withoutFinalNewline(operation.diff).split("\n");
      // The new file's lines, each "+" (a diff without the marks is taken as the file's text).
      const added = lines.every((line) => line.startsWith("+")) ? lines : lines.map((line) => `+${line}`);
      return `*** Begin Patch\n*** Add File: ${path}\n${added.join("\n")}\n*** End Patch`;
    }
    case "update_file": {
      if (typeof operation.diff !== "string") return undefined;
      const body = withoutFinalNewline(operation.diff);
      if (!isSingleSectionDiff(body)) return undefined;
      return `*** Begin Patch\n*** Update File: ${path}\n${body}\n*** End Patch`;
    }
    default:
      return undefined;
  }
}

const FILE_HEADER = /^\*\*\* (Add|Update|Delete) File: (.+)$/u;

/** The single-file operation of an ApplyPatch patch, or undefined when it is not one. */
export function operationFromPatchText(patchText: unknown): PatchOperation | undefined {
  if (typeof patchText !== "string") return undefined;
  const lines = patchText.replace(/\r\n/gu, "\n").split("\n");
  while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();
  if (lines[0]?.trim() !== "*** Begin Patch" || lines.at(-1)?.trim() !== "*** End Patch") return undefined;
  const header = FILE_HEADER.exec(lines[1] ?? "");
  if (!header) return undefined;
  const body = lines.slice(2, -1);
  if (body.some((line) => FILE_HEADER.test(line) || line.startsWith("*** Move to: "))) return undefined;
  const path = header[2]!;
  switch (header[1]) {
    case "Delete":
      return body.length === 0 ? { type: "delete_file", path } : undefined;
    case "Add":
      return { type: "create_file", path, diff: body.join("\n") };
    default:
      return body.length > 0 ? { type: "update_file", path, diff: body.join("\n") } : undefined;
  }
}

/** A native call's input as the input of the Orvlet tool it stands for. */
function orvletInput(orvletTool: string, input: unknown): unknown {
  if (orvletTool === APPLY_PATCH_TOOL_NAME) {
    const patch = isRecord(input) ? patchTextFromOperation(input.operation) : undefined;
    // An operation Orvlet cannot read becomes an empty patch, which ApplyPatch refuses with its
    // own message to the model.
    return { patch_text: patch ?? "" };
  }
  const action = isRecord(input) && isRecord(input.action) ? input.action : {};
  const commands = Array.isArray(action.commands) ? action.commands.filter((item): item is string => typeof item === "string") : [];
  const timeout = typeof action.timeoutMs === "number" && action.timeoutMs > 0 ? Math.min(action.timeoutMs, MAX_BASH_TIMEOUT_MS) : undefined;
  // The commands run one after another in one Bash call, in the task's working folder.
  return { command: commands.join("\n"), ...(timeout === undefined ? {} : { timeout }) };
}

/** A tool call from the provider, with native and grammar forms projected back to Orvlet tools. */
export function projectInboundToolCall(toolCall: ModelToolCall, plan: ModelToolWirePlan | undefined): ModelToolCall {
  if (!plan || toolCall.providerExecuted === true) return toolCall;
  const orvletTool = orvletToolForWireName(toolCall.name, plan);
  if (orvletTool) return { ...toolCall, name: orvletTool, input: orvletInput(orvletTool, toolCall.input) };
  if (toolCall.name === APPLY_PATCH_TOOL_NAME && plan.applyPatch === "grammar" && typeof toolCall.input === "string") {
    return { ...toolCall, input: { patch_text: toolCall.input } };
  }
  return toolCall;
}

/**
 * Stream events with native forms projected: a native call's input deltas are dropped (they are the
 * wire's JSON, not the Orvlet tool's input), and its final call carries the projected input.
 */
export function projectInboundStreamEvent(
  event: ModelStreamEvent,
  plan: ModelToolWirePlan | undefined,
  nativeInputIds: Set<string>,
): ModelStreamEvent[] {
  if (!plan) return [event];
  switch (event.type) {
    case "tool_input_start":
      if (orvletToolForWireName(event.toolName, plan) || (event.toolName === APPLY_PATCH_TOOL_NAME && plan.applyPatch === "grammar")) {
        nativeInputIds.add(event.id);
        return [];
      }
      return [event];
    case "tool_input_delta":
    case "tool_input_end":
      return nativeInputIds.has(event.id) ? [] : [event];
    case "tool_call":
      nativeInputIds.delete(event.toolCall.id);
      return [{ ...event, toolCall: projectInboundToolCall(event.toolCall, plan) }];
    default:
      return [event];
  }
}

/** How a history tool call travels under the plan: its wire name and input, or unchanged. */
export function projectOutboundToolCall(
  toolCall: { readonly id: string; readonly name: string; readonly input: unknown },
  plan: ModelToolWirePlan | undefined,
): { readonly toolName: string; readonly input: unknown; readonly native?: "apply_patch" | "shell" } {
  const unchanged = { toolName: toolCall.name, input: toolCall.input };
  if (!plan) return unchanged;
  const input = isRecord(toolCall.input) ? toolCall.input : undefined;
  if (toolCall.name === APPLY_PATCH_TOOL_NAME && plan.applyPatch === "native") {
    const operation = operationFromPatchText(input?.patch_text);
    // A multi-file or moving patch has no single native operation; it stays a function call.
    return operation
      ? { toolName: NATIVE_APPLY_PATCH_KEY, input: { callId: toolCall.id, operation }, native: "apply_patch" }
      : unchanged;
  }
  if (toolCall.name === APPLY_PATCH_TOOL_NAME && plan.applyPatch === "grammar") {
    return typeof input?.patch_text === "string" ? { toolName: APPLY_PATCH_TOOL_NAME, input: input.patch_text } : unchanged;
  }
  if (toolCall.name === BASH_TOOL_NAME && plan.shell === "native" && typeof input?.command === "string") {
    const timeoutMs = typeof input.timeout === "number" && input.timeout > 0 ? input.timeout : undefined;
    return {
      toolName: NATIVE_SHELL_KEY,
      input: { action: { commands: [input.command], ...(timeoutMs === undefined ? {} : { timeoutMs }) } },
      native: "shell",
    };
  }
  return unchanged;
}

const EXIT_CODE_LINE = /^Exit code (-?\d+)/u;

/**
 * A history tool result of a native call as the native output item's value: `apply_patch` gets a
 * status and the result text; `shell` gets one entry for the call's commands with the result text
 * Orvlet shows models for Bash (stdout with stderr and notes) and its exit code or timeout.
 */
export function nativeToolResultValue(
  native: "apply_patch" | "shell",
  content: ModelMessageContent,
  isError: boolean,
): Record<string, unknown> {
  const text = modelMessageContentToText(content);
  if (native === "apply_patch") return { status: isError ? "failed" : "completed", output: text };
  const exit = EXIT_CODE_LINE.exec(text);
  const outcome = /Command timed out/u.test(text)
    ? { type: "timeout" }
    : { type: "exit", exitCode: exit ? Number(exit[1]) : isError ? 1 : 0 };
  return { output: [{ stdout: text, stderr: "", outcome }] };
}
