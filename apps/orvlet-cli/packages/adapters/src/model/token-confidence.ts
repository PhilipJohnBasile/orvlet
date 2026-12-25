// Token-probability confidence of an OpenAI Chat Completions answer (specs/confidence-aware-handoff.md,
// "The confidence signal"): asked for with `logprobs: true` only when the task's routing needs it,
// read from `choices[0].logprobs.content[].logprob` of the answer or its stream chunks into provider
// metadata. A response without log-probabilities yields nothing; nothing is estimated or invented.
import type { MetadataExtractor } from "@ai-sdk/openai-compatible";

export const TOKEN_CONFIDENCE_METADATA_KEY = "orvletTokenConfidence";
/** At most this many token values are read per step; later ones are ignored. */
export const MAX_SCORED_TOKENS = 100_000;
/** A token under this probability counts as a low-probability token. */
export const LOW_TOKEN_PROBABILITY = 0.2;

export interface TokenConfidence {
  tokens: number;
  meanLogprob: number;
  /** Geometric mean token probability, exp(meanLogprob), 0–1. */
  confidence: number;
  lowTokens: number;
}

type MergedMetadata = Record<string, Record<string, number>>;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The finite log-probabilities of `choices[0].logprobs.content` (an answer or a stream chunk). */
export function readChoiceLogprobs(body: unknown): number[] {
  const choices = record(body)?.choices;
  const first = Array.isArray(choices) ? record(choices[0]) : undefined;
  const content = record(first?.logprobs)?.content;
  if (!Array.isArray(content)) return [];
  const values: number[] = [];
  for (const token of content) {
    const logprob = record(token)?.logprob;
    if (typeof logprob === "number" && Number.isFinite(logprob) && logprob <= 0) values.push(logprob);
  }
  return values;
}

/**
 * The log-probabilities of a stream chunk with the text of their tokens (`token` fields), for the
 * loop monitor (specs/loop-monitor.md). The text is the generated content as the server produced
 * it, before any local hold-back.
 */
export function readChoiceLogprobTokens(body: unknown): { logprobs: number[]; entropy: Array<number | undefined>; text: string } {
  const choices = record(body)?.choices;
  const first = Array.isArray(choices) ? record(choices[0]) : undefined;
  const content = record(first?.logprobs)?.content;
  if (!Array.isArray(content)) return { logprobs: [], entropy: [], text: "" };
  const logprobs: number[] = [];
  const entropy: Array<number | undefined> = [];
  let text = "";
  for (const token of content) {
    const entry = record(token);
    const logprob = entry?.logprob;
    if (typeof logprob !== "number" || !Number.isFinite(logprob) || logprob > 0) continue;
    logprobs.push(logprob);
    const tokenEntropy = entry?.entropy;
    entropy.push(
      typeof tokenEntropy === "number" && Number.isFinite(tokenEntropy) && tokenEntropy >= 0 && tokenEntropy <= 1
        ? tokenEntropy
        : undefined,
    );
    if (typeof entry?.token === "string") text += entry.token;
  }
  return { logprobs, entropy, text };
}

export function summarizeLogprobs(logprobs: readonly number[]): TokenConfidence | undefined {
  if (logprobs.length === 0) return undefined;
  let sum = 0;
  let low = 0;
  const lowLogprob = Math.log(LOW_TOKEN_PROBABILITY);
  for (const value of logprobs) {
    sum += value;
    if (value < lowLogprob) low += 1;
  }
  const meanLogprob = sum / logprobs.length;
  return { tokens: logprobs.length, meanLogprob, confidence: Math.exp(meanLogprob), lowTokens: low };
}

function metadata(summary: TokenConfidence | undefined) {
  return summary ? { [TOKEN_CONFIDENCE_METADATA_KEY]: { ...summary } } : undefined;
}

export const tokenConfidenceMetadataExtractor: MetadataExtractor = {
  extractMetadata: async ({ parsedBody }) => metadata(summarizeLogprobs(readChoiceLogprobs(parsedBody).slice(0, MAX_SCORED_TOKENS))),
  createStreamExtractor: () => {
    const values: number[] = [];
    return {
      processChunk(parsedChunk: unknown) {
        for (const value of readChoiceLogprobs(parsedChunk)) {
          if (values.length >= MAX_SCORED_TOKENS) break;
          values.push(value);
        }
      },
      buildMetadata: () => metadata(summarizeLogprobs(values)),
    };
  },
};

/** Both extractors' metadata, merged (the keys never collide). */
export function combineMetadataExtractors(...extractors: MetadataExtractor[]): MetadataExtractor {
  return {
    extractMetadata: async (input) => {
      const parts = await Promise.all(extractors.map((extractor) => extractor.extractMetadata(input)));
      const merged = Object.assign({}, ...parts.filter(Boolean)) as MergedMetadata;
      return Object.keys(merged).length > 0 ? (merged as never) : undefined;
    },
    createStreamExtractor: () => {
      const streams = extractors.map((extractor) => extractor.createStreamExtractor());
      return {
        processChunk(parsedChunk: unknown) {
          for (const stream of streams) stream.processChunk(parsedChunk);
        },
        buildMetadata: () => {
          const merged = Object.assign({}, ...streams.map((stream) => stream.buildMetadata()).filter(Boolean)) as MergedMetadata;
          return Object.keys(merged).length > 0 ? (merged as never) : undefined;
        },
      };
    },
  };
}

type ProviderFetch = typeof globalThis.fetch;

/** Models (provider, endpoint, model) whose server refused `logprobs`, for the life of this process. */
const logprobsUnsupported = new Set<string>();

/** Test hook: forget what was learned. */
export function resetLogprobsSupportForTests(): void {
  logprobsUnsupported.clear();
}

function bodyText(init: RequestInit | undefined): string | undefined {
  return typeof init?.body === "string" ? init.body : undefined;
}

/**
 * Adds `logprobs: true` to a Chat Completions request body. A server that answers HTTP 400 with an
 * error that mentions logprobs gets the same request once more without the field, and that model is
 * not asked again (specs/confidence-aware-handoff.md, "Providers that reject the field").
 */
export function createLogprobsFetch(input: { fetch: ProviderFetch; scope: string }): ProviderFetch {
  return async (request, init) => {
    const text = bodyText(init);
    let body: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = text === undefined ? undefined : JSON.parse(text);
      body = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      body = undefined;
    }
    if (!body || "logprobs" in body) return input.fetch(request, init);
    const key = `${input.scope}\u0000${String(body.model ?? "")}`;
    if (logprobsUnsupported.has(key)) return input.fetch(request, init);
    const response = await input.fetch(request, { ...init, body: JSON.stringify({ ...body, logprobs: true }) });
    if (response.status !== 400) return response;
    const errorText = await response.clone().text().catch(() => "");
    if (!/logprob/iu.test(errorText)) return response;
    logprobsUnsupported.add(key);
    // The refused response is not used: release its connection before the resend.
    await response.body?.cancel().catch(() => undefined);
    return input.fetch(request, init);
  };
}
