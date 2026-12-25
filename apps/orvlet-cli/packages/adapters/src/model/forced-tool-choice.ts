// Forced tool choice for models that reject it (specs/anthropic-5x-compatibility.md "Forced tool
// choice"): the request is sent with tool choice `auto` and an appended instruction naming the
// tool, the reply is validated, and an invalid reply is retried once, visibly, before failing.
import {
  ModelErrorCode,
  ModelFailureReason,
  ModelProtocolError,
  type Logger,
  type ModelEvent,
  type ModelInputMessage,
  type ModelToolCall,
  type ModelUsage,
} from "@orvlet/contracts";
import type { ModelExecutionRequest, ModelExecutor } from "./model.js";

export interface ForcedToolChoiceFallbackOptions {
  /** True for models under the Claude 5.x request rules; degrades forced tool choice proactively. */
  readonly enabled: boolean;
  /** True for Qwen models: degrades forced tool choice to auto + instruction when thinking mode is active and the server rejects forced tool choice with HTTP 400. */
  readonly qwenThinkingFallback?: boolean;
  /** The model's name in the error message. */
  readonly modelLabel: string;
  readonly logger?: Logger;
}

export function withForcedToolChoiceFallback(
  executor: ModelExecutor,
  options: ForcedToolChoiceFallbackOptions,
): ModelExecutor {
  if (!options.enabled && !options.qwenThinkingFallback) return executor;
  return {
    generateText: async (request) => {
      const allowed = forcedToolNames(request);
      if (!allowed) return executor.generateText(request);
      if (!options.enabled) {
        if (!isQwenThinkingActive(request)) return executor.generateText(request);
        try {
          return await executor.generateText(request);
        } catch (error) {
          if (!isForcedToolChoiceHttp400(error)) throw error;
          return runAutoFallbackGenerate(executor, request, allowed, options);
        }
      }
      return runAutoFallbackGenerate(executor, request, allowed, options);
    },
    streamText: (request) => {
      const allowed = forcedToolNames(request);
      if (!allowed) return executor.streamText(request);
      if (!options.enabled) {
        if (!isQwenThinkingActive(request)) return executor.streamText(request);
        return streamWithQwenThinkingFallback(executor, request, allowed, options);
      }
      return streamWithFallback(executor, request, allowed, options);
    },
  };
}

async function runAutoFallbackGenerate(
  executor: ModelExecutor,
  request: ModelExecutionRequest,
  allowed: readonly string[],
  options: ForcedToolChoiceFallbackOptions,
) {
  const first = await executor.generateText(asAutoRequest(request, allowed, 1));
  if (callsOnly(first.toolCalls, allowed)) return { ...first, appendedMessages: [instruction(allowed, 1)] };
  logRetry(options, allowed, first.toolCalls);
  const second = await executor.generateText(asAutoRequest(request, allowed, 2));
  if (callsOnly(second.toolCalls, allowed)) {
    return { ...second, usage: addUsage(first.usage, second.usage), appendedMessages: [instruction(allowed, 2)] };
  }
  throw missingToolCall(options.modelLabel, allowed);
}

async function* streamWithQwenThinkingFallback(
  executor: ModelExecutor,
  request: ModelExecutionRequest,
  allowed: readonly string[],
  options: ForcedToolChoiceFallbackOptions,
): AsyncGenerator<ModelEvent> {
  const buffered: ModelEvent[] = [];
  let sawContent = false;
  try {
    for await (const event of executor.streamText(request)) {
      if (event.type === "error" && !sawContent && isForcedToolChoiceHttp400(event.error)) {
        yield* streamWithFallback(executor, request, allowed, options);
        return;
      }
      if (
        event.type === "text_delta" ||
        event.type === "reasoning_delta" ||
        event.type === "tool_call"
      ) {
        sawContent = true;
      }
      buffered.push(event);
      yield event;
    }
  } catch (error) {
    if (!sawContent && buffered.length === 0 && isForcedToolChoiceHttp400(error)) {
      yield* streamWithFallback(executor, request, allowed, options);
      return;
    }
    throw error;
  }
}

function isQwenThinkingActive(request: ModelExecutionRequest): boolean {
  const level = request.options?.reasoningLevel;
  if (typeof level !== "string") return false;
  const normalized = level.trim().toLowerCase();
  return (
    normalized.length > 0 &&
    normalized !== "disabled" &&
    normalized !== "off" &&
    normalized !== "none" &&
    normalized !== "default"
  );
}

function isForcedToolChoiceHttp400(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    statusCode?: unknown;
    status?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  const status = candidate.statusCode ?? candidate.status;
  const message = typeof candidate.message === "string" ? candidate.message.toLowerCase() : "";
  if (status === 400 || message.includes("400") || message.includes("bad request")) {
    return (
      message.includes("tool_choice") ||
      message.includes("thinking") ||
      message.includes("reasoning") ||
      status === 400
    );
  }
  return candidate.cause !== undefined && candidate.cause !== error
    ? isForcedToolChoiceHttp400(candidate.cause)
    : false;
}

async function* streamWithFallback(
  executor: ModelExecutor,
  request: ModelExecutionRequest,
  allowed: readonly string[],
  options: ForcedToolChoiceFallbackOptions,
): AsyncGenerator<ModelEvent> {
  // Buffered per attempt so an invalid first reply never reaches the conversation.
  const first = await collect(executor.streamText(asAutoRequest(request, allowed, 1)));
  if (first.failed || callsOnly(first.toolCalls, allowed)) {
    for (const event of first.events) {
      yield event.type === "finish" ? { ...event, appendedMessages: [instruction(allowed, 1)] } : event;
    }
    return;
  }
  logRetry(options, allowed, first.toolCalls);
  const second = await collect(executor.streamText(asAutoRequest(request, allowed, 2)));
  if (!second.failed && !callsOnly(second.toolCalls, allowed)) {
    throw missingToolCall(options.modelLabel, allowed);
  }
  // Both attempts were billed: the retry's finish reports their combined usage.
  for (const event of second.events) {
    yield event.type === "finish"
      ? { ...event, usage: addUsage(first.usage, event.usage), appendedMessages: [instruction(allowed, 2)] }
      : event;
  }
}

async function collect(events: AsyncIterable<ModelEvent>): Promise<{
  events: ModelEvent[];
  toolCalls: ModelToolCall[];
  usage?: ModelUsage;
  failed: boolean;
}> {
  const buffered: ModelEvent[] = [];
  const toolCalls: ModelToolCall[] = [];
  let usage: ModelUsage | undefined;
  let failed = false;
  for await (const event of events) {
    buffered.push(event);
    if (event.type === "tool_call") toolCalls.push(event.toolCall);
    else if (event.type === "finish") usage = event.usage;
    else if (event.type === "error") failed = true;
  }
  return { events: buffered, toolCalls, ...(usage ? { usage } : {}), failed };
}

/** The tools a forced choice allows, or undefined when the request does not force one. */
function forcedToolNames(request: ModelExecutionRequest): readonly string[] | undefined {
  const choice = request.toolChoice;
  if (choice === "required") {
    const names = (request.tools ?? []).map((tool) => tool.name);
    return names.length > 0 ? names : undefined;
  }
  if (choice && typeof choice === "object" && choice.type === "tool") return [choice.toolName];
  return undefined;
}

function asAutoRequest(
  request: ModelExecutionRequest,
  allowed: readonly string[],
  attempt: 1 | 2,
): ModelExecutionRequest {
  // Appended after the history, so everything before it stays unchanged for replayed thinking.
  return { ...request, toolChoice: "auto", messages: [...request.messages, instruction(allowed, attempt)] };
}

/** The appended instruction; returned to the caller in `appendedMessages` to keep in its history. */
function instruction(allowed: readonly string[], attempt: 1 | 2): ModelInputMessage {
  return { role: "user", content: instructionText(allowed, attempt) };
}

function instructionText(allowed: readonly string[], attempt: 1 | 2): string {
  const named = allowed.length === 1 ? `the \`${allowed[0]}\` tool` : `one of these tools: ${allowed.map((name) => `\`${name}\``).join(", ")}`;
  // The retry does not show the model its first reply, so it does not refer to it.
  return attempt === 1
    ? `Respond only by calling ${named}. Do not answer in plain text.`
    : `Respond only by calling ${named} now; a reply without that tool call cannot be used.`;
}

function callsOnly(toolCalls: readonly ModelToolCall[] | undefined, allowed: readonly string[]): boolean {
  return (toolCalls?.length ?? 0) > 0 && toolCalls!.every((call) => allowed.includes(call.name));
}

function logRetry(
  options: ForcedToolChoiceFallbackOptions,
  allowed: readonly string[],
  toolCalls: readonly ModelToolCall[] | undefined,
): void {
  options.logger?.warn("The model did not call the required tool; retrying once with a clearer instruction", {
    module: "adapters.model",
    event: "model.forced_tool_choice.retry",
    model: options.modelLabel,
    requiredTools: [...allowed],
    calledTools: (toolCalls ?? []).map((call) => call.name),
  });
}

function missingToolCall(modelLabel: string, allowed: readonly string[]): ModelProtocolError {
  const named = allowed.length === 1 ? `the required tool \`${allowed[0]}\`` : "one of the required tools";
  return new ModelProtocolError(
    ModelErrorCode.InvalidModelResponse,
    `${modelLabel} did not call ${named}, even after one retry. This model does not accept forced tool use (tool_choice), so Orvlet asked for the tool in the prompt instead.`,
    { reason: ModelFailureReason.InvalidRequest, retryable: false, source: "provider", requiredTools: [...allowed] },
  );
}

function addUsage(first: ModelUsage | undefined, second: ModelUsage): ModelUsage {
  if (!first) return second;
  const sum = (a?: number, b?: number): number | undefined =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  const result: ModelUsage = { ...second };
  for (const key of ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const) {
    const value = sum(first[key], second[key]);
    if (value !== undefined) result[key] = value;
  }
  return result;
}
