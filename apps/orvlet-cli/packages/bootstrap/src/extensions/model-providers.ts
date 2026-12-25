// Model providers of extensions (specs/extensions-model-providers.md). A provider the user allowed
// becomes a set of `Model`s for the task's own agent steps and compactions: the request is a frozen
// JSON copy of the provider-neutral messages and offered tools, the reply is a stream of events the
// extension yields, validated one by one and bounded by the model stream idle timeout. Everything
// else (titles, reviewers, subagents, workflow actors) is refused before the extension is called.
import {
  DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS,
  createModelId,
  createModelProviderId,
  getCurrentModelInvocationContext,
  ModelErrorCode,
  ModelProtocolError,
  type Logger,
  type Model,
  type ModelEvent,
  type ModelInvocationContext,
  type ModelOptions,
  type ModelRequest,
  type ModelResult,
} from "@orvlet/contracts";
import {
  EXTENSION_MODEL_REASONING_LEVEL,
  extensionModelProviderId,
  parseExtensionModelProviderId,
  type OrvletExtensionModelInfo,
} from "@orvlet/shared";
import { logFor, recordExtensionError } from "./error-log.js";
import type { LoadedExtension } from "./loader.js";
import {
  buildProviderRequest,
  collectExtensionModelResult,
  describeReplyError,
  EXTENSION_MODEL_REPLY_TEXT_MAX_CHARS,
  ExtensionReplyError,
  parseProviderEvent,
  readIterable,
  ReplyAssembler,
  withoutRetryWords,
} from "./model-provider-reply.js";
import type { ExtensionModelProviderRegistration, ExtensionModelRegistration } from "./registrations.js";

export const EXTENSION_MODEL_REFUSED_MESSAGE =
  "Extension model providers answer only the task's own turns and compactions.";
const RETURN_TIMEOUT_MS = 1_000;

/** A provider of one extension that the task offers (allowed for the extension's current source). */
export interface ExtensionModelProvider {
  /** `ext:<extension id>:<provider id>`, the provider id of model selections. */
  readonly providerId: string;
  readonly extensionId: string;
  readonly localId: string;
  readonly title: string;
  readonly models: readonly OrvletExtensionModelInfo[];
  /** The model for a selection of this provider; undefined for an unknown model id. */
  createModel(modelId: string, options?: ModelOptions): Model | undefined;
}

export interface CreateExtensionModelProviderInput {
  extension: LoadedExtension;
  registration: ExtensionModelProviderRegistration;
  providerId: string;
  sessionId: string;
  streamIdleTimeoutMs: number;
  logger?: Logger;
}

export function createExtensionModelProvider(input: CreateExtensionModelProviderInput): ExtensionModelProvider {
  const { registration } = input;
  const models = registration.models.map((model) => ({ ...model }));
  return Object.freeze({
    providerId: input.providerId,
    extensionId: input.extension.candidate.id,
    localId: registration.id,
    title: registration.title,
    models: Object.freeze(models.map((model) => Object.freeze({ ...model }))),
    createModel(modelId: string, options?: ModelOptions): Model | undefined {
      const model = models.find((candidate) => candidate.id === modelId);
      return model ? createExtensionModel(input, model, options ?? {}) : undefined;
    },
  });
}

/**
 * The providers of one loaded extension that a task offers: those the user allowed for the
 * extension's current source, named `ext:<extension id>:<provider id>`.
 */
export function allowedModelProviders(
  extension: LoadedExtension,
  grants: { allowed(providerId: string): boolean },
  input: { sessionId: string; logger?: Logger; modelStreamIdleTimeoutMs?: number },
): ExtensionModelProvider[] {
  const providers: ExtensionModelProvider[] = [];
  for (const registration of extension.registrations.modelProviders) {
    if (!grants.allowed(registration.id)) continue;
    const providerId = extensionModelProviderId(extension.candidate.id, registration.id);
    if (!parseExtensionModelProviderId(providerId)) {
      const message = `Model provider ${registration.id} cannot be named for this extension id.`;
      recordExtensionError(extension.candidate.id, "model", message);
      continue;
    }
    providers.push(
      createExtensionModelProvider({
        extension,
        registration,
        providerId,
        sessionId: input.sessionId,
        streamIdleTimeoutMs: input.modelStreamIdleTimeoutMs ?? DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS,
        ...(input.logger ? { logger: input.logger } : {}),
      }),
    );
  }
  return providers;
}

/**
 * Whether a request may run on an extension model: the task's own agent steps (main actor) and its
 * context compactions. Everything else, and any request without an invocation context, is refused.
 */
export function isExtensionModelInvocationAllowed(context: ModelInvocationContext | undefined): boolean {
  if (!context || context.modelRequestSessionType !== "main") return false;
  const operation = context.modelCall?.operation;
  if (operation === "agent_step") return context.modelCall?.actorKind === "main";
  return operation === "context_compaction";
}

function createExtensionModel(
  input: CreateExtensionModelProviderInput,
  registration: ExtensionModelRegistration,
  options: ModelOptions,
): Model {
  const bound: ModelOptions = {
    reasoningLevel: EXTENSION_MODEL_REASONING_LEVEL,
    ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
  };
  const model: Model = {
    providerId: createModelProviderId(input.providerId),
    modelId: createModelId(registration.id),
    displayName: registration.title,
    properties: {
      requiresMfjsToolSchema: false,
      contextWindow: registration.contextWindow,
      inputFormat: {
        supportsText: true,
        supportsImage: registration.images,
        supportsVideo: false,
        supportsAudio: false,
        supportsPdf: false,
      },
      outputFormat: { supportsText: true },
      supportsToolCall: registration.tools,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
    },
    optionSpecs: {
      reasoningLevel: { values: [EXTENSION_MODEL_REASONING_LEVEL], map: "{}" },
      maxOutputTokens: { max: registration.maxOutputTokens, map: "{}" },
    },
    options: bound,
    bind(next?: ModelOptions): Model {
      return createExtensionModel(input, registration, { ...bound, ...next });
    },
    generateText(request: ModelRequest): Promise<ModelResult> {
      return collectExtensionModelResult(model.streamText(request));
    },
    streamText(request: ModelRequest): AsyncIterable<ModelEvent> {
      // Read now: the runtime sets the invocation context around this call.
      const allowed = isExtensionModelInvocationAllowed(getCurrentModelInvocationContext());
      return streamExtensionReply(input, registration, bound, request, allowed);
    },
  };
  return Object.freeze(model);
}

class ExtensionReplyCancelled extends Error {
  constructor() {
    super("Cancelled.");
    this.name = "AbortError";
  }
}

async function* streamExtensionReply(
  input: CreateExtensionModelProviderInput,
  registration: ExtensionModelRegistration,
  options: ModelOptions,
  request: ModelRequest,
  allowed: boolean,
): AsyncGenerator<ModelEvent> {
  const { extension } = input;
  const startedAt = Date.now();
  // Until the reply completes or fails, an early end is the runtime stopping the stream (Stop).
  let outcome: "completed" | "failed" | "cancelled" | "refused" = "cancelled";
  const controller = new AbortController();
  const abortFromRequest = () => controller.abort();
  request.abortSignal?.addEventListener("abort", abortFromRequest, { once: true });
  if (request.abortSignal?.aborted) controller.abort();
  let iterator: { next: () => unknown; return?: () => unknown } | undefined;
  let iteratorDone = false;
  let silent = false;
  try {
    if (!allowed) {
      outcome = "refused";
      throw new ModelProtocolError(ModelErrorCode.InvalidModelRequest, EXTENSION_MODEL_REFUSED_MESSAGE, {
        extensionId: extension.candidate.id,
        providerId: input.providerId,
      });
    }
    if (controller.signal.aborted) throw new ExtensionReplyCancelled();
    const providerRequest = buildProviderRequest(registration, options, request);
    const context = Object.freeze({
      signal: controller.signal,
      sessionId: input.sessionId,
      log: logFor(extension.candidate.id, input.logger),
    });
    const started = await extension.invoke<unknown>(
      "model",
      input.registration.stream,
      [providerRequest, context],
      input.streamIdleTimeoutMs,
      controller.signal,
    );
    if (!started.ok) throw replyFailure(started, input.streamIdleTimeoutMs);
    const reply = new ReplyAssembler();
    yield { type: "start" };
    const source = started.value;
    if (typeof source === "string") {
      reply.check({ type: "text", text: source }, EXTENSION_MODEL_REPLY_TEXT_MAX_CHARS);
      yield* reply.apply({ type: "text", text: source });
      yield* reply.finish(undefined);
      outcome = "completed";
      return;
    }
    const iterable = readIterable(source);
    if (!iterable) {
      throw new ExtensionReplyError(
        "stream() must return text, an iterable or an async iterable of events.",
      );
    }
    const opened = await extension.invoke<unknown>(
      "model",
      iterable.open,
      [],
      input.streamIdleTimeoutMs,
      controller.signal,
    );
    if (!opened.ok) throw replyFailure(opened, input.streamIdleTimeoutMs);
    const candidate = opened.value as { next?: unknown; return?: unknown } | null;
    if (candidate === null || typeof candidate !== "object" || typeof candidate.next !== "function") {
      throw new ExtensionReplyError("stream() returned an iterable without an iterator.");
    }
    const next = (candidate.next as (...args: unknown[]) => unknown).bind(candidate);
    const close =
      typeof candidate.return === "function"
        ? (candidate.return as (...args: unknown[]) => unknown).bind(candidate)
        : undefined;
    iterator = { next, ...(close ? { return: close } : {}) };
    while (true) {
      const step = await extension.invoke<unknown>(
        "model",
        next,
        [],
        input.streamIdleTimeoutMs,
        controller.signal,
      );
      if (!step.ok) throw replyFailure(step, input.streamIdleTimeoutMs);
      const result = step.value as { done?: unknown; value?: unknown } | null;
      if (result === null || typeof result !== "object") {
        throw new ExtensionReplyError("the iterator returned something other than { done, value }.");
      }
      if (result.done === true) {
        iteratorDone = true;
        break;
      }
      const event = parseProviderEvent(result.value);
      reply.check(event, EXTENSION_MODEL_REPLY_TEXT_MAX_CHARS);
      if (event.type === "finish") {
        yield* reply.finish(event);
        outcome = "completed";
        return;
      }
      yield* reply.apply(event);
    }
    yield* reply.finish(undefined);
    outcome = "completed";
  } catch (error) {
    if (outcome === "refused") throw error;
    if (error instanceof ExtensionReplyError && error.silent) silent = true;
    if (error instanceof ExtensionReplyCancelled || controller.signal.aborted) {
      outcome = "cancelled";
      throw new ExtensionReplyCancelled();
    }
    outcome = "failed";
    const reason = error instanceof ExtensionReplyError ? error.reason : describeReplyError(error);
    if (!(error instanceof ExtensionReplyError && error.recorded)) {
      recordExtensionError(extension.candidate.id, "model", `Model provider ${input.providerId}: ${reason}`);
    }
    throw new ModelProtocolError(
      ModelErrorCode.ModelRequestFailed,
      `The extension model provider ${input.providerId} failed: ${withoutRetryWords(reason)}`,
      { extensionId: extension.candidate.id, providerId: input.providerId },
    );
  } finally {
    request.abortSignal?.removeEventListener("abort", abortFromRequest);
    if (iterator && !iteratorDone && !silent && iterator.return) {
      // The reply ended early (finish, failure or Stop): let the extension clean up, bounded.
      void extension.invoke("model", iterator.return, [], RETURN_TIMEOUT_MS).catch(() => undefined);
    }
    if (outcome !== "completed") controller.abort();
    input.logger?.info("Extension model provider request", {
      event: "extensions.model_provider.request",
      module: "bootstrap.extensions",
      extensionId: extension.candidate.id,
      providerId: input.providerId,
      sessionId: input.sessionId,
      durationMs: Date.now() - startedAt,
      outcome,
    });
  }
}

/** A failed call into the extension; the call wrapper already recorded it in the error log. */
function replyFailure(
  result: { ok: false; message: string; cancelled?: boolean },
  idleTimeoutMs: number,
): Error {
  if (result.cancelled) return new ExtensionReplyCancelled();
  if (/^ExtensionTimeoutError\b/u.test(result.message)) {
    const seconds = Math.max(1, Math.ceil(idleTimeoutMs / 1000));
    return new ExtensionReplyError(
      `it did not answer within ${seconds} second${seconds === 1 ? "" : "s"}.`,
      true,
      true,
    );
  }
  return new ExtensionReplyError(result.message, true);
}
