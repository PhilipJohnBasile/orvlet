// The reply side of extension model providers (specs/extensions-model-providers.md, "Request" and
// "Reply"): the frozen request copy the extension receives, the runtime validation of every event it
// yields, the reply limits and the mapping to the runtime's stream events.
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type {
  ModelEvent,
  ModelInputMessage,
  ModelMessageContentBlock,
  ModelOptions,
  ModelRequest,
  ModelResult,
  ModelToolCall,
  ModelUsage,
} from "@orvlet/contracts";
import { cloneJson } from "./error-log.js";
import type { ExtensionModelRegistration } from "./registrations.js";

export const EXTENSION_MODEL_EVENT_TEXT_MAX_CHARS = 1024 * 1024;
export const EXTENSION_MODEL_REPLY_TEXT_MAX_CHARS = 4 * 1024 * 1024;
export const EXTENSION_MODEL_TOOL_CALLS_MAX = 128;
const TOOL_INPUT_MAX_CHARS = 1024 * 1024;

const textEventSchema = z
  .object({ type: z.literal("text"), text: z.string().max(EXTENSION_MODEL_EVENT_TEXT_MAX_CHARS) })
  .strict();
const reasoningEventSchema = z
  .object({ type: z.literal("reasoning"), text: z.string().max(EXTENSION_MODEL_EVENT_TEXT_MAX_CHARS) })
  .strict();
const toolCallEventSchema = z
  .object({
    type: z.literal("tool_call"),
    id: z.string().min(1).max(200).optional(),
    name: z.string().min(1).max(128),
    input: z.record(z.string(), z.unknown()),
  })
  .strict();
const finishEventSchema = z
  .object({
    type: z.literal("finish"),
    reason: z.enum(["stop", "length", "tool_calls"]).optional(),
    usage: z
      .object({
        inputTokens: z.number().int().nonnegative().optional(),
        outputTokens: z.number().int().nonnegative().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
const providerEventSchema = z.discriminatedUnion("type", [
  textEventSchema,
  reasoningEventSchema,
  toolCallEventSchema,
  finishEventSchema,
]);
export type ProviderEvent = z.infer<typeof providerEventSchema>;

export class ExtensionReplyError extends Error {
  /**
   * @param reason why the reply failed, shown in the turn's error
   * @param recorded whether the extension call wrapper already put it in the extension's error log
   * @param silent whether the extension stopped answering (its iterator is stuck, so it is not returned)
   */
  constructor(
    readonly reason: string,
    readonly recorded = false,
    readonly silent = false,
  ) {
    super(reason);
    this.name = "ExtensionReplyError";
  }
}

export function describeReplyError(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 2_000);
  return String(error).slice(0, 2_000);
}

/**
 * The turn's error must not look like a transient transport failure: the runtime retries those,
 * and an extension provider is never retried. The full reason stays in the extension's error log.
 */
export function withoutRetryWords(reason: string): string {
  return reason
    .replace(/\btimed out\b/giu, "ran out of time")
    .replace(/\btime-?outs?\b/giu, "time limit")
    .replace(/\bstream (?:idle|stalled)\b/giu, "stream paused")
    .replace(/\b(?:ECONNRESET|EPIPE|ETIMEDOUT)\b/gu, "connection error");
}

export function readIterable(value: unknown): { open: () => unknown } | undefined {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
  const record = value as { [Symbol.asyncIterator]?: unknown; [Symbol.iterator]?: unknown };
  const asyncOpen = record[Symbol.asyncIterator];
  if (typeof asyncOpen === "function") return { open: () => (asyncOpen as () => unknown).call(value) };
  const syncOpen = record[Symbol.iterator];
  if (typeof syncOpen === "function") return { open: () => (syncOpen as () => unknown).call(value) };
  return undefined;
}

export function parseProviderEvent(value: unknown): ProviderEvent {
  // A JSON copy leaves the extension's realm and drops anything that is not data.
  const copy = cloneJson(value);
  const parsed = providerEventSchema.safeParse(copy);
  if (!parsed.success) {
    const type =
      copy !== null && typeof copy === "object" && typeof (copy as { type?: unknown }).type === "string"
        ? `"${(copy as { type: string }).type}"`
        : "without a type";
    throw new ExtensionReplyError(`it sent an invalid event ${type}.`);
  }
  if (parsed.data.type === "tool_call" && JSON.stringify(parsed.data.input).length > TOOL_INPUT_MAX_CHARS) {
    throw new ExtensionReplyError(
      `the input of the tool call ${parsed.data.name} has more than ${TOOL_INPUT_MAX_CHARS.toLocaleString("en-US")} characters as JSON.`,
    );
  }
  return parsed.data;
}

/** Turns validated provider events into the runtime's stream events and enforces the reply limits. */
export class ReplyAssembler {
  #textChars = 0;
  #toolCalls = 0;
  #toolCallIds = new Set<string>();
  #open: { kind: "text" | "reasoning"; id: string } | undefined;
  #blockCount = 0;
  readonly #callPrefix = `call_${randomBytes(6).toString("hex")}`;

  check(event: ProviderEvent, maxChars: number): void {
    if (event.type === "text" || event.type === "reasoning") {
      this.#textChars += event.text.length;
      if (this.#textChars > maxChars) {
        throw new ExtensionReplyError(`its reply has more than ${maxChars.toLocaleString("en-US")} characters.`);
      }
    } else if (event.type === "tool_call") {
      this.#toolCalls += 1;
      if (this.#toolCalls > EXTENSION_MODEL_TOOL_CALLS_MAX) {
        throw new ExtensionReplyError(`its reply has more than ${EXTENSION_MODEL_TOOL_CALLS_MAX} tool calls.`);
      }
    }
  }

  *apply(event: Exclude<ProviderEvent, { type: "finish" }>): Generator<ModelEvent> {
    if (event.type === "tool_call") {
      yield* this.#close();
      const id = event.id ?? `${this.#callPrefix}_${this.#toolCalls}`;
      if (this.#toolCallIds.has(id)) throw new ExtensionReplyError(`it repeated the tool call id ${id}.`);
      this.#toolCallIds.add(id);
      const toolCall: ModelToolCall = { id, name: event.name, input: event.input };
      yield { type: "tool_call", toolCall };
      return;
    }
    if (event.text.length === 0) return;
    if (this.#open?.kind !== event.type) {
      yield* this.#close();
      this.#blockCount += 1;
      const id = `${event.type}-${this.#blockCount}`;
      this.#open = { kind: event.type, id };
      yield event.type === "text" ? { type: "text_start", id } : { type: "reasoning_start", id };
    }
    const id = this.#open.id;
    yield event.type === "text"
      ? { type: "text_delta", id, text: event.text }
      : { type: "reasoning_delta", id, text: event.text };
  }

  *finish(event: Extract<ProviderEvent, { type: "finish" }> | undefined): Generator<ModelEvent> {
    yield* this.#close();
    const reason = event?.reason ?? (this.#toolCalls > 0 ? "tool_calls" : "stop");
    const usage: ModelUsage = {
      ...(event?.usage?.inputTokens === undefined ? {} : { inputTokens: event.usage.inputTokens }),
      ...(event?.usage?.outputTokens === undefined ? {} : { outputTokens: event.usage.outputTokens }),
    };
    if (usage.inputTokens !== undefined && usage.outputTokens !== undefined) {
      usage.totalTokens = usage.inputTokens + usage.outputTokens;
    }
    yield { type: "finish", finishReason: reason === "tool_calls" ? "tool-calls" : reason, usage };
  }

  *#close(): Generator<ModelEvent> {
    if (!this.#open) return;
    const { kind, id } = this.#open;
    this.#open = undefined;
    yield kind === "text" ? { type: "text_end", id } : { type: "reasoning_end", id };
  }
}

/** The request the extension receives: provider-neutral, detached, deeply frozen JSON. */
export function buildProviderRequest(
  registration: ExtensionModelRegistration,
  options: ModelOptions,
  request: ModelRequest,
): unknown {
  const maxOutputTokens = request.options?.maxOutputTokens ?? options.maxOutputTokens;
  const tools = registration.tools
    ? (request.tools ?? [])
        .filter((tool) => !tool.providerNative)
        .map((tool) => ({
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          inputSchema: tool.inputSchema,
        }))
    : [];
  const copy = cloneJson({
    model: registration.id,
    messages: request.messages.map(copyMessage),
    tools,
    ...(request.toolChoice === undefined ? {} : { toolChoice: request.toolChoice }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(request.responseJsonSchema === undefined ? {} : { responseJsonSchema: request.responseJsonSchema }),
  });
  deepFreeze(copy);
  return copy;
}

function copyMessage(message: ModelInputMessage): Record<string, unknown> {
  return {
    role: message.role,
    content: typeof message.content === "string" ? message.content : message.content.map(copyBlock),
    ...(message.toolCalls?.length
      ? { toolCalls: message.toolCalls.map((call) => ({ id: call.id, name: call.name, input: call.input })) }
      : {}),
    ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
    ...(message.toolName ? { toolName: message.toolName } : {}),
    ...(message.isError === undefined ? {} : { isError: message.isError }),
  };
}

function copyBlock(block: ModelMessageContentBlock): Record<string, unknown> {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "reasoning":
      return { type: "reasoning", text: block.text };
    case "image":
      return {
        type: "image",
        mediaType: block.mediaType,
        dataUrl: block.dataUrl,
        ...(block.detail ? { detail: block.detail } : {}),
      };
    case "video":
      return { type: "video", mediaType: block.mediaType, dataUrl: block.dataUrl };
    case "file":
      return {
        type: "file",
        mediaType: block.mediaType,
        ...(block.name ? { name: block.name } : {}),
        ...(block.uri ? { uri: block.uri } : {}),
        ...(block.dataUrl ? { dataUrl: block.dataUrl } : {}),
        ...(block.text === undefined ? {} : { text: block.text }),
      };
    case "resource_link":
      return {
        type: "resource_link",
        uri: block.uri,
        ...(block.name ? { name: block.name } : {}),
        ...(block.title ? { title: block.title } : {}),
      };
  }
}

function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) deepFreeze(child);
  Object.freeze(value);
}

/** `generateText` on an extension model: the same validated stream, collected. */
export async function collectExtensionModelResult(events: AsyncIterable<ModelEvent>): Promise<ModelResult> {
  let text = "";
  const reasoning: Array<{ type: "reasoning"; text: string }> = [];
  const toolCalls: ModelToolCall[] = [];
  let finishReason = "stop";
  let usage: ModelUsage = {};
  for await (const event of events) {
    if (event.type === "text_delta") text += event.text;
    else if (event.type === "reasoning_start") reasoning.push({ type: "reasoning", text: "" });
    else if (event.type === "reasoning_delta") {
      const last = reasoning.at(-1);
      if (last) last.text += event.text;
      else reasoning.push({ type: "reasoning", text: event.text });
    } else if (event.type === "tool_call") toolCalls.push(event.toolCall);
    else if (event.type === "finish") {
      finishReason = event.finishReason;
      usage = event.usage;
    }
  }
  return {
    text,
    finishReason,
    usage,
    ...(reasoning.length > 0 ? { reasoning } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
  };
}
