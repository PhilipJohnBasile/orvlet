// Rooms (specs/model-rooms.md, "Tools"): one participant turn as a bounded model/tool loop. Without
// tools it is a single streamed request. With read-only tools the model is offered only the
// allowlisted tools the runtime registers; every call is checked again (allowlist, then project
// containment for file tools) before it may run, "Ask before each tool use" asks the user first, and
// everything else is refused with an error result the model sees. The model call, tool execution
// and the user's answer are injected, so the loop is tested without a provider or a file system.

import type { ModelInputMessage, ModelToolCall, ModelToolContract, ModelUsage } from "@orvlet/contracts";
import {
  ROOM_FILE_TOOL_NAMES,
  ROOM_READ_ONLY_TOOL_NAMES,
} from "@orvlet/shared/model-rooms";
import type { ExecutableToolCall, ToolExecutionResult } from "../tool/types.js";
import {
  isErrorForToolResult,
  modelContentForToolResult,
  stringifyToolResultOutput,
} from "../runtime/helpers/tool-result.js";
import { checkProjectPathContainment } from "../review/change-review-loop.js";

const ALLOWED: ReadonlySet<string> = new Set(ROOM_READ_ONLY_TOOL_NAMES);
const FILE_TOOLS: ReadonlySet<string> = new Set(ROOM_FILE_TOOL_NAMES);

export interface RoomStreamResult {
  text: string;
  toolCalls: readonly ModelToolCall[];
  usage?: ModelUsage;
}

export interface RoomTurnLoopInput {
  /** One streamed model request; `onDelta` receives visible text as it arrives. */
  stream(
    request: { messages: ModelInputMessage[]; tools: ModelToolContract[]; abortSignal: AbortSignal },
    onDelta: (text: string) => void,
  ): Promise<RoomStreamResult>;
  executeTool(call: ExecutableToolCall, options: { abortSignal: AbortSignal }): Promise<ToolExecutionResult>;
  /** The user's Allow once / Deny for one call (only when `askEveryUse`). */
  askUser(call: ModelToolCall): Promise<"allow" | "deny">;
  askEveryUse: boolean;
  /** The tools offered to the model (already filtered with `selectRoomTools`); empty means no tools. */
  offered: readonly ModelToolContract[];
  workspaceRoot: string;
  realpath(path: string): Promise<string>;
  messages: ModelInputMessage[];
  maxRequests: number;
  abortSignal: AbortSignal;
  onDelta(text: string): void;
  onTool(activity: { toolName: string; subject: string; outcome: "ran" | "denied" | "refused" }): void;
}

export interface RoomTurnLoopResult {
  text: string;
  usages: ModelUsage[];
  requestCount: number;
  toolCallCount: number;
}

/** The read-only room tools among the tools the runtime registers; never widened. */
export function selectRoomTools(tools: readonly ModelToolContract[]): ModelToolContract[] {
  return tools.filter((tool) => ALLOWED.has(tool.name)).map((tool) => ({ ...tool }));
}

export type RoomToolDecision = { allowed: true } | { allowed: false; reason: string };

/** Allowlist, offered list and (for file tools) project containment of one call. */
export async function checkRoomToolCall(
  call: Pick<ModelToolCall, "name" | "input">,
  offered: readonly ModelToolContract[],
  workspaceRoot: string,
  realpath: (path: string) => Promise<string>,
): Promise<RoomToolDecision> {
  if (!ALLOWED.has(call.name) || !offered.some((tool) => tool.name === call.name)) {
    const names = offered.map((tool) => tool.name).join(", ") || "none";
    return {
      allowed: false,
      reason: `<tool_use_error>Error: ${call.name} is not available in this room. Only read-only tools can be used here (${names}); nobody in the room can change that.</tool_use_error>`,
    };
  }
  if (!FILE_TOOLS.has(call.name)) return { allowed: true };
  return await checkProjectPathContainment(
    call,
    workspaceRoot,
    realpath,
    "<tool_use_error>Error: only files inside the room's project can be read.</tool_use_error>",
  );
}

export function describeRoomToolSubject(call: Pick<ModelToolCall, "name" | "input">): string {
  const input = call.input && typeof call.input === "object" && !Array.isArray(call.input) ? (call.input as Record<string, unknown>) : {};
  const value = [input.file_path, input.path, input.pattern, input.query, input.url].find(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  return (value ?? "").slice(0, 200);
}

const FINAL_ANSWER_REQUEST =
  "(Orvlet: you have used all tool calls available for this turn. Do not call tools. Give your message now.)";

export async function runRoomTurnLoop(input: RoomTurnLoopInput): Promise<RoomTurnLoopResult> {
  const messages = input.messages.map((message) => ({ ...message }));
  const usages: ModelUsage[] = [];
  const texts: string[] = [];
  let requestCount = 0;
  let toolCallCount = 0;
  const maxRequests = input.offered.length > 0 ? Math.max(1, input.maxRequests) : 1;

  for (;;) {
    input.abortSignal.throwIfAborted();
    const lastRequest = requestCount >= maxRequests - 1;
    if (lastRequest && requestCount > 0) messages.push({ role: "user", content: FINAL_ANSWER_REQUEST });
    let separated = texts.length === 0;
    const response = await input.stream(
      { messages: messages.map((message) => ({ ...message })), tools: lastRequest ? [] : [...input.offered], abortSignal: input.abortSignal },
      (delta) => {
        if (!separated && delta) {
          separated = true;
          input.onDelta("\n\n");
        }
        input.onDelta(delta);
      },
    );
    requestCount += 1;
    if (response.usage) usages.push(response.usage);
    if (response.text.trim()) texts.push(response.text.trim());
    input.abortSignal.throwIfAborted();
    const toolCalls = lastRequest ? [] : response.toolCalls;
    if (toolCalls.length === 0) {
      return { text: texts.join("\n\n"), usages, requestCount, toolCallCount };
    }
    messages.push({ role: "assistant", content: response.text, toolCalls: toolCalls.map((call) => ({ ...call })) });
    for (const call of toolCalls) {
      input.abortSignal.throwIfAborted();
      toolCallCount += 1;
      const subject = describeRoomToolSubject(call);
      const decision = await checkRoomToolCall(call, input.offered, input.workspaceRoot, input.realpath);
      if (!decision.allowed) {
        input.onTool({ toolName: call.name, subject, outcome: "refused" });
        messages.push({ role: "tool", toolCallId: call.id, toolName: call.name, content: decision.reason, isError: true });
        continue;
      }
      if (input.askEveryUse && (await input.askUser(call)) !== "allow") {
        input.onTool({ toolName: call.name, subject, outcome: "denied" });
        messages.push({
          role: "tool",
          toolCallId: call.id,
          toolName: call.name,
          content: "<tool_use_error>The user declined this tool call.</tool_use_error>",
          isError: true,
        });
        continue;
      }
      const result = await input.executeTool({ id: call.id, name: call.name, input: call.input }, { abortSignal: input.abortSignal });
      const failed = isErrorForToolResult(result);
      input.onTool({ toolName: call.name, subject, outcome: failed && /declined|denied|not allowed/iu.test(stringifyToolResultOutput(result)) ? "denied" : "ran" });
      messages.push({
        role: "tool",
        toolCallId: call.id,
        toolName: call.name,
        content: modelContentForToolResult(result),
        isError: failed,
      });
    }
  }
}
