// Tool-call shim for models in Text tool calling mode (specs/local-model-agent-aids.md
// "Tool calling"). Wraps a model executor: requests carry no tool definitions, the tools are
// described in the system prompt, and tool calls are parsed from the reply text and emitted as
// ordinary tool-call events, so the runtime's executor, approvals and hooks handle them unchanged.

import { randomUUID } from "node:crypto";
import {
  getCurrentModelInvocationContext,
  type ModelInputMessage,
  type ModelStreamEvent,
  type ModelTextResult,
  type ModelToolCall,
  type ModelToolContract,
} from "@orvlet/contracts";
import {
  RESULT_OPEN_PREFIX,
  coerceTextToolArguments,
  projectMessagesForTextToolCalls,
  renderTextToolInstructions,
  textProtocolTools,
  textToolCallCorrection,
} from "./text-tool-calls.js";
import {
  findTextToolCallMarker,
  indexOutsideJsonStrings,
  parseTextToolCalls,
  partialTextToolCallMarkerLength,
  type ParsedTextToolCall,
  type TextToolCallParse,
} from "./text-tool-call-parser.js";

/** How many times one request asks the model to repair an unusable tool call. */
export const TEXT_TOOL_CALL_MAX_CORRECTIONS = 2;

interface TextToolCallRequest {
  messages: ModelInputMessage[];
  tools?: ModelToolContract[];
}

export interface TextToolCallExecutor<Request extends TextToolCallRequest> {
  generateText(request: Request): Promise<ModelTextResult>;
  streamText(request: Request): AsyncIterable<ModelStreamEvent>;
}

export function withTextToolCalls<Request extends TextToolCallRequest>(
  inner: TextToolCallExecutor<Request>,
): TextToolCallExecutor<Request> {
  return {
    generateText: (request) => generateWithTextToolCalls(inner, request),
    streamText: (request) => streamWithTextToolCalls(inner, request),
  };
}

interface PreparedRequest<Request> {
  readonly toolNames: readonly string[];
  /** Names the runtime's gate allows beyond the request's tools (deferred tools). */
  readonly callableNames: readonly string[];
  readonly schemas: ReadonlyMap<string, unknown>;
  readonly request: (messages: ModelInputMessage[]) => Request;
  readonly messages: ModelInputMessage[];
}

function prepare<Request extends TextToolCallRequest>(
  request: Request,
): PreparedRequest<Request> | undefined {
  const tools = textProtocolTools(request.tools);
  if (tools.length === 0) return undefined;
  return {
    toolNames: tools.map((tool) => tool.name),
    callableNames: getCurrentModelInvocationContext()?.callableToolNames ?? [],
    schemas: new Map(tools.map((tool) => [tool.name, tool.inputSchema])),
    messages: projectMessagesForTextToolCalls(request.messages, renderTextToolInstructions(tools)),
    request: (messages) => ({ ...request, messages, tools: undefined, toolChoice: undefined }),
  };
}

/**
 * A request without tools (compaction, titles) is never parsed for calls, but its history is still
 * sent in the text form: this model does not take native tool-call history.
 */
function withoutTools<Request extends TextToolCallRequest>(request: Request): Request {
  return {
    ...request,
    tools: undefined,
    messages: projectMessagesForTextToolCalls(request.messages, ""),
  };
}

type Usage = ModelTextResult["usage"];

/** Usage of every attempt of the request, so a correction's tokens are not lost. */
function addUsage(total: Usage | undefined, next: Usage | undefined): Usage | undefined {
  if (!total) return next;
  if (!next) return total;
  const sum = (a: number | undefined, b: number | undefined) =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  const fields = [
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "reasoningTokens",
  ] as const;
  const result: Record<string, unknown> = { ...next };
  for (const field of fields) {
    const value = sum(total[field], next[field]);
    if (value !== undefined) result[field] = value;
  }
  return result as Usage;
}

async function generateWithTextToolCalls<Request extends TextToolCallRequest>(
  inner: TextToolCallExecutor<Request>,
  request: Request,
): Promise<ModelTextResult> {
  const prepared = prepare(request);
  if (!prepared) return inner.generateText(withoutTools(request));
  let messages = prepared.messages;
  let earlierUsage: Usage | undefined;
  for (let attempt = 0; ; attempt += 1) {
    const reply = await inner.generateText(prepared.request(messages));
    const usage = addUsage(earlierUsage, reply.usage);
    const result = usage === undefined ? reply : { ...reply, usage };
    const parsed = parseReply(result.text, prepared, result.finishReason);
    if (shouldCorrect(parsed, attempt, result.finishReason)) {
      messages = withCorrection(messages, result.text, parsed.reason);
      earlierUsage = usage;
      continue;
    }
    if (parsed.kind !== "calls") return result;
    return {
      ...result,
      text: parsed.text,
      finishReason: "tool-calls",
      toolCalls: [...(result.toolCalls ?? []), ...parsed.calls.map((call) => toToolCall(call, prepared.schemas))],
    };
  }
}

async function* streamWithTextToolCalls<Request extends TextToolCallRequest>(
  inner: TextToolCallExecutor<Request>,
  request: Request,
): AsyncGenerator<ModelStreamEvent> {
  const prepared = prepare(request);
  if (!prepared) {
    yield* inner.streamText(withoutTools(request));
    return;
  }
  const textId = `text-${randomUUID()}`;
  let textOpen = false;
  let started = false;
  let messages = prepared.messages;
  let shown = "";
  let earlierUsage: Usage | undefined;
  const emitText = function* (text: string): Generator<ModelStreamEvent> {
    if (text.length === 0) return;
    if (!textOpen) {
      textOpen = true;
      yield { type: "text_start", id: textId };
    }
    shown += text;
    yield { type: "text_delta", id: textId, text };
  };
  /**
   * Text of a correction attempt: the model usually repeats what it already wrote before the
   * call, which was shown from the first attempt. Only text that was not shown yet is emitted.
   */
  const retryText = (text: string, isCallReply: boolean): string => {
    const already = shown.trim();
    if (already.length === 0) return text;
    const trimmed = text.trimStart();
    if (trimmed.startsWith(already)) return trimmed.slice(already.length);
    return isCallReply ? "" : `\n\n${trimmed}`;
  };

  for (let attempt = 0; ; attempt += 1) {
    // A correction attempt is held back entirely and deduplicated against the text shown so far.
    const scanner = new TextToolCallScanner(attempt > 0);
    let finish: Extract<ModelStreamEvent, { type: "finish" }> | undefined;
    for await (const event of inner.streamText(prepared.request(messages))) {
      if (event.type === "text_delta") {
        yield* emitText(scanner.push(event.text));
        if (scanner.inventedResultAfterCall(prepared.toolNames)) {
          // The calls are complete and the model has started inventing their results: stop
          // reading, which ends the request, instead of waiting for the output limit.
          finish = { type: "finish", finishReason: "tool-calls", usage: {} };
          break;
        }
        continue;
      }
      switch (event.type) {
        case "start":
          if (!started) {
            started = true;
            yield event;
          }
          break;
        case "text_start":
        case "text_end":
          // The shim owns the text block: held-back text is released after the reply ends.
          break;
        case "finish":
          finish = event;
          break;
        default:
          yield event;
      }
    }
    if (!finish) {
      // The inner stream ended without a finish event; release what was held and stop.
      yield* emitText(scanner.held());
      if (textOpen) yield { type: "text_end", id: textId };
      return;
    }
    const usage = addUsage(earlierUsage, finish.usage);
    if (usage !== undefined) finish = { ...finish, usage };
    const parsed = parseReply(scanner.held(), prepared, finish.finishReason);
    if (shouldCorrect(parsed, attempt, finish.finishReason)) {
      messages = withCorrection(messages, scanner.all(), parsed.reason);
      earlierUsage = usage;
      continue;
    }
    const calls = parsed.kind === "calls" ? parsed.calls : [];
    const replyText = parsed.kind === "calls" ? parsed.text : scanner.held();
    yield* emitText(attempt > 0 ? retryText(replyText, calls.length > 0) : replyText);
    if (textOpen) {
      textOpen = false;
      yield { type: "text_end", id: textId };
    }
    for (const call of calls) {
      const toolCall = toToolCall(call, prepared.schemas);
      yield { type: "tool_input_start", id: toolCall.id, toolName: toolCall.name };
      yield { type: "tool_input_delta", id: toolCall.id, delta: JSON.stringify(toolCall.input) };
      yield { type: "tool_input_end", id: toolCall.id };
      yield { type: "tool_call", toolCall };
    }
    yield calls.length > 0 ? { ...finish, finishReason: "tool-calls" } : finish;
    return;
  }
}

/**
 * A reply cut off by the output limit is never executed: its last call may be incomplete (a Write
 * with half its content), so it stays text.
 */
function parseReply(
  text: string,
  prepared: Pick<PreparedRequest<unknown>, "toolNames" | "callableNames">,
  finishReason: string,
): TextToolCallParse {
  return finishReason === "length"
    ? { kind: "none", text }
    : parseTextToolCalls(text, prepared.toolNames, prepared.callableNames);
}

function shouldCorrect(
  parsed: TextToolCallParse,
  attempt: number,
  finishReason: string,
): parsed is Extract<TextToolCallParse, { kind: "invalid" }> {
  // A reply cut off by the output limit would be cut off again; keep it as text instead.
  return (
    parsed.kind === "invalid" &&
    attempt < TEXT_TOOL_CALL_MAX_CORRECTIONS &&
    finishReason !== "length"
  );
}

function withCorrection(
  messages: ModelInputMessage[],
  reply: string,
  reason: string,
): ModelInputMessage[] {
  return [
    ...messages,
    { role: "assistant", content: reply },
    { role: "user", content: textToolCallCorrection(reason) },
  ];
}

/**
 * Tool-call ids stay within 40 characters (some providers and chat templates reject longer ids):
 * `call_` and 32 hex digits of a random UUID, unique like the UUID.
 */
export function textToolCallId(): string {
  return `call_${randomUUID().replace(/-/g, "")}`;
}

function toToolCall(call: ParsedTextToolCall, schemas: ReadonlyMap<string, unknown>): ModelToolCall {
  return {
    id: textToolCallId(),
    name: call.name,
    input: coerceTextToolArguments(call.input, schemas.get(call.name)),
  };
}

/**
 * Streams reply text through until something that may start a tool call appears; from there on
 * the text is held back for parsing when the reply ends.
 */
export class TextToolCallScanner {
  private text = "";
  private released = 0;
  private holding: boolean;
  private checkedUpTo = 0;

  /** `holdAll` holds the whole reply back (a correction attempt, emitted after it ends). */
  constructor(holdAll = false) {
    this.holding = holdAll;
  }

  /** Adds a delta and returns the text that can be shown now. */
  push(delta: string): string {
    this.text += delta;
    if (this.holding) return "";
    const pending = this.text.slice(this.released);
    const marker = findTextToolCallMarker(pending);
    let releasable: number;
    if (marker >= 0) {
      this.holding = true;
      releasable = marker;
    } else {
      releasable = pending.length - partialTextToolCallMarkerLength(pending);
    }
    const out = pending.slice(0, releasable);
    this.released += releasable;
    return out;
  }

  /**
   * True once the held text has a usable call followed by `<tool_result`: everything the model
   * writes from there on is an invented result.
   */
  inventedResultAfterCall(toolNames: readonly string[]): boolean {
    if (!this.holding) return false;
    const held = this.held();
    const candidate = held.indexOf(RESULT_OPEN_PREFIX, Math.max(0, this.checkedUpTo - 12));
    this.checkedUpTo = held.length;
    if (candidate < 0) return false;
    // `<tool_result` inside a JSON string of a call (file content quoting the protocol) is content.
    const marker = findTextToolCallMarker(held);
    const invented = marker < 0 ? -1 : indexOutsideJsonStrings(held, RESULT_OPEN_PREFIX, marker);
    if (invented < 0) return false;
    return parseTextToolCalls(held.slice(0, invented), toolNames).kind === "calls";
  }

  /** Text not yet shown. */
  held(): string {
    return this.text.slice(this.released);
  }

  /** The whole reply. */
  all(): string {
    return this.text;
  }
}
