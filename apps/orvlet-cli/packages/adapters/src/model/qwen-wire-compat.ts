// Clean-room Qwen OpenAI-compatible wire compatibility (`specs/qwen-execution-hardening.md`).
// Handles assistant reasoning mirroring (`reasoning_content` <-> `reasoning`), DashScope explicit
// prompt-cache breakpoints (`X-DashScope-CacheControl: enable` + `cache_control: { type: "ephemeral" }`
// with zero vendor fingerprinting headers per `specs/standalone-desktop.md`), and local vLLM/SGLang/MLX
// `chat_template_kwargs.enable_thinking` normalization.

import { isLocalNetworkProviderBaseUrl } from "@orvlet/provider";
import { applyQwen38WireDefaults } from "./qwen38-kapitsa-compat.js";

type ProviderFetch = typeof globalThis.fetch;

const DASHSCOPE_COMPAT_HOSTS = new Set([
  "dashscope.aliyuncs.com",
  "dashscope-intl.aliyuncs.com",
  "dashscope-us.aliyuncs.com",
]);

export function isQwenModelId(modelId: string | undefined): boolean {
  if (!modelId) return false;
  return /(?:^|[/:_\-.])(?:qwen\d*|qwq)/iu.test(modelId);
}

export function isDashScopeCompatibleUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    return (
      DASHSCOPE_COMPAT_HOSTS.has(parsed.hostname.toLowerCase()) &&
      parsed.pathname.includes("/compatible-mode/")
    );
  } catch {
    return false;
  }
}

/**
 * Mirrors assistant `reasoning_content` <-> `reasoning` on Qwen OpenAI-compatible requests so
 * gateways and Jinja chat templates inspecting either field preserve multi-step interleaved
 * thinking across tool calls.
 */
export function mirrorQwenAssistantReasoning(
  body: Record<string, unknown>,
  modelId?: string,
): Record<string, unknown> {
  const effectiveModel = typeof body.model === "string" ? body.model : modelId;
  if (!isQwenModelId(effectiveModel)) return body;
  if (!Array.isArray(body.messages)) return body;

  let changed = false;
  const nextMessages = body.messages.map((entry) => {
    if (!isPlainRecord(entry) || entry.role !== "assistant") return entry;
    const rc = typeof entry.reasoning_content === "string" ? entry.reasoning_content : undefined;
    const r = typeof entry.reasoning === "string" ? entry.reasoning : undefined;
    if (rc && rc.length > 0 && r === undefined) {
      changed = true;
      return { ...entry, reasoning: rc };
    }
    if (r && r.length > 0 && rc === undefined) {
      changed = true;
      return { ...entry, reasoning_content: r };
    }
    return entry;
  });

  return changed ? { ...body, messages: nextMessages } : body;
}

/**
 * Normalizes top-level `enable_thinking` into `chat_template_kwargs.enable_thinking` for local
 * OpenAI-compatible Qwen servers (vLLM, SGLang, mlx-lm, OrvletEngine) while keeping DashScope
 * top-level `enable_thinking` intact.
 */
export function normalizeLocalQwenThinkingKwargs(
  body: Record<string, unknown>,
  url: string,
  modelId?: string,
): Record<string, unknown> {
  const effectiveModel = typeof body.model === "string" ? body.model : modelId;
  if (!isQwenModelId(effectiveModel)) return body;
  if (isDashScopeCompatibleUrl(url) || !isLocalNetworkProviderBaseUrl(url)) return body;
  if (typeof body.enable_thinking !== "boolean") return body;
  const existingKwargs = isPlainRecord(body.chat_template_kwargs)
    ? body.chat_template_kwargs
    : undefined;
  if (existingKwargs && typeof existingKwargs.enable_thinking === "boolean") {
    return body;
  }
  return {
    ...body,
    chat_template_kwargs: {
      ...existingKwargs,
      enable_thinking: body.enable_thinking,
    },
  };
}

/**
 * Adds DashScope compatible-mode explicit prompt-cache breakpoints (`X-DashScope-CacheControl: enable`
 * and `cache_control: { type: "ephemeral" }` on system + last historical user/tool turn).
 * Emits zero vendor fingerprinting headers (`specs/standalone-desktop.md`).
 */
export function applyDashScopeCacheControl(
  body: Record<string, unknown>,
  headers: Headers,
  options: { readonly url: string; readonly enabled: boolean },
): Record<string, unknown> {
  if (!options.enabled || !isDashScopeCompatibleUrl(options.url)) return body;
  if (!Array.isArray(body.messages) || body.messages.length === 0) return body;

  const messages = body.messages.slice();
  let markedCount = 0;

  const systemIndex = messages.findIndex(
    (entry) => isPlainRecord(entry) && entry.role === "system",
  );
  if (systemIndex >= 0) {
    const marked = addEphemeralCacheMark(messages[systemIndex] as Record<string, unknown>);
    if (marked.changed) {
      messages[systemIndex] = marked.message;
      markedCount += 1;
    }
  }

  let lastHistoricalIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (index === systemIndex) continue;
    const entry = messages[index];
    if (!isPlainRecord(entry)) continue;
    if (entry.role === "user" || entry.role === "tool") {
      if (lastHistoricalIndex < 0 && index < messages.length - 1) {
        lastHistoricalIndex = index;
        break;
      }
    }
  }
  if (lastHistoricalIndex < 0 && messages.length >= 2) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (index === systemIndex) continue;
      const entry = messages[index];
      if (isPlainRecord(entry) && (entry.role === "user" || entry.role === "tool")) {
        lastHistoricalIndex = index;
        break;
      }
    }
  }

  if (lastHistoricalIndex >= 0) {
    const marked = addEphemeralCacheMark(messages[lastHistoricalIndex] as Record<string, unknown>);
    if (marked.changed) {
      messages[lastHistoricalIndex] = marked.message;
      markedCount += 1;
    }
  }

  if (markedCount > 0) {
    headers.set("X-DashScope-CacheControl", "enable");
    return { ...body, messages };
  }
  return body;
}

function addEphemeralCacheMark(message: Record<string, unknown>): {
  changed: boolean;
  message: Record<string, unknown>;
} {
  const content = message.content;
  if (typeof content === "string" && content.length > 0) {
    return {
      changed: true,
      message: {
        ...message,
        content: [{ type: "text", text: content, cache_control: { type: "ephemeral" } }],
      },
    };
  }
  if (Array.isArray(content) && content.length > 0) {
    for (let index = content.length - 1; index >= 0; index -= 1) {
      const part = content[index];
      if (!isPlainRecord(part) || part.type !== "text") continue;
      if (isPlainRecord(part.cache_control)) return { changed: false, message };
      const nextContent = content.slice();
      nextContent[index] = { ...part, cache_control: { type: "ephemeral" } };
      return { changed: true, message: { ...message, content: nextContent } };
    }
  }
  return { changed: false, message };
}

export function createQwenWireCompatFetch(input: {
  readonly fetch: ProviderFetch;
  readonly modelId?: string;
  readonly enableDashScopeCacheControl?: boolean;
}): ProviderFetch {
  return async (request, init) => {
    const url =
      typeof request === "string"
        ? request
        : request instanceof URL
          ? request.toString()
          : request.url;
    const rawBody =
      typeof init?.body === "string"
        ? init.body
        : request instanceof Request && init?.body === undefined
          ? await request.clone().text()
          : undefined;
    if (!rawBody) return input.fetch(request, init);

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return input.fetch(request, init);
    }
    if (!isPlainRecord(parsed)) return input.fetch(request, init);

    const headers = new Headers(
      init?.headers ?? (request instanceof Request ? request.headers : undefined),
    );
    let body = mirrorQwenAssistantReasoning(parsed, input.modelId);
    body = applyQwen38WireDefaults(body, input.modelId);
    body = normalizeLocalQwenThinkingKwargs(body, url, input.modelId);
    body = applyDashScopeCacheControl(body, headers, {
      url,
      enabled: input.enableDashScopeCacheControl === true,
    });

    if (body === parsed) {
      return input.fetch(request, init);
    }
    const serialized = JSON.stringify(body);
    if (request instanceof Request) {
      return input.fetch(new Request(request, { ...init, headers, body: serialized }));
    }
    return input.fetch(request, { ...init, headers, body: serialized });
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
