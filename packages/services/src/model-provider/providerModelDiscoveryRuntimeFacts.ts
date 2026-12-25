// Runtime-wide facts a local provider's listing does not carry per model
// (specs/kapitsa-local-provider-row-2150.md). Kept out of providerModelDiscovery.ts so the
// discovery pipeline stays under the source-size cap.
import type { DiscoveredModel, DiscoveredRuntimeKind } from "./providerModelDiscoveryTypes.js";

/**
 * Kapitsa's `/v1/models` adds its own facts to the standard entry (0.2.26 source,
 * specs/kapitsa-local-provider-row-2150.md): `active`/`downloaded` booleans together with
 * serving-capacity integers (`context_fit`, `slots`, `context_length`/`max_context_length`).
 * Explicit non-Kapitsa `owned_by` values always take precedence, and a single generic `active`
 * or `downloaded` boolean alone never classifies a listing as Kapitsa.
 */
export function isKapitsaEntry(entry: Record<string, unknown>): boolean {
  const owner = typeof entry.owned_by === "string" ? entry.owned_by.trim().toLowerCase() : "";
  // Kapitsa 0.2.40 lists its models with owned_by "nace" (the engine vendor's name; real-server run 2026-12-11).
  if (owner === "kapitsa" || owner === "nace") return true;
  if (owner.length > 0) return false;
  const hasActive = typeof entry.active === "boolean";
  const hasDownloaded = typeof entry.downloaded === "boolean";
  const hasContextFit =
    typeof entry.context_fit === "number" && Number.isInteger(entry.context_fit) && entry.context_fit > 0;
  const hasSlots = typeof entry.slots === "number" && Number.isInteger(entry.slots) && entry.slots > 0;
  const hasContextLength =
    (typeof entry.context_length === "number" && Number.isInteger(entry.context_length) && entry.context_length > 0) ||
    (typeof entry.max_context_length === "number" &&
      Number.isInteger(entry.max_context_length) &&
      entry.max_context_length > 0);
  return (
    (hasContextFit && (hasActive || hasDownloaded || hasSlots || hasContextLength)) ||
    (hasActive && hasDownloaded && (hasSlots || hasContextLength))
  );
}

/** True when any listing entry explicitly names a non-Kapitsa runtime in `owned_by`. */
export function hasExplicitNonKapitsaOwner(listing: readonly Record<string, unknown>[]): boolean {
  return listing.some((entry) => {
    const owner = typeof entry.owned_by === "string" ? entry.owned_by.trim().toLowerCase() : "";
    return owner.length > 0 && owner !== "kapitsa" && owner !== "nace";
  });
}

/** Keyless Kapitsa `/health` + `/cluster` signature (0.2.26+, specs/kapitsa-local-provider-row-2150.md). */
export function isKapitsaHealthCluster(health: unknown, cluster: unknown): boolean {
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  return (
    isObject(health) &&
    health.status === "ok" &&
    isObject(cluster) &&
    typeof cluster.proto === "number" &&
    typeof cluster.chip === "string" &&
    typeof cluster.budget_gb === "number" &&
    typeof cluster.tok_s === "number"
  );
}

/** Serving envelope reported by Nonian 1.0's persistent product daemon (`GET /health`). */
export interface NonianServeHealth {
  readonly trunkContextTokens: number;
  readonly chatMaxNewTokens: number;
  readonly model?: string;
}

/** Recognizes Nonian 1.0's loopback product daemon `/health` signature (specs/wisp-local-runtime-integration.md). */
export function readNonianServeHealth(health: unknown): NonianServeHealth | undefined {
  if (typeof health !== "object" || health === null || Array.isArray(health)) return undefined;
  const record = health as Record<string, unknown>;
  if (record.status !== "ok" || record.mode !== "serve") return undefined;
  const trunkContextTokens = record.trunk_context_tokens;
  const chatMaxNewTokens = record.chat_max_new_tokens;
  if (
    typeof trunkContextTokens !== "number" ||
    !Number.isInteger(trunkContextTokens) ||
    trunkContextTokens <= 0 ||
    typeof chatMaxNewTokens !== "number" ||
    !Number.isInteger(chatMaxNewTokens) ||
    chatMaxNewTokens <= 0
  ) {
    return undefined;
  }
  const model = typeof record.model === "string" && record.model.trim() ? record.model.trim() : undefined;
  return {
    trunkContextTokens,
    chatMaxNewTokens,
    ...(model ? { model } : {}),
  };
}

function asCompletionModel(model: DiscoveredModel): DiscoveredModel {
  const { supportsToolCall, supportsReasoning, ...rest } = model;
  return {
    ...rest,
    ...(supportsToolCall === false ? { supportsToolCall: false } : {}),
    ...(supportsReasoning === false ? { supportsReasoning: false } : {}),
    kind: "completion",
  };
}

/**
 * Inco Splash lists no reasoning facts, but every chat model it serves honours `reasoning_effort` and
 * `chat_template_kwargs.enable_thinking` (its chat-template layer reads both; measured on Splash 1.3.2),
 * so its chat models are reasoning-capable unless an entry says otherwise. Kapitsa serves tools for
 * every chat model its templates render (its Anthropic Messages and Chat Completions surfaces both
 * accept `tools`), and its listing carries no per-model tool flag.
 */
export function withRuntimeFacts(
  models: DiscoveredModel[],
  runtime: DiscoveredRuntimeKind,
  nonianHealth?: NonianServeHealth,
): DiscoveredModel[] {
  if (runtime === "nonian") {
    return models.map((model) =>
      model.kind === "chat"
        ? {
            ...model,
            ...(model.contextWindow === undefined && nonianHealth
              ? { contextWindow: nonianHealth.trunkContextTokens }
              : {}),
            ...(model.maxOutputTokens === undefined && nonianHealth
              ? { maxOutputTokens: nonianHealth.chatMaxNewTokens }
              : {}),
            ...(model.supportsToolCall === undefined ? { supportsToolCall: true } : {}),
            ...(model.supportsReasoning === undefined ? { supportsReasoning: true } : {}),
            ...(model.loaded === undefined && nonianHealth ? { loaded: true } : {}),
          }
        : model.kind === "completion"
          ? asCompletionModel(model)
          : model,
    );
  }
  if (runtime === "wisp-fim") {
    return models.map((model) => (model.kind === "embedding" ? model : asCompletionModel(model)));
  }
  if (runtime === "inco-splash") {
    return models.map((model) =>
      model.kind === "chat" && model.supportsReasoning === undefined
        ? { ...model, supportsReasoning: true }
        : model.kind === "completion"
          ? asCompletionModel(model)
          : model,
    );
  }
  if (runtime === "kapitsa") {
    return models.map((model) =>
      model.kind === "chat"
        ? {
            ...model,
            ...(model.supportsToolCall === undefined ? { supportsToolCall: true } : {}),
            ...(model.supportsToolImageUrl === undefined ? { supportsToolImageUrl: true } : {}),
            ...(model.recommendedImageMaxPixels === undefined
              ? { recommendedImageMaxPixels: 4_194_304 }
              : {}),
          }
        : model.kind === "completion"
          ? asCompletionModel(model)
          : model,
    );
  }
  if (runtime === "wisp-gateway") {
    return models.map((model) => {
      if (model.kind === "embedding") return model;
      const isFimEntry =
        model.kind === "completion" ||
        model.tier?.toLowerCase() === "fim" ||
        /(?:^|[-_./])fim$/iu.test(model.modelId);
      if (isFimEntry) return asCompletionModel(model);
      return {
        ...model,
        ...(model.supportsToolCall === undefined ? { supportsToolCall: true } : {}),
        ...(model.supportsReasoning === undefined ? { supportsReasoning: true } : {}),
      };
    });
  }
  return models.map((model) => (model.kind === "completion" ? asCompletionModel(model) : model));
}
