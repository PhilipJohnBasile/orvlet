// Optional embeddings for knowledge collections (specs/knowledge-collections.md, "Embeddings").
// The provider interface is what the indexer and search use; the OpenAI-compatible provider is
// the one shipped implementation. One request per batch, no hidden retries.
import { isLocalNetworkHost } from "@orvlet/provider";
import type { KnowledgeEmbeddingView } from "@orvlet/shared";

export interface KnowledgeEmbeddingProvider {
  /** Names the endpoint and model; stored vectors are used only while it matches. */
  readonly identity: string;
  embed(texts: readonly string[], signal?: AbortSignal): Promise<Float32Array[]>;
  /**
   * Asks the provider which vectors it produces now, so a rebuild compares stored vectors with the
   * current identity (specs/orvlet-engine-embedding-runtime-identity.md). Only the Orvlet Engine
   * reports one; `identity` may change after it resolves.
   */
  refreshIdentity?(signal?: AbortSignal): Promise<void>;
}

export interface KnowledgeEmbeddingConfig {
  baseUrl: string;
  model: string;
}

/** The bundled Orvlet Engine; the encoder is the Model library's `orvletEmbeddingModel` setting. */
export interface KnowledgeEngineEmbeddingConfig {
  provider: "orvlet-engine";
}

/** What the knowledge store records as the embeddings choice. */
export type KnowledgeEmbeddingSetting = KnowledgeEmbeddingConfig | KnowledgeEngineEmbeddingConfig;

export function isEngineEmbeddingSetting(setting: KnowledgeEmbeddingSetting | undefined): setting is KnowledgeEngineEmbeddingConfig {
  return (setting as KnowledgeEngineEmbeddingConfig | undefined)?.provider === "orvlet-engine";
}

/**
 * The Host's access to its Orvlet Engine for embeddings. Structurally the embedding half of
 * `OrvletEngineMediaService` plus the chosen model read from settings (which never starts the engine).
 */
export interface KnowledgeEngineEmbeddingAccess {
  /** `orvletEmbeddingModel` from the Host's settings; null when none is chosen. Never starts the engine. */
  chosenModel(): Promise<string | null>;
  /** Encodes 1–64 texts (64 KiB of UTF-8 combined) with the engine's configured encoder; starts the engine. */
  embed(
    texts: readonly string[],
    options?: { signal?: AbortSignal },
  ): Promise<{
    readonly model: string;
    readonly vectors: readonly (readonly number[] | Float32Array)[];
    /** The engine's compatibility identity of these vectors (encoder files, preprocessing, runtime revisions). */
    readonly identity?: string;
  }>;
}

export const KNOWLEDGE_ENGINE_NO_MODEL =
  "No embedding model is chosen for the Orvlet Engine. Choose one in Settings → Model library → Use for embeddings.";
export const KNOWLEDGE_ENGINE_UNAVAILABLE = "The Orvlet Engine is only available in the Orvlet desktop app on this Mac.";
const KNOWLEDGE_ENGINE_MODEL_CHANGED =
  "The Orvlet Engine used another embedding model than the one chosen. Run Reindex.";
export const KNOWLEDGE_ENGINE_IDENTITY_CHANGED =
  "The Orvlet Engine's embedding model files, processing or runtime changed, so earlier vectors no longer match. Run Reindex to rebuild the vectors; documents and sources are unchanged.";
export const KNOWLEDGE_ENGINE_NO_IDENTITY =
  "The Orvlet Engine did not report which encoder files and runtime produced these vectors, so they were not stored. Update Orvlet.";
/** The engine accepts at most 64 KiB of UTF-8 per request; keep a margin. */
const ENGINE_REQUEST_MAX_BYTES = 60 * 1024;
const ENGINE_REQUEST_MAX_TEXTS = 64;

export const KNOWLEDGE_EMBEDDING_BATCH_SIZE = 32;
const EMBEDDING_TIMEOUT_MS = 60_000;
/** Longest input sent for one text; chunks are shorter, queries are capped by the tool. */
const EMBEDDING_INPUT_MAX_CHARS = 8_000;

export class KnowledgeEmbeddingError extends Error {}

/** True for an endpoint on this Mac: `localhost`, `127.0.0.0/8` or `::1` (specs/agent-memory.md). */
export function isLoopbackEmbeddingEndpoint(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  } catch {
    return false;
  }
  return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/u.test(host);
}

/** Validates a user-entered endpoint URL; returns the normalized base URL without a trailing slash. */
export function normalizeEmbeddingBaseUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new KnowledgeEmbeddingError("Enter the endpoint as a full URL, for example http://127.0.0.1:11434/v1.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new KnowledgeEmbeddingError("The embeddings endpoint must use http or https.");
  }
  if (url.username || url.password) {
    throw new KnowledgeEmbeddingError("Put the API key in the key field, not in the URL.");
  }
  url.hash = "";
  url.search = "";
  return url.toString().replace(/\/+$/u, "");
}

/** Validates the endpoint URL and model name a user entered. */
export function parseKnowledgeEmbeddingConfig(input: { baseUrl: unknown; model: unknown }): KnowledgeEmbeddingConfig {
  const model = typeof input.model === "string" ? input.model.trim() : "";
  if (!model || model.length > 200) throw new KnowledgeEmbeddingError("Enter the embedding model name.");
  return { baseUrl: normalizeEmbeddingBaseUrl(typeof input.baseUrl === "string" ? input.baseUrl : ""), model };
}

export function isLocalEmbeddingEndpoint(baseUrl: string): boolean {
  try {
    return isLocalNetworkHost(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

export function buildKnowledgeEmbeddingView(
  config: KnowledgeEmbeddingSetting | undefined,
  hasApiKey: boolean,
  engine: { available: boolean; chosenModel: string | null },
): KnowledgeEmbeddingView {
  const engineAvailable = engine.available;
  if (!config) return { configured: false, hasApiKey, engineAvailable };
  if (isEngineEmbeddingSetting(config)) {
    const problem = !engine.available ? KNOWLEDGE_ENGINE_UNAVAILABLE : !engine.chosenModel ? KNOWLEDGE_ENGINE_NO_MODEL : undefined;
    return {
      configured: true,
      provider: "orvlet-engine",
      hasApiKey,
      engineAvailable,
      ...(engine.chosenModel ? { model: engine.chosenModel } : {}),
      ...(problem ? { problem } : {}),
    };
  }
  return {
    configured: true,
    provider: "openai-compatible",
    baseUrl: config.baseUrl,
    model: config.model,
    hasApiKey,
    engineAvailable,
    localEndpoint: isLocalEmbeddingEndpoint(config.baseUrl),
  };
}

export function embeddingIdentity(config: KnowledgeEmbeddingConfig): string {
  return `openai-compatible|${config.baseUrl}|${config.model}`;
}

/**
 * Vectors of the engine are tied to the chosen encoder and to the native compatibility identity
 * last observed for it (encoder file contents, preprocessing, exact runtime revisions). Without an
 * observation the identity is "unverified", which no stored vector carries.
 */
export function engineEmbeddingIdentity(model: string | null, nativeIdentity?: string): string {
  return `orvlet-engine|${model ?? ""}|${nativeIdentity ?? "unverified"}`;
}

/** Text the engine encodes to learn its current identity; the vector is discarded. */
const ENGINE_IDENTITY_PROBE = ".";

/** Splits texts into engine requests of at most 64 texts and 60 KiB of UTF-8. */
export function splitEngineEmbeddingBatches(texts: readonly string[]): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let bytes = 0;
  for (const text of texts) {
    const size = Buffer.byteLength(text, "utf8");
    if (current.length > 0 && (bytes + size > ENGINE_REQUEST_MAX_BYTES || current.length >= ENGINE_REQUEST_MAX_TEXTS)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(text);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * Embeddings from this Host's Orvlet Engine. `model` is the chosen encoder read from settings when
 * the provider is made; without one (or without an engine on this host) `embed` fails before the
 * engine is contacted. An answer from another encoder is refused so vectors never mix.
 */
export function createOrvletEngineEmbeddingProvider(options: {
  model: string | null;
  engine: KnowledgeEngineEmbeddingAccess | undefined;
  /** The native identity last observed for `model` on this Host. */
  observedIdentity?: string;
  /** Persists a newly observed native identity. */
  observe?: (model: string, identity: string) => Promise<void>;
}): KnowledgeEmbeddingProvider {
  const { model, engine } = options;
  let native = options.observedIdentity;
  /** Records what the engine reported; returns whether it differs from the identity in use. */
  async function observed(reported: string | undefined): Promise<boolean> {
    if (!reported || !isEngineIdentityText(reported)) throw new KnowledgeEmbeddingError(KNOWLEDGE_ENGINE_NO_IDENTITY);
    if (reported === native) return false;
    if (model) await options.observe?.(model, reported);
    return true;
  }
  async function request(batch: readonly string[], signal: AbortSignal | undefined) {
    if (!engine) throw new KnowledgeEmbeddingError(KNOWLEDGE_ENGINE_UNAVAILABLE);
    if (!model) throw new KnowledgeEmbeddingError(KNOWLEDGE_ENGINE_NO_MODEL);
    let result: Awaited<ReturnType<KnowledgeEngineEmbeddingAccess["embed"]>>;
    try {
      result = await engine.embed(batch, signal ? { signal } : {});
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new KnowledgeEmbeddingError(redactEmbeddingSecrets(error instanceof Error ? error.message : String(error), undefined));
    }
    if (result.model !== model) throw new KnowledgeEmbeddingError(KNOWLEDGE_ENGINE_MODEL_CHANGED);
    return result;
  }
  return {
    get identity() {
      return engineEmbeddingIdentity(model, native);
    },
    async refreshIdentity(signal) {
      const result = await request([ENGINE_IDENTITY_PROBE], signal);
      if (await observed(result.identity)) native = result.identity;
    },
    async embed(texts, signal) {
      if (texts.length === 0) return [];
      if (!engine) throw new KnowledgeEmbeddingError(KNOWLEDGE_ENGINE_UNAVAILABLE);
      if (!model) throw new KnowledgeEmbeddingError(KNOWLEDGE_ENGINE_NO_MODEL);
      const vectors: Float32Array[] = [];
      for (const batch of splitEngineEmbeddingBatches(
        // The engine refuses empty texts; a blank chunk gets a placeholder of its own.
        texts.map((text) => {
          const cut = text.slice(0, EMBEDDING_INPUT_MAX_CHARS);
          return cut.trim() ? cut : ".";
        }),
      )) {
        const result = await request(batch, signal);
        // Vectors of another identity than the one they would be stored under are never returned.
        if (await observed(result.identity)) throw new KnowledgeEmbeddingError(KNOWLEDGE_ENGINE_IDENTITY_CHANGED);
        if (result.vectors.length !== batch.length || !result.vectors.every((vector) => isFiniteVector(vector))) {
          throw new KnowledgeEmbeddingError("The Orvlet Engine returned embeddings that do not match the request.");
        }
        // Float32 vectors (both engine transports) are already Host-owned; plain arrays are converted.
        for (const vector of result.vectors) vectors.push(vector instanceof Float32Array ? vector : Float32Array.from(vector));
      }
      if (new Set(vectors.map((vector) => vector.length)).size > 1) {
        throw new KnowledgeEmbeddingError("The Orvlet Engine returned vectors of an unexpected shape.");
      }
      return vectors;
    },
  };
}

function isEngineIdentityText(value: string): boolean {
  return value.length <= 2048 && !/\p{Cc}/u.test(value);
}

function isNumberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "number" && Number.isFinite(entry));
}

function isFiniteVector(value: unknown): value is readonly number[] | Float32Array {
  if (value instanceof Float32Array) return value.length > 0 && value.every(Number.isFinite);
  return isNumberArray(value);
}

/**
 * Removes the API key and anything that looks like a bearer token or an API key from endpoint text
 * before it becomes an error message (shown in Settings, stored with the index and logged).
 */
export function redactEmbeddingSecrets(text: string, apiKey: string | undefined): string {
  let result = text;
  if (apiKey && apiKey.length >= 4) result = result.split(apiKey).join("[redacted]");
  return result
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{4,}/giu, "$1 [redacted]")
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/gu, "[redacted]")
    .replace(/(api[_-]?key["'\s:=]+)[^\s"',}]{4,}/giu, "$1[redacted]");
}

/**
 * `POST <baseUrl>/embeddings` with `{ model, input }`. A public host needs an API key; a host on
 * this Mac or the local network gets no invented one.
 */
export function createOpenAiCompatibleEmbeddingProvider(options: {
  config: KnowledgeEmbeddingConfig;
  apiKey?: string | null;
  fetch: typeof fetch;
}): KnowledgeEmbeddingProvider {
  const { config } = options;
  const apiKey = options.apiKey?.trim() || undefined;
  return {
    identity: embeddingIdentity(config),
    async embed(texts, signal) {
      if (texts.length === 0) return [];
      if (!apiKey && !isLocalEmbeddingEndpoint(config.baseUrl)) {
        throw new KnowledgeEmbeddingError("This embeddings endpoint is not on this Mac or the local network; save an API key for it.");
      }
      const timeout = AbortSignal.timeout(EMBEDDING_TIMEOUT_MS);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let response: Response;
      try {
        response = await options.fetch(`${config.baseUrl}/embeddings`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify({
            model: config.model,
            input: texts.map((text) => text.slice(0, EMBEDDING_INPUT_MAX_CHARS)),
          }),
          signal: combined,
          // A redirect would resend the passages (and the key) to wherever it points; refuse it.
          redirect: "error",
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new KnowledgeEmbeddingError(
          timeout.aborted
            ? "The embeddings endpoint did not answer within 60 seconds."
            : redactEmbeddingSecrets(
                `The embeddings endpoint could not be reached (redirects are not followed): ${error instanceof Error ? error.message : String(error)}`,
                apiKey,
              ),
        );
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 300).replace(/\s+/gu, " ").trim();
        // The message is shown and logged; an endpoint that echoes the request must not leak the key.
        throw new KnowledgeEmbeddingError(
          redactEmbeddingSecrets(`The embeddings endpoint answered ${response.status}${detail ? `: ${detail}` : ""}`, apiKey),
        );
      }
      const body = (await response.json().catch(() => null)) as { data?: unknown } | null;
      const data = Array.isArray(body?.data) ? body.data : null;
      if (!data || data.length !== texts.length) {
        throw new KnowledgeEmbeddingError("The embeddings endpoint returned an unexpected response.");
      }
      const ordered = [...data].sort(
        (left, right) => Number((left as { index?: unknown }).index ?? 0) - Number((right as { index?: unknown }).index ?? 0),
      );
      const vectors = ordered.map((entry) => (entry as { embedding?: unknown }).embedding);
      if (!vectors.every(isNumberArray) || new Set(vectors.map((vector) => vector.length)).size !== 1) {
        throw new KnowledgeEmbeddingError("The embeddings endpoint returned vectors of an unexpected shape.");
      }
      return vectors.map((vector) => Float32Array.from(vector));
    },
  };
}
