// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Multi-Agent Concurrency & Latency-Knee Load Driver (row 3283, kneebench parity;
// specs/roofline-and-concurrency-bench.md). Sweeps concurrent OpenAI-compatible SSE streams
// against a user-selected local or LAN server, measures TTFT p50/p95, ITL, aggregate tok/s,
// detects the saturation knee, and emits a validated JSON receipt. Never guesses ports or keys.
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import {
  buildConcurrencyRecommendations,
  concurrencyKneeReceiptSchema,
  DEFAULT_CONCURRENCY_LEVELS,
  detectConcurrencyKnee,
  normalizeLocalOrLanEndpointUrl,
  parseConcurrencyLevels,
  summarizeConcurrencyLevel,
  type ConcurrencyKneeReceipt,
  type ConcurrencyKneeRunRequest,
  type ConcurrencyLevelSummary,
  type ConcurrencyStreamSample,
} from "@orvlet/shared/concurrency-knee";

const DEFAULT_PROMPT_TOKENS = 256;
const DEFAULT_MAX_TOKENS = 64;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const NON_CHAT_MODEL_PATTERN = /(?:^|[/:_-])(embed|embedding|rerank|reranker|whisper|asr|tts|kokoro|clip|bge|e5)(?:$|[/:_-])/iu;

export interface RunConcurrencyKneeOptions extends ConcurrencyKneeRunRequest {
  /** Optional bearer token (supplied from user env var; never persisted in receipts or logs). */
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly onProgress?: (message: string) => void;
}

interface ParsedSsePayload {
  readonly deltaText: string;
  readonly completionTokens?: number;
}

/** Deterministic prompt of ~targetTokens with a unique per-stream nonce to avoid prefix collapse. */
export function buildConcurrencyPrompt(targetTokens: number, nonce: string): string {
  const header = `Stream nonce: ${nonce}\nSummarize the following synthetic log records concisely in plain text:\n`;
  const unit = "event=agent_step latency_ms=14 cache=miss tokens=8 status=ok ";
  const targetChars = Math.max(64, targetTokens * 4);
  const repeats = Math.max(1, Math.ceil((targetChars - header.length) / unit.length));
  return `${header}${unit.repeat(repeats).slice(0, Math.max(0, targetChars - header.length))}`;
}

function parseSseDataLine(rawJson: string): ParsedSsePayload | null {
  try {
    const parsed = JSON.parse(rawJson) as {
      choices?: Array<{ delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown } }>;
      usage?: { completion_tokens?: unknown };
    };
    const delta = parsed.choices?.[0]?.delta;
    const text =
      (typeof delta?.content === "string" ? delta.content : "") ||
      (typeof delta?.reasoning_content === "string" ? delta.reasoning_content : "") ||
      (typeof delta?.reasoning === "string" ? delta.reasoning : "");
    const completionTokens =
      typeof parsed.usage?.completion_tokens === "number" && Number.isFinite(parsed.usage.completion_tokens)
        ? Math.max(0, Math.round(parsed.usage.completion_tokens))
        : undefined;
    return { deltaText: text, ...(completionTokens !== undefined ? { completionTokens } : {}) };
  } catch {
    return null;
  }
}

async function discoverFirstChatModel(
  baseUrl: string,
  fetchImpl: typeof fetch,
  apiKey: string | undefined,
  signal: AbortSignal | undefined,
): Promise<string> {
  const response = await fetchImpl(`${baseUrl}/models`, {
    headers: { accept: "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
  });
  if (response.status === 401 || response.status === 403) {
    throw new Error(
      `Endpoint ${baseUrl} requires authentication (HTTP ${response.status}). Supply the bearer token via --key-env <ENVVAR>.`,
    );
  }
  if (!response.ok) {
    throw new Error(`Endpoint ${baseUrl}/models answered HTTP ${response.status}.`);
  }
  const body = (await response.json()) as { data?: Array<{ id?: unknown }> };
  const ids = (body.data ?? [])
    .map((entry) => (typeof entry?.id === "string" ? entry.id.trim() : ""))
    .filter(Boolean);
  const chosen = ids.find((id) => !NON_CHAT_MODEL_PATTERN.test(id)) ?? ids[0];
  if (!chosen) {
    throw new Error(`Endpoint ${baseUrl}/models listed no models. Load a model or pass --model explicitly.`);
  }
  return chosen;
}

async function runSingleStream(params: {
  readonly baseUrl: string;
  readonly model: string;
  readonly streamIndex: number;
  readonly promptTokens: number;
  readonly maxTokens: number;
  readonly timeoutMs: number;
  readonly apiKey?: string;
  readonly fetchImpl: typeof fetch;
  readonly signal?: AbortSignal;
  readonly now: () => number;
}): Promise<ConcurrencyStreamSample> {
  const startedAt = params.now();
  const prompt = buildConcurrencyPrompt(params.promptTokens, `${params.streamIndex}-${randomUUID().slice(0, 8)}`);
  const timeoutSignal = AbortSignal.timeout(params.timeoutMs);
  const combinedSignal = params.signal ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal;

  try {
    const response = await params.fetchImpl(`${params.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        ...(params.apiKey ? { authorization: `Bearer ${params.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: params.model,
        messages: [{ role: "user", content: prompt }],
        temperature: 0,
        max_tokens: params.maxTokens,
        stream: true,
        stream_options: { include_usage: true },
      }),
      signal: combinedSignal,
    });

    if (!response.ok) {
      return {
        streamIndex: params.streamIndex,
        ok: false,
        ttftMs: null,
        interTokenLatenciesMs: [],
        outputTokens: 0,
        durationMs: Math.max(0, params.now() - startedAt),
        error: `HTTP ${response.status}`,
      };
    }

    if (!response.body) {
      return {
        streamIndex: params.streamIndex,
        ok: false,
        ttftMs: null,
        interTokenLatenciesMs: [],
        outputTokens: 0,
        durationMs: Math.max(0, params.now() - startedAt),
        error: "Empty response stream",
      };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let firstTokenAt: number | null = null;
    let lastTokenAt: number | null = null;
    let deltaChunkCount = 0;
    let reportedCompletionTokens: number | undefined;
    const interTokenLatenciesMs: number[] = [];

    const consumeLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) return;
      const payloadText = line.slice(5).trim();
      if (!payloadText || payloadText === "[DONE]") return;
      const payload = parseSseDataLine(payloadText);
      if (!payload) return;
      if (payload.completionTokens !== undefined) reportedCompletionTokens = payload.completionTokens;
      if (payload.deltaText.length > 0) {
        const tick = params.now();
        if (firstTokenAt === null) {
          firstTokenAt = tick;
        } else if (lastTokenAt !== null) {
          interTokenLatenciesMs.push(Math.max(0, tick - lastTokenAt));
        }
        lastTokenAt = tick;
        deltaChunkCount += 1;
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        consumeLine(buffer.slice(0, newlineIndex));
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");
      }
    }
    if (buffer.trim()) consumeLine(buffer);

    const finishedAt = params.now();
    const outputTokens = reportedCompletionTokens ?? deltaChunkCount;
    return {
      streamIndex: params.streamIndex,
      ok: outputTokens > 0 || firstTokenAt !== null,
      ttftMs: firstTokenAt !== null ? Math.max(0, firstTokenAt - startedAt) : null,
      interTokenLatenciesMs,
      outputTokens,
      durationMs: Math.max(0, finishedAt - startedAt),
      ...(outputTokens === 0 && firstTokenAt === null ? { error: "Stream produced zero tokens" } : {}),
    };
  } catch (error) {
    return {
      streamIndex: params.streamIndex,
      ok: false,
      ttftMs: null,
      interTokenLatenciesMs: [],
      outputTokens: 0,
      durationMs: Math.max(0, params.now() - startedAt),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Runs the full multi-stream concurrency sweep and returns a validated JSON receipt. */
export async function runConcurrencyKneeBenchmark(
  options: RunConcurrencyKneeOptions,
): Promise<ConcurrencyKneeReceipt> {
  const endpoint = normalizeLocalOrLanEndpointUrl(options.baseUrl);
  const levels = parseConcurrencyLevels(options.levels ?? DEFAULT_CONCURRENCY_LEVELS);
  const promptTokens = Math.max(16, Math.min(32_768, Math.round(options.promptTokens ?? DEFAULT_PROMPT_TOKENS)));
  const maxTokens = Math.max(8, Math.min(2_048, Math.round(options.maxTokens ?? DEFAULT_MAX_TOKENS)));
  const timeoutMs = Math.max(2_000, Math.min(300_000, Math.round(options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)));
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? (() => performance.now());

  const model =
    options.model?.trim() ||
    (await discoverFirstChatModel(endpoint, fetchImpl, options.apiKey, options.signal));

  const summaries: ConcurrencyLevelSummary[] = [];

  for (const concurrency of levels) {
    if (options.signal?.aborted) break;
    options.onProgress?.(`Sweeping concurrency=${concurrency} against ${endpoint} (${model})…`);
    const levelStart = now();
    const samples = await Promise.all(
      Array.from({ length: concurrency }, (_, streamIndex) =>
        runSingleStream({
          baseUrl: endpoint,
          model,
          streamIndex,
          promptTokens,
          maxTokens,
          timeoutMs,
          ...(options.apiKey ? { apiKey: options.apiKey } : {}),
          fetchImpl,
          ...(options.signal ? { signal: options.signal } : {}),
          now,
        }),
      ),
    );
    const wallTimeMs = Math.max(1, now() - levelStart);
    summaries.push(summarizeConcurrencyLevel(concurrency, samples, wallTimeMs));
  }

  const knee = detectConcurrencyKnee(summaries);
  const recommendations = buildConcurrencyRecommendations(summaries, knee);

  return concurrencyKneeReceiptSchema.parse({
    object: "orvlet.benchConcurrencyKnee",
    schemaVersion: 1,
    measuredAt: new Date().toISOString(),
    endpoint,
    model,
    promptTokens,
    maxTokens,
    requestedLevels: levels,
    levels: summaries,
    knee,
    recommendations,
  });
}

/** Writes the structured JSON concurrency-knee receipt to disk (never includes credentials). */
export async function writeConcurrencyKneeReceipt(
  outputPath: string,
  receipt: ConcurrencyKneeReceipt,
): Promise<void> {
  await writeFile(outputPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
}

const fmt = (value: number | null, digits = 1): string => (value === null ? "n/a" : value.toFixed(digits));

/** Renders a concise Markdown report summarizing the concurrency sweep, knee, and tuning advice. */
export function renderConcurrencyKneeReport(receipt: ConcurrencyKneeReceipt): string {
  const lines = [
    "# Orvlet Concurrency-Knee Load Profile",
    "",
    `Measured ${receipt.measuredAt} against \`${receipt.endpoint}\` (\`${receipt.model}\`), ~${receipt.promptTokens} prompt tokens, max ${receipt.maxTokens} output tokens per stream.`,
    "",
    "| Streams | Completed | TTFT p50 (ms) | TTFT p95 (ms) | Mean ITL (ms) | ITL p95 (ms) | Aggregate tok/s | Per-stream tok/s |",
    "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const level of receipt.levels) {
    lines.push(
      `| ${level.concurrency} | ${level.completedStreams}/${level.concurrency} | ${fmt(level.ttftP50Ms, 0)} | ${fmt(level.ttftP95Ms, 0)} | ${fmt(level.meanItlMs, 1)} | ${fmt(level.itlP95Ms, 1)} | ${level.aggregateTokensPerSecond.toFixed(1)} | ${level.perStreamTokensPerSecond.toFixed(1)} |`,
    );
  }
  lines.push(
    "",
    `## Saturation knee`,
    "",
    receipt.knee.summary,
    "",
    `## Recommendations`,
    "",
    `- Recommended parallel slots: \`${receipt.recommendations.recommendedParallelSlots}\``,
    `- Recommended KV cache mode: \`${receipt.recommendations.recommendedKvCacheMode}\``,
    ...receipt.recommendations.rationale.map((item) => `- ${item}`),
    "",
  );
  return lines.join("\n");
}
