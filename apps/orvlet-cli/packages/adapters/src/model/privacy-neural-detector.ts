// The privacy filter's optional neural lane (specs/privacy-filter.md, "Neural detection"): a local
// BERT token classifier run by the Orvlet Engine (`POST /v1/encoder/predict`, task `token-classify`)
// on this Mac. Every text is cut into window-sized pieces at white space; the per-token labels become
// exact character spans (`neuralSpansFromTokens`). Any failure throws, and the filter executor then
// masks with the deterministic detectors only and reports that the lane did not run.
import {
  NeuralAlignmentError,
  neuralSpansFromTokens,
  neuralTextChunks,
  type NeuralSpan,
  type NeuralTokenLabel,
  type PrivacyFilterNeuralCategory,
} from "@orvlet/shared/privacy-filter";

export interface PrivacyNeuralDetector {
  /** Spans for each text, in the same order. Throws when the model cannot run or its answer cannot be aligned. */
  detect(texts: readonly string[], signal?: AbortSignal): Promise<NeuralSpan[][]>;
}

export interface NeuralEngineEndpoint {
  baseUrl: string;
  headers: Record<string, string>;
}

const DEFAULT_CHUNK_CHARS = 1_000;
const MIN_CHUNK_CHARS = 64;
const DEFAULT_TIMEOUT_MS = 30_000;
const WINDOW_ERROR = /token window|exceeds/iu;

export class PrivacyNeuralUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrivacyNeuralUnavailableError";
  }
}

function parsePrediction(value: unknown): NeuralTokenLabel[] {
  const record = value as { task?: unknown; input_ids?: unknown; predictions?: unknown } | null;
  if (!record || record.task !== "token-classify" || !Array.isArray(record.predictions) || !Array.isArray(record.input_ids)) {
    throw new PrivacyNeuralUnavailableError("The Orvlet Engine returned no token labels.");
  }
  if (record.predictions.length !== record.input_ids.length) {
    throw new PrivacyNeuralUnavailableError("The Orvlet Engine returned token labels that do not match its tokens.");
  }
  return record.predictions.map((item, position) => {
    const entry = item as Record<string, unknown>;
    if (
      entry.position !== position || typeof entry.token !== "string" || typeof entry.special !== "boolean" ||
      typeof entry.label !== "string" || typeof entry.probability !== "number" || !(entry.probability >= 0 && entry.probability <= 1)
    ) {
      throw new PrivacyNeuralUnavailableError("The Orvlet Engine returned an invalid token label.");
    }
    return { token: entry.token, special: entry.special, label: entry.label, probability: entry.probability };
  });
}

export function createOrvletEngineNeuralDetector(input: {
  /** Absolute folder of the token classifier checkpoint. */
  checkpoint: string;
  categories: readonly PrivacyFilterNeuralCategory[];
  minScore: number;
  resolveEndpoint: (signal?: AbortSignal) => Promise<NeuralEngineEndpoint | undefined>;
  transport?: typeof globalThis.fetch;
  timeoutMs?: number;
  chunkChars?: number;
}): PrivacyNeuralDetector {
  const transport = input.transport ?? globalThis.fetch;
  const predict = async (endpoint: NeuralEngineEndpoint, text: string, signal: AbortSignal): Promise<NeuralTokenLabel[]> => {
    const response = await transport(new URL("/v1/encoder/predict", endpoint.baseUrl), {
      method: "POST",
      headers: { ...endpoint.headers, "content-type": "application/json" },
      body: JSON.stringify({ model: `bert-task:${input.checkpoint}`, task: "token-classify", text }),
      signal,
      redirect: "error",
    });
    const body = (await response.json().catch(() => undefined)) as { error?: { message?: string } } | undefined;
    if (!response.ok) {
      const message = typeof body?.error?.message === "string" ? body.error.message : `HTTP ${response.status}`;
      throw new PrivacyNeuralUnavailableError(`The Orvlet Engine could not classify the text (${message}).`);
    }
    return parsePrediction(body);
  };
  const spansOf = async (endpoint: NeuralEngineEndpoint, text: string, signal: AbortSignal, chunkChars: number): Promise<NeuralSpan[]> => {
    const spans: NeuralSpan[] = [];
    for (const chunk of neuralTextChunks(text, chunkChars)) {
      let tokens: NeuralTokenLabel[];
      try {
        tokens = await predict(endpoint, chunk.text, signal);
      } catch (error) {
        // A piece too long for the encoder window is cut again; nothing is ever truncated.
        if (error instanceof PrivacyNeuralUnavailableError && WINDOW_ERROR.test(error.message) && chunkChars > MIN_CHUNK_CHARS) {
          for (const span of await spansOf(endpoint, chunk.text, signal, Math.floor(chunkChars / 2))) {
            spans.push({ ...span, start: span.start + chunk.offset, end: span.end + chunk.offset });
          }
          continue;
        }
        throw error;
      }
      let found: NeuralSpan[] | undefined;
      let alignment: unknown;
      // A cased checkpoint aligns with the text as it is; an uncased one after lower-casing.
      for (const lowercase of [false, true]) {
        try {
          found = neuralSpansFromTokens(chunk.text, tokens, { categories: input.categories, minScore: input.minScore, lowercase });
          break;
        } catch (error) {
          if (!(error instanceof NeuralAlignmentError)) throw error;
          alignment = error;
        }
      }
      if (!found) throw new PrivacyNeuralUnavailableError((alignment as Error).message);
      for (const span of found) spans.push({ ...span, start: span.start + chunk.offset, end: span.end + chunk.offset });
    }
    return spans;
  };
  return {
    async detect(texts, signal) {
      const deadline = AbortSignal.timeout(input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const endpoint = await input.resolveEndpoint(combined);
      if (!endpoint) throw new PrivacyNeuralUnavailableError("The Orvlet Engine is not available to this task.");
      const result: NeuralSpan[][] = [];
      for (const text of texts) result.push(text.trim().length === 0 ? [] : await spansOf(endpoint, text, combined, input.chunkChars ?? DEFAULT_CHUNK_CHARS));
      return result;
    },
  };
}
