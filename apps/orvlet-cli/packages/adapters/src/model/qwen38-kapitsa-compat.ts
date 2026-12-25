// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Clean-room Qwen3.8 wire defaults and Kapitsa 0.2.40 local serving guards
// (`specs/qwen-execution-hardening.md` §15).

export const KAPITSA_DEFAULT_BLURRY_IMAGE_MAX_PIXELS = 1_200_000;
export const KAPITSA_RECOMMENDED_IMAGE_MAX_PIXELS = 4_194_304;
export const QWEN_VIT_GRID_ALIGNMENT_PX = 32;

export type Qwen38ReasoningEffort = "low" | "medium" | "xhigh";

export function isQwen38ModelId(modelId: string | undefined): boolean {
  if (!modelId) return false;
  return /(?:^|[/:_\-.])qwen3[._]8(?:[._\-:/]|$)/iu.test(modelId);
}

/**
 * Normalizes Qwen3.8 reasoning effort values (`low` / `medium` / `xhigh`), mapping `high` cleanly
 * to `xhigh` and defaulting to `medium` for drop-in `Qwen3.6` compatibility.
 */
export function normalizeQwen38ReasoningEffort(raw: unknown): Qwen38ReasoningEffort {
  if (typeof raw !== "string") return "medium";
  switch (raw.trim().toLowerCase()) {
    case "low":
      return "low";
    case "xhigh":
    case "high":
      return "xhigh";
    default:
      return "medium";
  }
}

/**
 * Applies Apache-2.0 Qwen3.8 chat-template wire defaults without overriding explicit user choices:
 * - defaults `preserve_thinking: true` (retaining KV prefix across multi-turn tool calls) unless
 *   explicitly set to `false` or thinking is disabled;
 * - normalizes `reasoning_effort` (`low` | `medium` | `xhigh`);
 * - normalizes empty/whitespace assistant tool-call `arguments` strings to `"{}"`.
 */
export function applyQwen38WireDefaults(
  body: Record<string, unknown>,
  modelId?: string,
): Record<string, unknown> {
  const effectiveModel = typeof body.model === "string" ? body.model : modelId;
  if (!isQwen38ModelId(effectiveModel)) return body;

  let next = body;
  const thinkingDisabled =
    body.enable_thinking === false ||
    (isPlainRecord(body.chat_template_kwargs) && body.chat_template_kwargs.enable_thinking === false);

  if (!thinkingDisabled && body.preserve_thinking === undefined) {
    next = { ...next, preserve_thinking: true };
  }

  if (typeof next.reasoning_effort === "string") {
    const normalizedEffort = normalizeQwen38ReasoningEffort(next.reasoning_effort);
    if (normalizedEffort !== next.reasoning_effort) {
      next = { ...next, reasoning_effort: normalizedEffort };
    }
  } else if (!thinkingDisabled && next.reasoning_effort === undefined) {
    next = { ...next, reasoning_effort: "medium" };
  }

  const guardedMessages = normalizeEmptyToolCallArgumentsInMessages(next.messages);
  if (guardedMessages !== next.messages) {
    next = { ...next, messages: guardedMessages };
  }

  return next;
}

/**
 * Empty-arguments tool-call guard for Qwen3.8 chat templates: ensures every assistant
 * `tool_calls[i].function.arguments` is a non-empty JSON object string (`"{}"` when blank).
 */
export function normalizeEmptyToolCallArgumentsInMessages(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;
  let anyChanged = false;
  const updated = messages.map((message) => {
    if (!isPlainRecord(message) || message.role !== "assistant" || !Array.isArray(message.tool_calls)) {
      return message;
    }
    let callsChanged = false;
    const nextCalls = message.tool_calls.map((call) => {
      if (!isPlainRecord(call) || !isPlainRecord(call.function)) return call;
      const args = call.function.arguments;
      if (args === undefined || args === null || (typeof args === "string" && args.trim().length === 0)) {
        callsChanged = true;
        return {
          ...call,
          function: {
            ...call.function,
            arguments: "{}",
          },
        };
      }
      return call;
    });
    if (!callsChanged) return message;
    anyChanged = true;
    return { ...message, tool_calls: nextCalls };
  });
  return anyChanged ? updated : messages;
}

/**
 * Returns recommended Kapitsa 0.2.40 vision server flags raising `--image-max-pixels` from the
 * blurry 1.2 MP default to 4,194,304 (4 MP) for sharp Retina screenshots.
 */
export function buildKapitsaVisionServeArgs(options: {
  readonly existingArgs?: readonly string[];
  readonly imageMaxPixels?: number;
} = {}): string[] {
  const existing = [...(options.existingArgs ?? [])];
  const hasFlag = existing.some(
    (arg) => arg === "--image-max-pixels" || arg.startsWith("--image-max-pixels="),
  );
  if (hasFlag) return existing;
  const maxPixels =
    options.imageMaxPixels !== undefined &&
    Number.isInteger(options.imageMaxPixels) &&
    options.imageMaxPixels >= QWEN_VIT_GRID_ALIGNMENT_PX * QWEN_VIT_GRID_ALIGNMENT_PX
      ? options.imageMaxPixels
      : KAPITSA_RECOMMENDED_IMAGE_MAX_PIXELS;
  return [...existing, "--image-max-pixels", String(maxPixels)];
}

export type QwenMoESharedExpertValidation =
  | { readonly ok: true; readonly routedFormat: string; readonly sharedFormat: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

/**
 * Validates the Kapitsa 0.2.40 fused Qwen3.5/3.6 MoE `routed-down x shared-down` invariant:
 * - `shared_expert.{gate,up,down}` must share a uniform quantization format (`same_format`);
 * - `Q4` routed x `Q8-g64` shared (`f4g64_f8g64`) is admitted;
 * - `Q4` routed x `BF16`/`FP16` shared fails closed before launch (fatal kernel crash).
 */
export function validateQwenMoESharedExpertFormat(input: {
  readonly modelType: string;
  readonly routedFormat: string;
  readonly sharedGateFormat: string;
  readonly sharedUpFormat: string;
  readonly sharedDownFormat: string;
}): QwenMoESharedExpertValidation {
  const modelType = input.modelType.trim().toLowerCase();
  const routed = input.routedFormat.trim().toLowerCase();
  const gate = input.sharedGateFormat.trim().toLowerCase();
  const up = input.sharedUpFormat.trim().toLowerCase();
  const down = input.sharedDownFormat.trim().toLowerCase();

  if (!routed || !gate || !up || !down) {
    return {
      ok: false,
      code: "missing_moe_quant_format",
      message: "All routed and shared_expert.{gate,up,down} formats must be specified.",
    };
  }
  if (gate !== up || up !== down) {
    return {
      ok: false,
      code: "mismatched_shared_expert_format",
      message: `shared_expert.{gate,up,down} must share one uniform format (got gate=${gate}, up=${up}, down=${down}).`,
    };
  }
  const isQwenMoE = /qwen3[._](?:5|6)|qwen3_next/u.test(modelType);
  if (isQwenMoE && routed.startsWith("q4") && (down === "bf16" || down === "f16" || down === "fp16")) {
    return {
      ok: false,
      code: "unsupported_q4_bf16_fused_shared_expert",
      message: `Fused Qwen MoE routed-down x shared-down refuses ${routed} x ${down}; use uniform Q8-g64 or matching quantized shared_expert weights.`,
    };
  }
  return { ok: true, routedFormat: routed, sharedFormat: down };
}

/**
 * Returns an explicit disclosure when `--profile fast` is a no-op on Qwen3.5/3.6 MoE models
 * (`qwen35_ane.cpp:547`), or `undefined` when `--profile fast` applies normally.
 */
export function getKapitsaFastProfileDisclosure(
  modelType: string,
  profile: string | undefined,
): string | undefined {
  if (profile?.trim().toLowerCase() !== "fast") return undefined;
  if (/^qwen3[._](?:5|6)[._-]moe$/iu.test(modelType.trim())) {
    return `--profile fast is a no-op on ${modelType}; serving uses the standard MoE kernel path.`;
  }
  return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
