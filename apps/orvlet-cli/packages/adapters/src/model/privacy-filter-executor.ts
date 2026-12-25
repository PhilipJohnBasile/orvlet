// Privacy filter around a model executor (specs/privacy-filter.md, "Where it runs"): masks every
// outbound text before the provider transport and restores minted placeholders in the answer, the
// reasoning and tool calls. Fails closed: a masking error means the request is not sent.
import {
  ModelErrorCode,
  ModelFailureReason,
  ModelProtocolError,
  getCurrentModelInvocationContext,
  runWithModelInvocationContext,
  type ModelEvent,
  type ModelInputMessage,
  type ModelMessageContent,
  type ModelMessageContentBlock,
  type ModelPrivacyFilterInvocation,
  type ModelPrivacyNeuralReport,
  type ModelResult,
} from "@orvlet/contracts";
import { StreamingPlaceholderUnmasker, registerPrivacyFilterEgressGuard } from "@orvlet/shared/privacy-filter";
import type { ModelExecutionRequest, ModelExecutor } from "./model.js";
import {
  privacyFilterTaskStore,
  type PrivacyFilterMaskOptions,
  type PrivacyFilterTask,
  type PrivacyFilterTaskStore,
} from "./privacy-filter-store.js";

/** Most placeholders reported for one request. */
const MAX_REPORTED_PLACEHOLDERS = 500;
const MAX_DEPTH = 64;

export function withPrivacyFilter(
  executor: ModelExecutor,
  options: PrivacyFilterMaskOptions,
  store: PrivacyFilterTaskStore = privacyFilterTaskStore,
): ModelExecutor {
  // A tool that sends its input off this Mac gets the placeholders back (specs/privacy-filter.md,
  // "Tool egress"). Registered with the first filtered executor, before any mapping can exist.
  registerPrivacyFilterEgressGuard(store.egressGuard);
  const begin = async (request: ModelExecutionRequest) => {
    const invocation = getCurrentModelInvocationContext()?.privacyFilter;
    const task = store.taskFor(
      invocation
        ? {
            sessionId: invocation.sessionId,
            ...(invocation.parentSessionId ? { parentSessionId: invocation.parentSessionId } : {}),
          }
        : undefined,
    );
    const placeholders = new Set<string>();
    if (options.neural) await runNeuralLane(request, task, options, invocation);
    let messages: ModelInputMessage[];
    try {
      messages = request.messages.map((message) => maskMessage(message, task, options, placeholders));
    } catch (error) {
      throw new ModelProtocolError(
        ModelErrorCode.InvalidModelRequest,
        error instanceof Error && error.message.startsWith("Privacy filter")
          ? error.message
          : "Privacy filter: the request could not be filtered, so it was not sent.",
        { reason: ModelFailureReason.InvalidRequest, retryable: false, source: "runtime" },
      );
    }
    if (placeholders.size > 0) {
      try {
        invocation?.report?.([...placeholders].slice(0, MAX_REPORTED_PLACEHOLDERS));
      } catch {
        // Reporting is display only; it never fails the request.
      }
    }
    return { task, request: { ...request, messages } };
  };

  return {
    async generateText(request): Promise<ModelResult> {
      const prepared = await begin(request);
      const result = await runWithModelInvocationContext(
        { ...getCurrentModelInvocationContext(), privacyFilterActive: true },
        () => executor.generateText(prepared.request),
      );
      return unmaskResult(result, prepared.task, request.responseJsonSchema !== undefined);
    },
    streamText(request): AsyncIterable<ModelEvent> {
      return filteredStream(executor, request, begin);
    },
  };
}

async function* filteredStream(
  executor: ModelExecutor,
  request: ModelExecutionRequest,
  begin: (request: ModelExecutionRequest) => Promise<{ task: PrivacyFilterTask; request: ModelExecutionRequest }>,
): AsyncGenerator<ModelEvent> {
  const prepared = await begin(request);
  const restorer = new StreamRestorer(prepared.task, request.responseJsonSchema !== undefined);
  const stream = runWithModelInvocationContext(
    { ...getCurrentModelInvocationContext(), privacyFilterActive: true },
    () => executor.streamText(prepared.request),
  );
  for await (const event of stream) {
    yield* restorer.accept(event);
  }
  // A stream that ends without end events still releases what it held.
  yield* restorer.flushAll();
}

/**
 * The neural lane (specs/privacy-filter.md, "Neural detection"): every outbound text the task has not
 * looked at yet goes to the local token classifier once. If the classifier cannot run, nothing is
 * cached as checked, the turn is told the lane did not run, and the request is refused so nothing is
 * sent ("Failure: don't send", the default). Only with `requireDetection: false` is it masked by the
 * deterministic detectors alone and sent; never with less masking than the deterministic filter.
 */
async function runNeuralLane(
  request: ModelExecutionRequest,
  task: PrivacyFilterTask,
  options: PrivacyFilterMaskOptions,
  invocation: ModelPrivacyFilterInvocation | undefined,
): Promise<void> {
  const collected: string[] = [];
  const collector = {
    mask: (text: string) => {
      if (task.needsNeural(text)) collected.push(text);
      return { text, placeholders: [] };
    },
  } as unknown as PrivacyFilterTask;
  try {
    for (const message of request.messages) maskMessage(message, collector, options, new Set());
  } catch {
    // The masking pass below reports the same error and refuses the request.
    return;
  }
  const texts = [...new Set(collected)];
  if (texts.length === 0) {
    reportNeural(invocation, { status: "ran" });
    return;
  }
  try {
    const spans = await options.neural!.detector.detect(texts, request.abortSignal);
    texts.forEach((text, index) => task.rememberNeural(text, spans[index] ?? []));
    reportNeural(invocation, { status: "ran" });
  } catch (error) {
    if (request.abortSignal?.aborted) throw error;
    const reason = error instanceof Error ? error.message.slice(0, 300) : "The local model could not run.";
    reportNeural(invocation, { status: "unavailable", reason });
    if (options.neural!.requireDetection !== false) {
      throw new ModelProtocolError(
        ModelErrorCode.InvalidModelRequest,
        `Privacy filter: names, places and other identifiers could not be checked on this Mac (${reason}), so nothing was sent. ` +
          `Start the Orvlet Engine or turn off "Don't send if names can't be detected" for this provider.`,
        { reason: ModelFailureReason.InvalidRequest, retryable: false, source: "runtime" },
      );
    }
  }
}

function reportNeural(invocation: ModelPrivacyFilterInvocation | undefined, report: ModelPrivacyNeuralReport): void {
  try {
    invocation?.reportNeural?.(report);
  } catch {
    // Reporting is display only; it never fails the request.
  }
}

type Channel = "text" | "reasoning" | "tool";

/** Per-stream restoration state: one tail buffer per text, reasoning and tool-input stream. */
class StreamRestorer {
  private readonly buffers = new Map<string, StreamingPlaceholderUnmasker>();

  constructor(
    private readonly task: PrivacyFilterTask,
    private readonly jsonText: boolean,
  ) {}

  *accept(event: ModelEvent): Generator<ModelEvent> {
    switch (event.type) {
      case "text_delta": {
        const text = this.buffer("text", event.id).push(event.text);
        if (text) yield { ...event, text };
        return;
      }
      case "reasoning_delta": {
        const text = this.buffer("reasoning", event.id).push(event.text);
        if (text || event.providerMetadata) yield { ...event, text };
        return;
      }
      case "tool_input_delta": {
        const delta = this.buffer("tool", event.id).push(event.delta);
        if (delta) yield { ...event, delta };
        return;
      }
      case "text_end":
        yield* this.flush("text", event.id);
        yield event;
        return;
      case "reasoning_end":
        yield* this.flush("reasoning", event.id);
        yield event;
        return;
      case "tool_input_end":
        yield* this.flush("tool", event.id);
        yield event;
        return;
      case "tool_call":
        yield* this.flushAll();
        yield {
          ...event,
          toolCall: { ...event.toolCall, input: unmaskDeep(event.toolCall.input, this.task, 0) },
        };
        return;
      case "compact_stream_boundary":
        yield event;
        return;
      default:
        yield* this.flushAll();
        yield event;
    }
  }

  *flushAll(): Generator<ModelEvent> {
    for (const key of [...this.buffers.keys()]) {
      const [channel, id] = splitKey(key);
      yield* this.flush(channel, id === "" ? undefined : id);
    }
  }

  private *flush(channel: Channel, id: string | undefined): Generator<ModelEvent> {
    // Deltas may come without an id while the end event has one: release both.
    const keys = new Set([bufferKey(channel, id), bufferKey(channel, undefined)]);
    for (const key of keys) {
      const buffer = this.buffers.get(key);
      if (!buffer) continue;
      this.buffers.delete(key);
      const rest = buffer.flush();
      if (!rest) continue;
      const deltaId = splitKey(key)[1] || id;
      if (channel === "text") {
        yield { type: "text_delta", ...(deltaId ? { id: deltaId } : {}), text: rest };
      } else if (channel === "reasoning") {
        yield { type: "reasoning_delta", ...(deltaId ? { id: deltaId } : {}), text: rest };
      } else if (deltaId) {
        yield { type: "tool_input_delta", id: deltaId, delta: rest };
      }
    }
  }

  private buffer(channel: Channel, id: string | undefined): StreamingPlaceholderUnmasker {
    const key = bufferKey(channel, id);
    let buffer = this.buffers.get(key);
    if (!buffer) {
      buffer = new StreamingPlaceholderUnmasker(this.task.map, {
        json: channel === "tool" || (channel === "text" && this.jsonText),
      });
      this.buffers.set(key, buffer);
    }
    return buffer;
  }
}

function bufferKey(channel: Channel, id: string | undefined): string {
  return `${channel}\u0000${id ?? ""}`;
}

function splitKey(key: string): [Channel, string] {
  const index = key.indexOf("\u0000");
  return [key.slice(0, index) as Channel, key.slice(index + 1)];
}

function maskMessage(
  message: ModelInputMessage,
  task: PrivacyFilterTask,
  options: PrivacyFilterMaskOptions,
  placeholders: Set<string>,
): ModelInputMessage {
  const content = maskContent(message.content, task, options, placeholders);
  const toolCalls = message.toolCalls?.map((call) => {
    const input = maskDeep(call.input, task, options, placeholders, 0);
    return input === call.input ? call : { ...call, input };
  });
  const toolCallsChanged = toolCalls?.some((call, index) => call !== message.toolCalls![index]);
  if (content === message.content && !toolCallsChanged) return message;
  return { ...message, content, ...(toolCalls ? { toolCalls } : {}) };
}

function maskContent(
  content: ModelMessageContent,
  task: PrivacyFilterTask,
  options: PrivacyFilterMaskOptions,
  placeholders: Set<string>,
): ModelMessageContent {
  if (typeof content === "string") return maskText(content, task, options, placeholders);
  let changed = false;
  const blocks = content.map((block): ModelMessageContentBlock => {
    const next = maskBlock(block, task, options, placeholders);
    if (next !== block) changed = true;
    return next;
  });
  return changed ? blocks : content;
}

function maskBlock(
  block: ModelMessageContentBlock,
  task: PrivacyFilterTask,
  options: PrivacyFilterMaskOptions,
  placeholders: Set<string>,
): ModelMessageContentBlock {
  switch (block.type) {
    case "text":
    case "reasoning": {
      const text = maskText(block.text, task, options, placeholders);
      return text === block.text ? block : { ...block, text };
    }
    case "file": {
      if (block.text === undefined) return block;
      const text = maskText(block.text, task, options, placeholders);
      return text === block.text ? block : { ...block, text };
    }
    default:
      // Images, video, binary files and resource links are sent unchanged.
      return block;
  }
}

function maskText(
  text: string,
  task: PrivacyFilterTask,
  options: PrivacyFilterMaskOptions,
  placeholders: Set<string>,
): string {
  const result = task.mask(text, options);
  for (const placeholder of result.placeholders) placeholders.add(placeholder);
  return result.text;
}

function maskDeep(
  value: unknown,
  task: PrivacyFilterTask,
  options: PrivacyFilterMaskOptions,
  placeholders: Set<string>,
  depth: number,
): unknown {
  if (typeof value === "string") return maskText(value, task, options, placeholders);
  if (value === null || typeof value !== "object") return value;
  if (depth > MAX_DEPTH) {
    // Strings below the limit would be sent unmasked; fail closed instead.
    throw new Error(
      `Privacy filter: a tool call's arguments are nested more than ${MAX_DEPTH} levels deep, so the request was not sent.`,
    );
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const masked = maskDeep(item, task, options, placeholders, depth + 1);
      if (masked !== item) changed = true;
      return masked;
    });
    return changed ? next : value;
  }
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const masked = maskDeep(item, task, options, placeholders, depth + 1);
    if (masked !== item) changed = true;
    next[key] = masked;
  }
  return changed ? next : value;
}

function unmaskDeep(value: unknown, task: PrivacyFilterTask, depth: number): unknown {
  if (typeof value === "string") return task.map.unmask(value);
  if (depth > MAX_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => unmaskDeep(item, task, depth + 1));
  const next: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    next[key] = unmaskDeep(item, task, depth + 1);
  }
  return next;
}

function unmaskResult(result: ModelResult, task: PrivacyFilterTask, jsonText: boolean): ModelResult {
  if (task.map.size === 0) return result;
  return {
    ...result,
    text: task.map.unmask(result.text, { json: jsonText }),
    ...(result.reasoning
      ? { reasoning: result.reasoning.map((block) => ({ ...block, text: task.map.unmask(block.text) })) }
      : {}),
    ...(result.toolCalls
      ? {
          toolCalls: result.toolCalls.map((call) => ({
            ...call,
            input: unmaskDeep(call.input, task, 0),
          })),
        }
      : {}),
    ...(result.toolResults
      ? {
          toolResults: result.toolResults.map((toolResult) => ({
            ...toolResult,
            input: unmaskDeep(toolResult.input, task, 0),
            output: unmaskDeep(toolResult.output, task, 0),
          })),
        }
      : {}),
  };
}
