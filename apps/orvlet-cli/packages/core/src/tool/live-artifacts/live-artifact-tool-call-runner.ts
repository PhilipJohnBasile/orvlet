import type { ToolCall } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../../runtime/internal.js";
import { PROGRAM_EXCLUDED_TOOL_NAMES } from "../run-code/program-tools.js";
import type { ToolEntry } from "../types.js";
import {
  LIVE_ARTIFACT_CALL_PREFIX,
  markLiveArtifactToolCall,
} from "./live-artifact-tool-calls.js";

/** Input of a tool call a live artifact requested through the bridge (specs/live-artifacts.md). */
export interface LiveArtifactToolCallInput {
  toolName: string;
  arguments: Record<string, unknown>;
  artifactTitle: string;
  allowedByArtifactRule: boolean;
  /** `artifact_…` id chosen by the caller so it can report progress before the call ends. */
  toolCallId?: string;
}

export interface LiveArtifactToolCallOutput {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

const MAX_RESULT_CHARS = 256 * 1024;

/** Tools that schedule prompts for later model turns in this task. */
const SCHEDULING_TOOL_NAMES: ReadonlySet<string> = new Set(["CronCreate", "CronUpdate"]);

/**
 * Whether a page may call this tool at all (specs/live-artifacts.md, "Call tools"). A tool that
 * runs other tools or hands the page's text to a model as instructions (a subagent, a RunCode
 * program, a workflow, a scheduled prompt) is refused: its inner calls would be ordinary calls of
 * the task, under the task's mode and rules (Full access included), not page calls that ask.
 */
export function isLiveArtifactCallableTool(entry: ToolEntry): boolean {
  const name = entry.metadata.name;
  if (entry.metadata.compatibilityAliasOf) return false;
  if (entry.metadata.requiresUserInteraction === true || entry.requiresUserInteraction === true) return false;
  if (entry.metadata.invokesTools === true) return false;
  if (PROGRAM_EXCLUDED_TOOL_NAMES.has(name) || SCHEDULING_TOOL_NAMES.has(name)) return false;
  return true;
}

function errorResult(message: string): LiveArtifactToolCallOutput {
  return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * Runs a tool call a live artifact requested. Only a registered tool that needs no user interaction
 * is accepted. The call goes through the session's normal executor (hooks, project rules, plan mode,
 * secret reads), and the permission flow forces the approval prompt for it
 * (`applyLiveArtifactPermission`), so Full access never applies.
 */
export async function executeLiveArtifactToolCall(
  this: AgentRuntimeInternal,
  input: LiveArtifactToolCallInput,
): Promise<LiveArtifactToolCallOutput> {
  const entry = this.registry.get(input.toolName);
  if (!entry || entry.metadata.compatibilityAliasOf) {
    return errorResult(`Tool ${input.toolName} is not available in this task`);
  }
  if (!isLiveArtifactCallableTool(entry)) {
    return errorResult(`Tool ${input.toolName} cannot be called from a page`);
  }
  const toolCall: ToolCall = {
    id: input.toolCallId?.startsWith(LIVE_ARTIFACT_CALL_PREFIX)
      ? input.toolCallId
      : `${LIVE_ARTIFACT_CALL_PREFIX}${crypto.randomUUID()}`,
    name: input.toolName,
    input: input.arguments,
  } as ToolCall;
  const release = markLiveArtifactToolCall(toolCall.id, {
    artifactTitle: input.artifactTitle,
    allowedByArtifactRule: input.allowedByArtifactRule === true,
  });
  try {
    const schedule = await this.scheduleTools([toolCall]);
    const { results } = await this.executeTools([toolCall], schedule);
    const result = results[0];
    if (!result) return errorResult("The tool did not run");
    if (!result.success) return errorResult(result.error?.message ?? "The tool call failed");
    return boundText(resultText(result.modelContent, result.output));
  } finally {
    release();
  }
}

function resultText(modelContent: unknown, output: unknown): string {
  if (typeof modelContent === "string") return modelContent;
  if (Array.isArray(modelContent)) {
    const texts = modelContent
      .filter(
        (block): block is { type: "text"; text: string } =>
          typeof block === "object" &&
          block !== null &&
          (block as { type?: unknown }).type === "text" &&
          typeof (block as { text?: unknown }).text === "string",
      )
      .map((block) => block.text);
    if (texts.length > 0) return texts.join("\n");
  }
  if (typeof output === "string") return output;
  try {
    return JSON.stringify(output ?? null);
  } catch {
    return "";
  }
}

function boundText(text: string): LiveArtifactToolCallOutput {
  if (text.length > MAX_RESULT_CHARS) {
    return { content: [{ type: "text", text: `${text.slice(0, MAX_RESULT_CHARS - 64)}\n[Result truncated for the page]` }] };
  }
  return { content: [{ type: "text", text }] };
}
