// Provider-bound opaque reasoning for the OpenAI Responses API
// (specs/openai-responses-stateless-reasoning.md). A reasoning item the provider returned
// (`providerOptions.openai.itemId` / `reasoningEncryptedContent`, as the AI SDK records them) is
// recorded with the provider, model, endpoint and credential identity it was produced with, and is
// replayed only to that same binding. Anything else is removed from the request, never rewritten
// into a summary, and the removal is logged.
import { createHash } from "node:crypto";
import type {
  Logger,
  ModelInputMessage,
  ModelReasoningContentBlock,
  ModelStreamEvent,
  ModelTextResult,
} from "@orvlet/contracts";
import { ORVLET_METADATA_KEY } from "./thinking-binding.js";

/** Field under the Orvlet metadata namespace holding the binding of an opaque reasoning item. */
export const OPENAI_REASONING_BINDING_FIELD = "openaiReasoningBinding";

export interface OpenAiReasoningBinding {
  readonly providerId: string;
  readonly modelId: string;
  /** Digest of the configured base URL (scheme, host, port and path). */
  readonly endpoint: string;
  /** Digest of the configured credential identity; never the credential itself. */
  readonly credential: string;
  /**
   * Set on the block whose item the provider finished (`response.output_item.done`, or a
   * non-streamed reply). An item without one was cut off (a cancelled or failed stream) and is
   * never replayed.
   */
  readonly complete?: true;
}

export type OpenAiReasoningRemovalReason =
  | "unbound"
  | "other-provider"
  | "other-model"
  | "other-endpoint"
  | "other-credential"
  | "credential-pool"
  | "incomplete";

export interface OpenAiReasoningRemoval {
  readonly messageIndex: number;
  readonly reason: OpenAiReasoningRemovalReason;
}

/** How the credential of a provider is identified for reasoning isolation. */
export interface OpenAiReasoningCredentialIdentity {
  /** The active named account (specs/provider-account-switcher.md). */
  readonly accountId?: string;
  /** The stored credential entry. */
  readonly credentialRef?: string;
  /** An inline key; only its digest is kept. */
  readonly apiKey?: string;
  /** Several keys that a request may rotate between (specs/credential-pools.md). */
  readonly keyPool?: boolean;
}

const POOL_CREDENTIAL = "pool";

export function openAiReasoningBindingFor(input: {
  readonly providerId: string;
  readonly modelId: string;
  readonly baseURL?: string;
  readonly credential: OpenAiReasoningCredentialIdentity;
}): OpenAiReasoningBinding {
  return {
    providerId: input.providerId,
    modelId: input.modelId,
    endpoint: digest("endpoint", normalizeEndpoint(input.baseURL)),
    credential: credentialDigest(input.credential),
  };
}

/** True when the block carries an item the provider returned (an item id or encrypted content). */
export function isOpaqueOpenAiReasoning(block: ModelReasoningContentBlock): boolean {
  const openai = asRecord(asRecord(block.providerOptions)?.openai);
  if (!openai) return false;
  return nonEmpty(openai.itemId) || nonEmpty(openai.reasoningEncryptedContent);
}

export function recordedOpenAiReasoningBinding(
  block: ModelReasoningContentBlock,
): OpenAiReasoningBinding | undefined {
  const value = asRecord(asRecord(asRecord(block.providerOptions)?.[ORVLET_METADATA_KEY])?.[OPENAI_REASONING_BINDING_FIELD]);
  if (!value) return undefined;
  const { providerId, modelId, endpoint, credential } = value;
  if (![providerId, modelId, endpoint, credential].every((field) => typeof field === "string" && field.length > 0)) {
    return undefined;
  }
  return { providerId, modelId, endpoint, credential, ...(value.complete === true ? { complete: true } : {}) } as OpenAiReasoningBinding;
}

/** Records the binding on a streamed reasoning event that carries OpenAI item metadata. */
export function annotateOpenAiReasoningEvent(event: ModelStreamEvent, binding: OpenAiReasoningBinding): ModelStreamEvent {
  if (event.type !== "reasoning_start" && event.type !== "reasoning_delta" && event.type !== "reasoning_end") {
    return event;
  }
  // The SDK's end event of a finished item carries its final encrypted content.
  const finished = event.type === "reasoning_end" && nonEmpty(asRecord(event.providerMetadata?.openai)?.reasoningEncryptedContent);
  const providerMetadata = withBinding(event.providerMetadata, finished ? { ...binding, complete: true } : binding);
  return providerMetadata === event.providerMetadata ? event : { ...event, providerMetadata };
}

/** Records the binding on the reasoning blocks of a non-streamed reply. */
export function annotateOpenAiReasoningResult(result: ModelTextResult, binding: OpenAiReasoningBinding): ModelTextResult {
  if (!result.reasoning?.length) return result;
  let changed = false;
  const reasoning = result.reasoning.map((block): ModelReasoningContentBlock => {
    // A non-streamed reply holds only finished items.
    const providerOptions = withBinding(block.providerOptions, { ...binding, complete: true });
    if (providerOptions === block.providerOptions) return block;
    changed = true;
    return { ...block, ...(providerOptions ? { providerOptions } : {}) };
  });
  return changed ? { ...result, reasoning } : result;
}

/**
 * Keeps an opaque reasoning item only when its recorded binding equals the target's. Order and the
 * other blocks of each message are unchanged; an assistant message left with nothing to send (no
 * text, no tool call) is dropped.
 */
export function projectOpenAiReasoning(
  messages: readonly ModelInputMessage[],
  target: OpenAiReasoningBinding,
): { readonly messages: ModelInputMessage[]; readonly removed: readonly OpenAiReasoningRemoval[] } {
  const removed: OpenAiReasoningRemoval[] = [];
  const out: ModelInputMessage[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role !== "assistant" || !Array.isArray(message.content)) {
      out.push(message);
      continue;
    }
    let reason: OpenAiReasoningRemovalReason | undefined;
    const finishedItems = new Set(
      message.content.flatMap((block) =>
        block.type === "reasoning" && recordedOpenAiReasoningBinding(block)?.complete ? [openAiItemId(block)] : [],
      ),
    );
    const content = message.content.filter((block) => {
      if (block.type !== "reasoning" || !isOpaqueOpenAiReasoning(block)) return true;
      const mismatch =
        bindingMismatch(recordedOpenAiReasoningBinding(block), target) ??
        (finishedItems.has(openAiItemId(block)) ? undefined : "incomplete");
      if (!mismatch) return true;
      reason ??= mismatch;
      return false;
    });
    if (!reason) {
      out.push(message);
      continue;
    }
    removed.push({ messageIndex: index, reason });
    if (content.length === 0 && (message.toolCalls?.length ?? 0) === 0) continue;
    out.push({ ...message, content });
  }
  return { messages: removed.length === 0 ? [...messages] : out, removed };
}

/** Applies {@link projectOpenAiReasoning} to a request and logs what was removed and why. */
export function bindOpenAiReasoning<Request extends { messages: ModelInputMessage[] }>(
  request: Request,
  target: OpenAiReasoningBinding,
  logger?: Logger,
): Request {
  const projected = projectOpenAiReasoning(request.messages, target);
  if (projected.removed.length === 0) return request;
  logger?.info("Removed provider reasoning items that belong to another provider, model, endpoint or credential", {
    module: "adapters.model",
    event: "model.openai_reasoning.removed",
    providerId: target.providerId,
    modelId: target.modelId,
    removed: projected.removed.map((entry) => ({ messageIndex: entry.messageIndex, reason: entry.reason })),
  });
  return { ...request, messages: projected.messages };
}

function openAiItemId(block: ModelReasoningContentBlock): string {
  const openai = asRecord(asRecord(block.providerOptions)?.openai);
  return typeof openai?.itemId === "string" ? openai.itemId : "";
}

function bindingMismatch(
  recorded: OpenAiReasoningBinding | undefined,
  target: OpenAiReasoningBinding,
): OpenAiReasoningRemovalReason | undefined {
  // A pooled credential may send this request with another account's key.
  if (target.credential === POOL_CREDENTIAL) return "credential-pool";
  if (!recorded) return "unbound";
  if (recorded.providerId !== target.providerId) return "other-provider";
  // Exact model only: the provider may accept items within a model family, but Orvlet does not
  // infer families from model names.
  if (recorded.modelId !== target.modelId) return "other-model";
  if (recorded.endpoint !== target.endpoint) return "other-endpoint";
  if (recorded.credential !== target.credential || recorded.credential === POOL_CREDENTIAL) return "other-credential";
  return undefined;
}

function withBinding(
  metadata: Record<string, unknown> | undefined,
  binding: OpenAiReasoningBinding,
): Record<string, unknown> | undefined {
  const openai = asRecord(metadata?.openai);
  if (!metadata || !openai || !(nonEmpty(openai.itemId) || nonEmpty(openai.reasoningEncryptedContent))) return metadata;
  return {
    ...metadata,
    [ORVLET_METADATA_KEY]: { ...asRecord(metadata[ORVLET_METADATA_KEY]), [OPENAI_REASONING_BINDING_FIELD]: { ...binding } },
  };
}

function credentialDigest(identity: OpenAiReasoningCredentialIdentity): string {
  if (identity.keyPool) return POOL_CREDENTIAL;
  if (identity.accountId) return digest("account", identity.accountId);
  if (identity.credentialRef) return digest("credential-ref", identity.credentialRef);
  if (identity.apiKey) return digest("api-key", identity.apiKey);
  return digest("keyless", "");
}

function normalizeEndpoint(baseURL: string | undefined): string {
  if (!baseURL) return "";
  try {
    const url = new URL(baseURL);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`.toLowerCase();
  } catch {
    return baseURL.trim().toLowerCase();
  }
}

function digest(kind: string, value: string): string {
  return createHash("sha256").update(`orvlet-openai-reasoning\u0000${kind}\u0000${value}`).digest("hex").slice(0, 32);
}

function nonEmpty(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
