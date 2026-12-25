// Reasoning levels of discovered models (specs/provider-neutral-models.md, "Fetch models").
import { extractManualModelConfig, type ModelConfigObject } from "@orvlet/provider";
import type { DiscoveredModel, DiscoveredRuntimeKind } from "./providerModelDiscovery.js";

/**
 * Reasoning switch for Nonian 1.0's strict `product_config.py` contract: accepts only
 * `"off" | "low" | "high" | "xhigh"` (never `"none"`), omits the field for `"default"`, and avoids
 * `chat_template_kwargs` when direct `reasoning_effort` suffices (specs/wisp-local-runtime-integration.md).
 */
export const NONIAN_REASONING_SPEC = {
  values: ["default", "none", "low", "high", "xhigh"] as readonly string[],
  map: 'reasoningLevel == "default" ? {} : {"reasoning_effort": reasoningLevel == "none" || reasoningLevel == "disabled" ? "off" : reasoningLevel}',
};

/**
 * Reasoning switch for local runtimes that report a model can reason. Each runtime honours a
 * different field (measured): Ollama and llama.cpp `reasoning_effort`, MLX LM and oMLX
 * `chat_template_kwargs.enable_thinking`, Rapid-MLX both. Every runtime tolerates the other field,
 * so a local reasoning model gets both.
 */
export const LOCAL_REASONING_MAP = `{
  "reasoning_effort": reasoningLevel == "disabled" ? "none" : "high",
  "chat_template_kwargs": {
    "enable_thinking": reasoningLevel != "disabled"
  }
}`;

/**
 * Reasoning switch for DashScope OpenAI-compatible Qwen endpoints (`enable_thinking` + optional
 * `thinking_budget`; `specs/qwen-execution-hardening.md`).
 */
export const DASHSCOPE_QWEN_REASONING_MAP = `reasoningLevel == "disabled"
  ? { "enable_thinking": false }
  : reasoningLevel == "low"
  ? { "enable_thinking": true, "thinking_budget": 2048 }
  : reasoningLevel == "medium"
  ? { "enable_thinking": true, "thinking_budget": 8192 }
  : reasoningLevel == "high"
  ? { "enable_thinking": true, "thinking_budget": 32768 }
  : { "enable_thinking": true }`;

const DASHSCOPE_COMPAT_HOSTS = new Set([
  "dashscope.aliyuncs.com",
  "dashscope-intl.aliyuncs.com",
  "dashscope-us.aliyuncs.com",
]);

export function isDashScopeCompatibleBaseUrl(baseUrl: string | null | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const parsed = new URL(baseUrl);
    return (
      parsed.protocol === "https:" &&
      DASHSCOPE_COMPAT_HOSTS.has(parsed.hostname.toLowerCase()) &&
      parsed.pathname.includes("/compatible-mode/")
    );
  } catch {
    return false;
  }
}

/**
 * Reasoning switch for Apache-2.0 Qwen3.8 endpoints (`preserve_thinking: true` by default and
 * native `reasoning_effort` levels `low` / `medium` / `xhigh`; `specs/qwen-execution-hardening.md` §15).
 */
export const QWEN38_REASONING_MAP = `reasoningLevel == "disabled"
  ? { "enable_thinking": false, "preserve_thinking": false }
  : reasoningLevel == "low"
  ? { "enable_thinking": true, "preserve_thinking": true, "reasoning_effort": "low" }
  : reasoningLevel == "xhigh" || reasoningLevel == "high"
  ? { "enable_thinking": true, "preserve_thinking": true, "reasoning_effort": "xhigh" }
  : { "enable_thinking": true, "preserve_thinking": true, "reasoning_effort": "medium" }`;

export function qwenReasoningSpecForEndpoint(input: {
  readonly baseUrl?: string | null;
  readonly localChatCompletions: boolean;
  readonly modelId?: string | null;
}): { values: readonly string[]; map: string } {
  if (input.modelId && /(?:^|[/:_\-.])qwen3[._]8(?:[._\-:/]|$)/iu.test(input.modelId)) {
    return {
      values: ["disabled", "low", "medium", "xhigh"],
      map: QWEN38_REASONING_MAP,
    };
  }
  if (isDashScopeCompatibleBaseUrl(input.baseUrl)) {
    return {
      values: ["disabled", "enabled", "low", "medium", "high"],
      map: DASHSCOPE_QWEN_REASONING_MAP,
    };
  }
  return {
    values: ["disabled", "enabled"],
    map: input.localChatCompletions
      ? LOCAL_REASONING_MAP
      : '{"chat_template_kwargs":{"enable_thinking":reasoningLevel!="disabled"}}',
  };
}

interface ReasoningSpec {
  values: readonly string[];
  map: string;
}

/** Whether a reasoning map writes nothing to the request, so extra levels would change nothing on the wire. */
function isEmptyReasoningMap(map: string): boolean {
  return map.trim() === "{}";
}

/**
 * The disabled/enabled spec for a model the server reports can reason, or undefined to keep `current`.
 * Bedrock Converse drops every standard reasoning field (thinking-audit F1/F2), and a non-local
 * upgrade keeps the resolved map, so an empty map would offer levels that send nothing: both keep
 * the single honest `default` level instead of attaching a fake control.
 */
export function discoveredReasoningSpec(
  current: ReasoningSpec,
  model: Pick<DiscoveredModel, "supportsReasoning">,
  localChatCompletions: boolean,
  apiType?: string | null,
  runtime?: DiscoveredRuntimeKind,
): ReasoningSpec | undefined {
  if (apiType === "bedrock-converse") return undefined;
  if (model.supportsReasoning !== true) return undefined;
  if (current.values.length !== 1 || current.values[0] !== "default") return undefined;
  if (runtime === "nonian") return NONIAN_REASONING_SPEC;
  if (localChatCompletions) return { values: ["disabled", "enabled"], map: LOCAL_REASONING_MAP };
  if (isEmptyReasoningMap(current.map)) return undefined;
  return { values: ["disabled", "enabled"], map: current.map };
}

/** The effective config's reasoning spec, when present. */
function reasoningSpecOf(config: unknown): ReasoningSpec | undefined {
  const spec = (config as { optionSpecs?: { reasoningLevel?: unknown } } | undefined)?.optionSpecs?.reasoningLevel;
  if (!spec || typeof spec !== "object") return undefined;
  const { values, map } = spec as { values?: unknown; map?: unknown };
  return Array.isArray(values) && typeof map === "string" ? { values: values as string[], map } : undefined;
}

/** Whether Fetch models would give an added model the server's reasoning levels. */
export function reasoningRefreshable(
  model: { effectiveConfig: unknown },
  discovered: Pick<DiscoveredModel, "supportsReasoning">,
  localChatCompletions: boolean,
  apiType?: string | null,
  runtime?: DiscoveredRuntimeKind,
): boolean {
  const current = reasoningSpecOf(model.effectiveConfig);
  return current !== undefined && discoveredReasoningSpec(current, discovered, localChatCompletions, apiType, runtime) !== undefined;
}

/** Configured context window on a saved model, when positive and finite. */
export function configuredContextWindow(config: unknown): number | undefined {
  const properties = (config as { properties?: { contextWindow?: unknown } } | undefined)?.properties;
  const value = properties?.contextWindow;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Existing-model refresh metadata shared by HTTP and Orvlet Engine model discovery. */
export function existingModelDiscoveryMetadata(
  existingModels: ReadonlyArray<{ readonly modelId: string; readonly effectiveConfig: unknown }>,
  discoveredModels: ReadonlyArray<Pick<DiscoveredModel, "modelId" | "supportsReasoning">>,
  localChatCompletions: boolean,
  apiType?: string | null,
  runtime?: DiscoveredRuntimeKind,
): {
  readonly existingModelIds: readonly string[];
  readonly existingReasoningRefreshable: readonly string[];
  readonly existingContextWindows: Readonly<Record<string, number>>;
} {
  return {
    existingModelIds: existingModels.map((model) => model.modelId),
    existingReasoningRefreshable: existingModels
      .filter((model) => {
        const discovered = discoveredModels.find((item) => item.modelId === model.modelId);
        return (
          discovered !== undefined &&
          reasoningRefreshable(model, discovered, localChatCompletions, apiType, runtime)
        );
      })
      .map((model) => model.modelId),
    existingContextWindows: Object.fromEntries(
      existingModels.flatMap((model) => {
        const contextWindow = configuredContextWindow(model.effectiveConfig);
        return contextWindow === undefined ? [] : [[model.modelId, contextWindow]];
      }),
    ),
  };
}

/**
 * Personal configuration giving an added model the reasoning levels its server reports, applied on
 * top of `base` (the window refresh, when there is one), or undefined when nothing changes.
 */
export function servingReasoningConfig(
  model: { effectiveConfig: unknown; personalExactConfig?: unknown },
  discovered: Pick<DiscoveredModel, "supportsReasoning">,
  localChatCompletions: boolean,
  base?: ModelConfigObject,
  apiType?: string | null,
  runtime?: DiscoveredRuntimeKind,
): ModelConfigObject | undefined {
  const current = reasoningSpecOf(model.effectiveConfig);
  const next = current && discoveredReasoningSpec(current, discovered, localChatCompletions, apiType, runtime);
  if (!next) return undefined;
  const start = (base ??
    ({
      ...(structuredClone(model.personalExactConfig ?? {}) as object),
      ...structuredClone(extractManualModelConfig(model.effectiveConfig as ModelConfigObject)),
    } as unknown)) as { optionSpecs?: Record<string, unknown> };
  return { ...start, optionSpecs: { ...start.optionSpecs, reasoningLevel: next } } as unknown as ModelConfigObject;
}

/**
 * Personal configuration giving an added model the tool calling its server now reports, applied on
 * top of `base` (the earlier refreshes), or undefined when nothing changes. A Tool calling mode the
 * user chose (`properties.toolCalling`) is never overridden (specs/provider-neutral-models.md).
 */
/** The stored upstream-serving label for a discovered model, or undefined when it is not remote. */
export function remoteServingOf(
  discovered: Pick<DiscoveredModel, "remoteModel" | "remoteHost">,
): { model?: string; host?: string } | undefined {
  if (discovered.remoteModel === undefined && discovered.remoteHost === undefined) return undefined;
  return {
    ...(discovered.remoteModel !== undefined ? { model: discovered.remoteModel } : {}),
    ...(discovered.remoteHost !== undefined ? { host: discovered.remoteHost } : {}),
  };
}

/**
 * Personal configuration giving an added model the upstream serving its server now reports,
 * applied on top of `base` (the earlier refreshes), or undefined when nothing changes. A model
 * the server no longer reports as remote has the stored label cleared, never left stale
 * (specs/provider-neutral-models.md).
 */
export function servingRemoteProvenanceConfig(
  model: { effectiveConfig: unknown; personalExactConfig?: unknown },
  discovered: Pick<DiscoveredModel, "remoteModel" | "remoteHost">,
  base?: ModelConfigObject,
): ModelConfigObject | undefined {
  const next = remoteServingOf(discovered);
  const current = (
    model.effectiveConfig as { properties?: { remoteServing?: { model?: unknown; host?: unknown } } }
  ).properties?.remoteServing;
  const currentLabel =
    current && (typeof current.model === "string" || typeof current.host === "string")
      ? {
          ...(typeof current.model === "string" ? { model: current.model } : {}),
          ...(typeof current.host === "string" ? { host: current.host } : {}),
        }
      : undefined;
  if (JSON.stringify(currentLabel ?? null) === JSON.stringify(next ?? null)) return undefined;
  const start = (base ??
    ({
      ...(structuredClone(model.personalExactConfig ?? {}) as object),
      ...structuredClone(extractManualModelConfig(model.effectiveConfig as ModelConfigObject)),
    } as unknown)) as { properties?: Record<string, unknown> };
  const properties = { ...start.properties };
  if (next) properties.remoteServing = next;
  else delete properties.remoteServing;
  return { ...start, properties } as unknown as ModelConfigObject;
}

export function servingToolCallConfig(
  model: { effectiveConfig: unknown; personalExactConfig?: unknown },
  discovered: Pick<DiscoveredModel, "supportsToolCall">,
  base?: ModelConfigObject,
): ModelConfigObject | undefined {
  const reported = discovered.supportsToolCall;
  const properties = (model.effectiveConfig as { properties?: { supportsToolCall?: unknown; toolCalling?: unknown } })
    .properties;
  if (reported === undefined || properties?.supportsToolCall === reported || properties?.toolCalling !== undefined) {
    return undefined;
  }
  const start = (base ??
    ({
      ...(structuredClone(model.personalExactConfig ?? {}) as object),
      ...structuredClone(extractManualModelConfig(model.effectiveConfig as ModelConfigObject)),
    } as unknown)) as { properties?: Record<string, unknown> };
  return { ...start, properties: { ...start.properties, supportsToolCall: reported } } as unknown as ModelConfigObject;
}
