import { DEFAULT_ORVLET_MODEL_CONTEXT_BUDGET_STRATEGY as DEFAULT_BUDGET_STRATEGY } from "@orvlet/shared";
import { traceContextToLogContext } from "../deps.js";
import type { TraceContext } from "../deps.js";

const DEFAULT_NORMAL_REQUEST_MAX_OUTPUT_TOKENS = 32_000;
const SMALL_CONTEXT_WINDOW_THRESHOLD = 16_384;
const BASE_SAFETY_MARGIN_TOKENS = 1_000;
const NEAR_WINDOW_MIN_FLOOR_TOKENS = 1_024;
const NEAR_WINDOW_MAX_FLOOR_TOKENS = 4_096;

export const HIGH_UTILIZATION_SAFETY_THRESHOLD = 0.88;
export const NEAR_WINDOW_UNANCHORED_SAFETY_RATIO = 0.04;
export const NEAR_WINDOW_ANCHORED_SAFETY_RATIO = 0.015;
export const NEAR_WINDOW_MAX_SAFETY_MARGIN_TOKENS = 40_000;

export interface ResolveModelStepMaxOutputTokensInput {
  baselineMaxOutputTokens: number;
  contextWindow: number | undefined;
  /** Optional stricter context ceiling observed from a server HTTP 400 overflow error. */
  observedServerCeiling?: number;
  estimatedCurrentUsage: number;
  modelContextBudgetStrategy: "legacy" | "preflight-v1" | undefined;
  /** True when estimatedCurrentUsage is anchored to authoritative provider_usage rather than char heuristics. */
  providerUsageAnchored?: boolean;
  /** Optional requested reasoning-budget headroom hint (tokens) to clamp cleanly inside remaining window. */
  reasoningBudgetHeadroomTokens?: number;
}

export interface ContextWindowBudgetDiagnostics {
  maxOutputTokens: number;
  safetyMarginTokens: number;
  utilization: number | null;
  nearWindowBoundary: boolean;
  answerReserveTokens: number;
  recommendedReasoningBudgetTokens?: number;
}

export function resolveNormalRequestMaxOutputTokens(input: {
  modelMaxOutputTokens: number | undefined;
}): number {
  // 32K is the default when the model does not declare an output budget, not the overall limit for the model-level configuration.
  // The model must be used as originally analyzed; otherwise the 64K model request budget will be mistakenly reduced to 32K.
  return (
    positiveFlooredTokens(input.modelMaxOutputTokens) ?? DEFAULT_NORMAL_REQUEST_MAX_OUTPUT_TOKENS
  );
}

/**
 * Resolves the step's max output tokens together with near-window safety margin and optional
 * reasoning-budget headroom diagnostics. Above 88% utilization on large/1M context windows, a
 * conservative dynamic margin protects against ceil(chars/3) under-estimation on dense code/CJK.
 */
export function resolveContextWindowBudgetDiagnostics(
  input: ResolveModelStepMaxOutputTokensInput,
): ContextWindowBudgetDiagnostics {
  const requestedReasoningHint = positiveFlooredTokens(input.reasoningBudgetHeadroomTokens);
  const ceiling = positiveFlooredTokens(input.observedServerCeiling);
  const effectiveContextWindowInput =
    input.contextWindow !== undefined && ceiling !== undefined
      ? Math.min(input.contextWindow, ceiling)
      : (input.contextWindow ?? ceiling);
  if (
    effectiveContextWindowInput === undefined ||
    !Number.isFinite(effectiveContextWindowInput) ||
    effectiveContextWindowInput <= 0 ||
    !Number.isFinite(input.estimatedCurrentUsage) ||
    input.estimatedCurrentUsage < 0
  ) {
    const answerReserveTokens = resolveAnswerReserveTokens(input.baselineMaxOutputTokens);
    return {
      maxOutputTokens: input.baselineMaxOutputTokens,
      safetyMarginTokens: 0,
      utilization: null,
      nearWindowBoundary: false,
      answerReserveTokens,
      ...(requestedReasoningHint !== undefined
        ? {
            recommendedReasoningBudgetTokens: Math.min(
              requestedReasoningHint,
              Math.max(0, input.baselineMaxOutputTokens - answerReserveTokens),
            ),
          }
        : {}),
    };
  }

  const isSmallWindow = effectiveContextWindowInput <= SMALL_CONTEXT_WINDOW_THRESHOLD;
  const utilization = input.estimatedCurrentUsage / effectiveContextWindowInput;
  const nearWindowBoundary = !isSmallWindow && utilization > HIGH_UTILIZATION_SAFETY_THRESHOLD;
  const safetyMarginTokens = isSmallWindow
    ? Math.min(BASE_SAFETY_MARGIN_TOKENS, Math.floor(effectiveContextWindowInput * 0.08))
    : nearWindowBoundary
      ? Math.max(
          BASE_SAFETY_MARGIN_TOKENS,
          Math.min(
            NEAR_WINDOW_MAX_SAFETY_MARGIN_TOKENS,
            Math.floor(
              effectiveContextWindowInput *
                (input.providerUsageAnchored
                  ? NEAR_WINDOW_ANCHORED_SAFETY_RATIO
                  : NEAR_WINDOW_UNANCHORED_SAFETY_RATIO),
            ),
          ),
        )
      : BASE_SAFETY_MARGIN_TOKENS;

  const estimatedAvailable = Math.floor(
    effectiveContextWindowInput - input.estimatedCurrentUsage - safetyMarginTokens,
  );

  let maxOutputTokens: number;
  if (estimatedAvailable <= 0) {
    if (isSmallWindow) {
      // On small windows, clamp smoothly to a small positive floor rather than jumping back to full baseline.
      maxOutputTokens = Math.min(
        input.baselineMaxOutputTokens,
        Math.max(128, Math.floor(effectiveContextWindowInput * 0.04)),
      );
    } else if (nearWindowBoundary && input.estimatedCurrentUsage < effectiveContextWindowInput) {
      // Near the high-utilization (>88%) boundary on large/1M windows, clamp smoothly to a
      // conservative floor instead of jumping back to full baseline and overflowing the window.
      const rawRemaining = Math.max(0, effectiveContextWindowInput - input.estimatedCurrentUsage);
      const floorTokens = Math.max(
        NEAR_WINDOW_MIN_FLOOR_TOKENS,
        Math.min(NEAR_WINDOW_MAX_FLOOR_TOKENS, Math.floor(rawRemaining * 0.25)),
      );
      maxOutputTokens = Math.min(input.baselineMaxOutputTokens, floorTokens);
    } else if (input.providerUsageAnchored) {
      maxOutputTokens = Math.min(input.baselineMaxOutputTokens, NEAR_WINDOW_MIN_FLOOR_TOKENS);
    } else {
      // Local estimates above 100% are not provider-authoritative; preserve baseline so recovery can inspect the provider error.
      maxOutputTokens = input.baselineMaxOutputTokens;
    }
  } else {
    maxOutputTokens = Math.min(input.baselineMaxOutputTokens, estimatedAvailable);
  }

  const answerReserveTokens = resolveAnswerReserveTokens(maxOutputTokens);
  const maxReasoningFit = Math.max(0, maxOutputTokens - answerReserveTokens);
  const recommendedReasoningBudgetTokens =
    requestedReasoningHint !== undefined
      ? Math.min(requestedReasoningHint, maxReasoningFit)
      : nearWindowBoundary
        ? maxReasoningFit
        : undefined;

  return {
    maxOutputTokens,
    safetyMarginTokens,
    utilization,
    nearWindowBoundary,
    answerReserveTokens,
    ...(recommendedReasoningBudgetTokens !== undefined
      ? { recommendedReasoningBudgetTokens }
      : {}),
  };
}

export function resolveModelStepMaxOutputTokens(
  input: ResolveModelStepMaxOutputTokensInput,
): number {
  return resolveContextWindowBudgetDiagnostics(input).maxOutputTokens;
}

const SERVER_CEILING_PATTERNS: readonly RegExp[] = [
  /maximum context length is\s+(\d[\d,]*)\s*tokens?/iu,
  /exceeds the available context size\s*\(\s*(\d[\d,]*)\s*tokens?\s*\)/iu,
  /max_model_len\s*[=:]\s*(\d[\d,]*)/iu,
  /context(?:_|\s+)length(?:_|\s+)(?:limit|exceeded)[^0-9]{0,40}(\d[\d,]*)/iu,
  /input length and `max_tokens` exceed context limit[^0-9]{0,40}(\d[\d,]*)/iu,
];

/**
 * Parses a strict local/remote server's reported context ceiling (vLLM, SGLang, llama.cpp,
 * OpenAI-compatible HTTP 400 overflow errors) into a session-local `observedServerCeiling`.
 */
export function parseObservedServerContextCeiling(errorMessage: string): number | undefined {
  if (!errorMessage) return undefined;
  for (const pattern of SERVER_CEILING_PATTERNS) {
    const match = pattern.exec(errorMessage);
    if (!match?.[1]) continue;
    const parsed = Number.parseInt(match[1].replaceAll(",", ""), 10);
    if (Number.isFinite(parsed) && parsed >= 256) return parsed;
  }
  return undefined;
}

/**
 * Dynamically clamps outbound `max_tokens` against remaining context headroom (incorporating any
 * `observedServerCeiling`), preventing strict local vLLM/SGLang/llama.cpp HTTP 400 rejections.
 */
export function clampMaxOutputTokensForWindow(input: {
  readonly requestedMaxTokens: number;
  readonly estimatedInputTokens: number;
  readonly contextWindow?: number;
  readonly observedServerCeiling?: number;
  readonly safetyMarginTokens?: number;
}): number {
  const requested = positiveFlooredTokens(input.requestedMaxTokens) ?? 1;
  const windowLimit = positiveFlooredTokens(input.contextWindow);
  const serverLimit = positiveFlooredTokens(input.observedServerCeiling);
  const effectiveWindow =
    windowLimit !== undefined && serverLimit !== undefined
      ? Math.min(windowLimit, serverLimit)
      : (windowLimit ?? serverLimit);
  if (effectiveWindow === undefined) return requested;
  const margin = Math.max(0, Math.floor(input.safetyMarginTokens ?? 256));
  const remaining = Math.floor(effectiveWindow - Math.max(0, input.estimatedInputTokens) - margin);
  if (remaining <= 0) return Math.min(requested, 64);
  return Math.max(1, Math.min(requested, remaining));
}

function resolveAnswerReserveTokens(maxOutputTokens: number): number {
  if (!Number.isFinite(maxOutputTokens) || maxOutputTokens <= 0) return 0;
  return Math.min(
    maxOutputTokens,
    Math.min(NEAR_WINDOW_MAX_FLOOR_TOKENS, Math.max(256, Math.floor(maxOutputTokens * 0.25))),
  );
}

export function modelRequestTokenLimitLogContext(input: {
  contextWindow: number | undefined;
  maxOutputTokens: number | undefined;
  modelContextBudgetStrategy: "legacy" | "preflight-v1" | undefined;
  traceContext: TraceContext;
}) {
  return {
    ...traceContextToLogContext(input.traceContext),
    contextWindow: input.contextWindow,
    event: "model.request.token_limits",
    inputBudgetTokens: inputBudgetTokens(input.contextWindow, input.maxOutputTokens),
    maxOutputTokens: input.maxOutputTokens,
    modelContextBudgetStrategy: DEFAULT_BUDGET_STRATEGY,
    module: "core.runtime",
  };
}

function inputBudgetTokens(
  contextWindow: number | undefined,
  maxOutputTokens: number | undefined,
): number | undefined {
  if (
    contextWindow === undefined ||
    maxOutputTokens === undefined ||
    !Number.isFinite(contextWindow) ||
    !Number.isFinite(maxOutputTokens)
  ) {
    return undefined;
  }

  return Math.max(0, Math.floor(contextWindow) - Math.floor(maxOutputTokens));
}

function positiveFlooredTokens(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.floor(value);
}
