// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Lightweight non-agent HTTP drivers for TextGenerators (specs/text-generators.md, WS-2E).
 * Supports OpenAI-compatible, Anthropic-compatible, local Orvlet Engine, and local Ollama APIs.
 * Enforces `redirect: "error"`, explicit timeouts, and zero credential logging.
 */
import type { TextGeneratorConfig } from "@orvlet/shared/text-generators";

export type TextGeneratorFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface TextGenerationDriverRequest {
  config: TextGeneratorConfig;
  apiKey?: string | null;
  systemPrompt?: string;
  prompt: string;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  fetchImpl?: TextGeneratorFetch;
}

export interface TextGenerationDriverResult {
  text: string;
  model: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
}

const DEFAULT_TIMEOUT_MS = 20_000;
const ANTHROPIC_VERSION = "2023-06-01";

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/u, "");
}

function combineSignal(timeoutMs: number, externalSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs} ms.`)), timeoutMs);
  const onExternalAbort = () => controller.abort(externalSignal?.reason ?? new Error("Request aborted."));
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

async function readErrorSummary(response: Response): Promise<string> {
  const status = `${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
  try {
    const text = await response.text();
    if (!text.trim()) return `HTTP ${status}`;
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      const message =
        typeof parsed.error === "string"
          ? parsed.error
          : typeof parsed.error?.message === "string"
            ? parsed.error.message
            : typeof parsed.message === "string"
              ? parsed.message
              : text;
      return `HTTP ${status}: ${message.trim().slice(0, 240)}`;
    } catch {
      return `HTTP ${status}: ${text.trim().slice(0, 240)}`;
    }
  } catch {
    return `HTTP ${status}`;
  }
}

async function postJson<T>(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  fetchImpl: TextGeneratorFetch,
): Promise<T> {
  const { signal, cleanup } = combineSignal(timeoutMs, externalSignal);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      throw new Error(await readErrorSummary(response));
    }
    return (await response.json()) as T;
  } finally {
    cleanup();
  }
}

async function getJson<T>(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  fetchImpl: TextGeneratorFetch,
): Promise<T> {
  const { signal, cleanup } = combineSignal(timeoutMs, externalSignal);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers,
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      throw new Error(await readErrorSummary(response));
    }
    return (await response.json()) as T;
  } finally {
    cleanup();
  }
}

function openAiEndpoint(baseUrl: string, suffix: string): string {
  const trimmed = trimTrailingSlash(baseUrl);
  return trimmed.endsWith("/v1") ? `${trimmed}${suffix}` : `${trimmed}/v1${suffix}`;
}

export async function runTextGeneratorDriver(
  request: TextGenerationDriverRequest,
): Promise<TextGenerationDriverResult> {
  const { config, apiKey, systemPrompt, prompt, signal } = request;
  const fetchImpl = request.fetchImpl ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxTokens = request.maxTokens ?? config.maxTokens ?? 256;
  const temperature = request.temperature ?? config.temperature ?? 0.2;

  if (config.kind === "openaiCompatible" || config.kind === "orvletEngine") {
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const messages: Array<{ role: "system" | "user"; content: string }> = [];
    if (systemPrompt?.trim()) messages.push({ role: "system", content: systemPrompt.trim() });
    messages.push({ role: "user", content: prompt });
    const data = await postJson<{
      model?: string;
      choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    }>(
      openAiEndpoint(config.baseUrl, "/chat/completions"),
      headers,
      {
        model: config.model,
        messages,
        max_tokens: maxTokens,
        temperature,
        stream: false,
      },
      timeoutMs,
      signal,
      fetchImpl,
    );
    const rawContent = data.choices?.[0]?.message?.content;
    const text =
      typeof rawContent === "string"
        ? rawContent.trim()
        : Array.isArray(rawContent)
          ? rawContent.map((part) => part.text ?? "").join("").trim()
          : "";
    if (!text) throw new Error("Text generator returned an empty completion.");
    return {
      text,
      model: data.model ?? config.model,
      ...(data.usage
        ? {
            usage: {
              ...(typeof data.usage.prompt_tokens === "number" ? { inputTokens: data.usage.prompt_tokens } : {}),
              ...(typeof data.usage.completion_tokens === "number" ? { outputTokens: data.usage.completion_tokens } : {}),
            },
          }
        : {}),
    };
  }

  if (config.kind === "anthropic") {
    const headers: Record<string, string> = { "anthropic-version": ANTHROPIC_VERSION };
    if (apiKey) headers["x-api-key"] = apiKey;
    const base = trimTrailingSlash(config.baseUrl);
    const url = base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
    const data = await postJson<{
      model?: string;
      content?: Array<{ type?: string; text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    }>(
      url,
      headers,
      {
        model: config.model,
        max_tokens: maxTokens,
        temperature,
        ...(systemPrompt?.trim() ? { system: systemPrompt.trim() } : {}),
        messages: [{ role: "user", content: prompt }],
      },
      timeoutMs,
      signal,
      fetchImpl,
    );
    const text = (data.content ?? [])
      .filter((block) => block.type === "text" || typeof block.text === "string")
      .map((block) => block.text ?? "")
      .join("")
      .trim();
    if (!text) throw new Error("Anthropic text generator returned an empty completion.");
    return {
      text,
      model: data.model ?? config.model,
      ...(data.usage
        ? {
            usage: {
              ...(typeof data.usage.input_tokens === "number" ? { inputTokens: data.usage.input_tokens } : {}),
              ...(typeof data.usage.output_tokens === "number" ? { outputTokens: data.usage.output_tokens } : {}),
            },
          }
        : {}),
    };
  }

  // Ollama local HTTP API
  const base = trimTrailingSlash(config.baseUrl);
  const messages: Array<{ role: "system" | "user"; content: string }> = [];
  if (systemPrompt?.trim()) messages.push({ role: "system", content: systemPrompt.trim() });
  messages.push({ role: "user", content: prompt });
  const data = await postJson<{
    model?: string;
    message?: { content?: string };
    prompt_eval_count?: number;
    eval_count?: number;
  }>(
    `${base}/api/chat`,
    {},
    {
      model: config.model,
      messages,
      stream: false,
      options: { num_predict: maxTokens, temperature },
    },
    timeoutMs,
    signal,
    fetchImpl,
  );
  const text = data.message?.content?.trim() ?? "";
  if (!text) throw new Error("Ollama text generator returned an empty completion.");
  return {
    text,
    model: data.model ?? config.model,
    ...(typeof data.prompt_eval_count === "number" || typeof data.eval_count === "number"
      ? {
          usage: {
            ...(typeof data.prompt_eval_count === "number" ? { inputTokens: data.prompt_eval_count } : {}),
            ...(typeof data.eval_count === "number" ? { outputTokens: data.eval_count } : {}),
          },
        }
      : {}),
  };
}

export async function listTextGeneratorModels(input: {
  config: TextGeneratorConfig;
  apiKey?: string | null;
  signal?: AbortSignal;
  fetchImpl?: TextGeneratorFetch;
}): Promise<string[]> {
  const { config, apiKey, signal } = input;
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (config.kind === "ollama") {
    const data = await getJson<{ models?: Array<{ name?: string }> }>(
      `${trimTrailingSlash(config.baseUrl)}/api/tags`,
      {},
      timeoutMs,
      signal,
      fetchImpl,
    );
    return (data.models ?? [])
      .map((entry) => entry.name?.trim())
      .filter((name): name is string => Boolean(name));
  }

  const headers: Record<string, string> = {};
  if (config.kind === "anthropic") {
    headers["anthropic-version"] = ANTHROPIC_VERSION;
    if (apiKey) headers["x-api-key"] = apiKey;
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  const base = trimTrailingSlash(config.baseUrl);
  const url = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
  const data = await getJson<{ data?: Array<{ id?: string }> }>(url, headers, timeoutMs, signal, fetchImpl);
  return (data.data ?? [])
    .map((entry) => entry.id?.trim())
    .filter((id): id is string => Boolean(id));
}
