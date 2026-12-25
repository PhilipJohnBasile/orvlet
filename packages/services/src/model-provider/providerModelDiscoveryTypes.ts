/** Public types for provider model discovery. */

export type ProviderModelDiscoveryApiType =
  | "openai-chat-completions"
  | "openai-responses"
  | "anthropic-messages";

export type DiscoveredRuntimeKind =
  | "ollama"
  | "lm-studio"
  | "llama.cpp"
  | "vllm"
  | "mlx-serve"
  | "omlx"
  | "magnitude"
  | "mtplx"
  | "inco-splash"
  | "osaurus"
  | "tensorfold"
  | "rapid-mlx"
  | "vmlx"
  | "atomic-chat"
  | "unsloth"
  | "kapitsa"
  | "nonian"
  | "wisp-gateway"
  | "wisp-fim"
  | "orvlet-engine"
  | "openai-compatible"
  | "anthropic-compatible";

export interface DiscoveredModel {
  readonly modelId: string;
  readonly displayName?: string;
  /** The window the endpoint will actually serve, when it reports one. */
  readonly contextWindow?: number;
  /** The model's trained maximum, when it differs from the serving window. */
  readonly maxContextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly supportsImage?: boolean;
  /** Audio input (`input_audio`), when the runtime reports it (specs/orvlet-engine-audio-input.md). */
  readonly supportsAudio?: boolean;
  readonly supportsToolCall?: boolean;
  /** True when the runtime natively accepts `image_url` parts inside `role: "tool"` messages (e.g. Kapitsa 0.2.40). */
  readonly supportsToolImageUrl?: boolean;
  /** Recommended `--image-max-pixels` override when a runtime's default blurs Retina captures. */
  readonly recommendedImageMaxPixels?: number;
  readonly supportsReasoning?: boolean;
  /**
   * Set when the runtime constrains answers to a JSON Schema (OpenAI `response_format: json_schema`);
   * the Orvlet Engine does for every chat model (specs/orvlet-engine-structured-output.md).
   */
  readonly supportsJsonSchemaOutput?: boolean;
  /** Whether a local runtime reports the model as currently loaded in memory. */
  readonly loaded?: boolean;
  /** llama.cpp router source classification; omitted when the server does not report a known value. */
  readonly llamaCppSource?: "preset" | "models_dir" | "cache";
  /** Whether the runtime explicitly reports that this model can be removed from its local cache. */
  readonly deletable?: boolean;
  /**
   * Memory the model needs on this Mac, in bytes, when the runtime reports it (Ollama: loaded size,
   * else size on disk). Stored as the model's `properties.memoryBytes` for memory admission.
   */
  readonly modelMemoryBytes?: number;
  /** VRAM portion of the loaded size in bytes, when reported separately (Ollama `/api/ps` `size_vram`). */
  readonly vramBytes?: number;
  /** Upstream model name when another host serves this model (Ollama `remote_model`). */
  readonly remoteModel?: string;
  /** Upstream hostname (hostname only) when another host serves this model (Ollama `remote_host`). */
  readonly remoteHost?: string;
  /** Reported size of the model's weights in bytes (Ollama `size`, LM Studio `size_bytes`). */
  readonly sizeBytes?: number;
  /**
   * KV cache bytes per token of context (f16), when the runtime reports the model's shape; used
   * only for the "Fits this Mac" estimate (specs/provider-neutral-models.md).
   */
  readonly kvCacheBytesPerToken?: number;
  /**
   * Set when the runtime would serve this unloaded model with its server-wide default context
   * rather than `contextWindow` (Ollama without the model's own `num_ctx`); used only for the
   * "Fits this Mac" estimate. `tokens` is that default as a loaded model on the same server shows
   * it; otherwise the estimate uses Ollama's documented default for `runtimeVersion`.
   */
  readonly defaultServingContext?: {
    readonly runtime: "ollama";
    readonly tokens?: number;
    readonly runtimeVersion?: string;
  };
  /** Optional serving tier advertised by multi-tier local gateways (for example Wisp Gateway `tier: "fim"`). */
  readonly tier?: string;
  /** Embedding and FIM-only completion models cannot run a chat agent turn. */
  readonly kind: "chat" | "embedding" | "completion";
}

export interface ProviderModelDiscoveryResult {
  readonly runtime: DiscoveredRuntimeKind;
  readonly models: readonly DiscoveredModel[];
  /** Plain-English caveats worth showing next to the list, such as a small serving window. */
  readonly notes: readonly string[];
}

export interface ProviderModelDiscoveryInput {
  readonly apiType: ProviderModelDiscoveryApiType;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  /** Per-request timeout. Local endpoints get a shorter default because they answer immediately or not at all. */
  readonly timeoutMs?: number;
}

export class ProviderModelDiscoveryError extends Error {
  constructor(
    message: string,
    readonly code:
      | "invalid-base-url"
      | "unreachable"
      | "unauthorized"
      | "not-found"
      | "unexpected-response"
      | "aborted",
    readonly status?: number,
  ) {
    super(message);
    this.name = "ProviderModelDiscoveryError";
  }
}
