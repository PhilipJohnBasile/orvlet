import type {
  CompiledModelOptionMaps,
  JsonObject,
  ModelOptionValues,
} from "@orvlet/model-option-map";
import { isDashScopeCompatibleUrl } from "./qwen-wire-compat.js";
import { isQwen38ModelId } from "./qwen38-kapitsa-compat.js";

type ProviderFetch = typeof globalThis.fetch;

export interface RawRequestBodyCapture {
  body?: JsonObject;
}

export function createModelOptionMapFetch(input: {
  readonly capture?: RawRequestBodyCapture;
  readonly fetch: ProviderFetch;
  readonly maps: CompiledModelOptionMaps;
  readonly values: ModelOptionValues;
  /** Opt-in preserved thinking for OpenAI-compatible endpoints (`thinking`, DashScope `enable_thinking`, vLLM/SGLang `chat_template_kwargs`). */
  readonly preservedThinking?: boolean;
}): ProviderFetch {
  return async (request, init) => {
    const bodyText = await readRequestBody(request, init);
    if (bodyText === undefined) return input.fetch(request, init);
    const body = parseJsonObject(bodyText);
    const mapped = input.maps.apply(body, input.values);
    const requestUrl =
      typeof request === "string"
        ? request
        : request instanceof URL
          ? request.toString()
          : request.url;
    const mappedModel = typeof mapped.model === "string" ? mapped.model : undefined;
    const patched =
      input.preservedThinking === true || isQwen38ModelId(mappedModel)
        ? applyPreservedThinking(mapped, requestUrl)
        : mapped;
    if (input.capture) input.capture.body = patched;
    const patchedBody = JSON.stringify(patched);
    if (request instanceof Request) {
      return input.fetch(new Request(request, { ...init, body: patchedBody }));
    }
    return input.fetch(request, { ...init, body: patchedBody });
  };
}

export function applyPreservedThinking(body: JsonObject, requestUrl?: string): JsonObject {
  let next: JsonObject = body;
  const thinking = next.thinking;
  if (
    thinking !== null &&
    typeof thinking === "object" &&
    !Array.isArray(thinking) &&
    (thinking as JsonObject).type === "enabled" &&
    (thinking as JsonObject).clear_thinking === undefined
  ) {
    next = {
      ...next,
      thinking: {
        ...(thinking as JsonObject),
        clear_thinking: false,
      },
    };
  }
  const chatTemplateKwargs = next.chat_template_kwargs;
  if (
    chatTemplateKwargs !== null &&
    typeof chatTemplateKwargs === "object" &&
    !Array.isArray(chatTemplateKwargs) &&
    (chatTemplateKwargs as JsonObject).enable_thinking === true &&
    (chatTemplateKwargs as JsonObject).clear_thinking === undefined
  ) {
    next = {
      ...next,
      chat_template_kwargs: {
        ...(chatTemplateKwargs as JsonObject),
        clear_thinking: false,
      },
    };
  }
  const mappedModel = typeof next.model === "string" ? next.model : undefined;
  const qwen38Default = isQwen38ModelId(mappedModel) && next.enable_thinking !== false;
  if (
    (next.enable_thinking === true || qwen38Default) &&
    next.preserve_thinking === undefined &&
    (qwen38Default || isDashScopeCompatibleUrl(requestUrl) || chatTemplateKwargs === undefined)
  ) {
    next = {
      ...next,
      preserve_thinking: true,
    };
  }
  return next;
}

async function readRequestBody(
  request: RequestInfo | URL,
  init: RequestInit | undefined,
): Promise<string | undefined> {
  if (typeof init?.body === "string") return init.body;
  // Option Map is the sole authority for reasoning/max-output request fields. If the SDK switches to a non-text Body, it does so silently.
  // If Patch is skipped, the request is still sent but both Options are lost; therefore, when a Body is present, it must fail-closed.
  if (init?.body !== undefined && init.body !== null) {
    throw new Error("Model option maps require a JSON text request body.");
  }
  if (request instanceof Request) return request.clone().text();
  return undefined;
}

function parseJsonObject(body: string): JsonObject {
  const parsed: unknown = JSON.parse(body);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Model option maps require a JSON object request body.");
  }
  return parsed as JsonObject;
}
