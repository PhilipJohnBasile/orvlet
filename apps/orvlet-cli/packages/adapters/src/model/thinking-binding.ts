// Replayed thinking for Claude 5.x models (specs/anthropic-5x-compatibility.md "Replayed thinking
// blocks"). The API accepts a replayed thinking block only while the tools and every message before
// it are unchanged. Each block is recorded with a digest of the prefix it was produced after, and a
// block is replayed only when that digest equals the prefix it is sent after now.
import { createHash } from "node:crypto";
import type {
  Logger,
  ModelInputMessage,
  ModelMessageContentBlock,
  ModelReasoningContentBlock,
  ModelStreamEvent,
  ModelTextResult,
  ModelToolContract,
} from "@orvlet/contracts";
import { removeRejectedReasoning } from "./reasoning-history-normalization.js";

/** Provider-metadata namespace Orvlet adds to a reasoning block; provider SDKs ignore it. */
export const ORVLET_METADATA_KEY = "orvlet";
/** Field under {@link ORVLET_METADATA_KEY} holding the prefix digest. */
export const THINKING_PREFIX_FIELD = "thinkingPrefix";

/** Local message fields that never reach the provider and so are not part of the prefix. */
const LOCAL_KEYS = new Set(["cacheControl", "providerId", "modelId", "providerOptions", "providerMetadata", "source"]);

export interface ThinkingBindingProjection {
  readonly messages: ModelInputMessage[];
  /** Digest of the whole request prefix; recorded on the thinking blocks of the reply. */
  readonly prefixDigest: string;
  /** Index of each assistant message whose thinking was removed. */
  readonly strippedMessageIndexes: readonly number[];
}

/**
 * Keeps an assistant message's signed or redacted thinking only when its recorded digest equals the
 * digest of the prefix it is sent after in this request (the already-projected messages before it,
 * plus the tools). Other blocks of the message stay in place.
 */
export function projectBoundThinking(
  messages: readonly ModelInputMessage[],
  tools: readonly ModelToolContract[] | undefined,
  options: { readonly strip?: boolean } = {},
): ThinkingBindingProjection {
  const strip = options.strip !== false;
  let running = digest("tools", canonicalTools(tools));
  const out: ModelInputMessage[] = [];
  const stripped: number[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    let message = messages[index]!;
    if (strip && message.role === "assistant" && hasSignedReasoning(message)) {
      const recorded = recordedPrefixDigest(message);
      if (recorded !== running) {
        message = withoutSignedReasoning(message);
        stripped.push(index);
      }
    }
    out.push(message);
    running = digest(running, canonicalMessage(message));
  }
  return { messages: stripped.length === 0 ? [...messages] : out, prefixDigest: running, strippedMessageIndexes: stripped };
}

/**
 * Applies {@link projectBoundThinking} to a request and logs which assistant messages lost their
 * thinking; returns the request to send and the digest its reply's thinking is recorded with.
 */
export function bindReplayedThinking<Request extends { messages: ModelInputMessage[]; tools?: ModelToolContract[] }>(
  request: Request,
  context: {
    readonly providerId: string;
    readonly modelId: string;
    /** False when the API drops mismatched blocks itself: only the digest is computed. */
    readonly strip?: boolean;
    readonly logger?: Logger;
  },
): { request: Request; prefixDigest: string } {
  const bound = projectBoundThinking(request.messages, request.tools, { strip: context.strip !== false });
  if (bound.strippedMessageIndexes.length === 0) return { request, prefixDigest: bound.prefixDigest };
  context.logger?.info("Removed replayed thinking whose earlier history changed", {
    module: "adapters.model",
    event: "model.anthropic_5x.thinking_removed",
    providerId: context.providerId,
    modelId: context.modelId,
    messageIndexes: [...bound.strippedMessageIndexes],
  });
  return { request: { ...request, messages: bound.messages }, prefixDigest: bound.prefixDigest };
}

/** Adds the prefix digest to a reasoning event that carries Anthropic metadata. */
export function annotateReasoningEvent(event: ModelStreamEvent, prefixDigest: string): ModelStreamEvent {
  if (event.type !== "reasoning_start" && event.type !== "reasoning_delta" && event.type !== "reasoning_end") {
    return event;
  }
  const providerMetadata = withPrefixDigest(event.providerMetadata, prefixDigest);
  return providerMetadata === event.providerMetadata ? event : { ...event, providerMetadata };
}

/** Adds the prefix digest to the reasoning blocks of a non-streamed reply. */
export function annotateReasoningResult(result: ModelTextResult, prefixDigest: string): ModelTextResult {
  if (!result.reasoning?.length) return result;
  let changed = false;
  const reasoning = result.reasoning.map((block): ModelReasoningContentBlock => {
    const providerOptions = withPrefixDigest(block.providerOptions, prefixDigest);
    if (providerOptions === block.providerOptions) return block;
    changed = true;
    return { ...block, ...(providerOptions ? { providerOptions } : {}) };
  });
  return changed ? { ...result, reasoning } : result;
}

function withPrefixDigest(
  metadata: Record<string, unknown> | undefined,
  prefixDigest: string,
): Record<string, unknown> | undefined {
  if (!metadata || !asRecord(metadata.anthropic)) return metadata;
  return {
    ...metadata,
    [ORVLET_METADATA_KEY]: { ...asRecord(metadata[ORVLET_METADATA_KEY]), [THINKING_PREFIX_FIELD]: prefixDigest },
  };
}

function recordedPrefixDigest(message: ModelInputMessage): string | undefined {
  if (!Array.isArray(message.content)) return undefined;
  for (const block of message.content) {
    if (block.type !== "reasoning" || !isSignedReasoning(block)) continue;
    const value = asRecord(asRecord(block.providerOptions)?.[ORVLET_METADATA_KEY])?.[THINKING_PREFIX_FIELD];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function hasSignedReasoning(message: ModelInputMessage): boolean {
  return Array.isArray(message.content) && message.content.some((block) => block.type === "reasoning" && isSignedReasoning(block));
}

function withoutSignedReasoning(message: ModelInputMessage): ModelInputMessage {
  // Reuse the same signed-reasoning removal and ordered block normalization as signature repair
  // and signedReasoningReset so client-check stripping stays digest-identical across later resets.
  return removeRejectedReasoning([message])[0]!;
}

function isSignedReasoning(block: ModelReasoningContentBlock): boolean {
  const anthropic = asRecord(asRecord(block.providerOptions)?.anthropic);
  return (
    (typeof anthropic?.signature === "string" && anthropic.signature.length > 0) ||
    typeof anthropic?.redactedData === "string"
  );
}

function canonicalTools(tools: readonly ModelToolContract[] | undefined): unknown {
  // Sorted by name: Orvlet sends tools in a fixed order, and a reordering alone is not treated as a change.
  return [...(tools ?? [])].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((tool) => ({
    name: tool.name,
    description: tool.description ?? null,
    inputSchema: tool.inputSchema ?? null,
    strict: tool.strict ?? null,
    providerNative: tool.providerNative ?? null,
    deferLoading: tool.deferLoading ?? null,
  }));
}

function canonicalMessage(message: ModelInputMessage): unknown {
  const content =
    typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : message.content.flatMap((block) => canonicalBlock(block));
  return {
    role: message.role,
    content,
    toolCalls: (message.toolCalls ?? []).map((call) => ({ id: call.id, name: call.name, input: call.input ?? null })),
    toolCallId: message.toolCallId ?? null,
    toolName: message.toolName ?? null,
    isError: message.isError ?? null,
  };
}

function canonicalBlock(block: ModelMessageContentBlock): unknown[] {
  if (block.type === "reasoning") {
    if (!isSignedReasoning(block)) return []; // unsigned thinking is never sent to Anthropic
    const anthropic = asRecord(asRecord(block.providerOptions)?.anthropic);
    return [{ type: "reasoning", signature: anthropic?.signature ?? null, redactedData: anthropic?.redactedData ?? null }];
  }
  return [withoutLocalKeys(block)];
}

function withoutLocalKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutLocalKeys);
  const record = asRecord(value);
  if (!record) return value;
  return Object.fromEntries(
    Object.entries(record)
      .filter(([key, entry]) => !LOCAL_KEYS.has(key) && entry !== undefined)
      .map(([key, entry]) => [key, withoutLocalKeys(entry)]),
  );
}

function digest(previous: string, value: unknown): string {
  return createHash("sha256").update(previous).update("\u0000").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
