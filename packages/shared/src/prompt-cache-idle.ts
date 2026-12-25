// Prompt-cache-aware idle compaction and the resume estimate (specs/prompt-cache-idle.md; ledger
// row 1646). Pure: the caller supplies the clock, the last request's cache controls and the
// context size; nothing here reads a file, a price list or the network.
import { z } from "zod";
import type { ProviderCacheControls } from "./provider-cache-controls.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Anthropic's documented cache lifetimes; OpenAI's in-memory retention is "5 to 10 minutes". */
export const PROMPT_CACHE_LIFETIME_MS = {
  anthropicStandard: 5 * MINUTE_MS,
  anthropicExtended: HOUR_MS,
  openaiInMemory: 5 * MINUTE_MS,
  openaiExtended: 24 * HOUR_MS,
} as const;

export const IDLE_CACHE_COMPACTION_MIN_TOKENS = 1_000;
export const IDLE_CACHE_COMPACTION_MAX_TOKENS = 10_000_000;
export const DEFAULT_IDLE_CACHE_COMPACTION_MIN_TOKENS = 50_000;
/** Compaction starts this long before the cache is expected to expire. */
export const IDLE_CACHE_COMPACTION_LEAD_MS = 45_000;
/** A lifetime shorter than this leaves no room to compact before it ends. */
const MIN_USEFUL_LIFETIME_MS = 2 * MINUTE_MS;

export const idleCacheCompactionPreferenceSchema = z
  .object({
    enabled: z.boolean(),
    minTokens: z.number().int().min(IDLE_CACHE_COMPACTION_MIN_TOKENS).max(IDLE_CACHE_COMPACTION_MAX_TOKENS),
  })
  .strict();
export type IdleCacheCompactionPreference = z.infer<typeof idleCacheCompactionPreferenceSchema>;

export const DEFAULT_IDLE_CACHE_COMPACTION: IdleCacheCompactionPreference = {
  enabled: false,
  minTokens: DEFAULT_IDLE_CACHE_COMPACTION_MIN_TOKENS,
};

export function normalizeIdleCacheCompaction(value: unknown): IdleCacheCompactionPreference {
  const parsed = idleCacheCompactionPreferenceSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_IDLE_CACHE_COMPACTION;
}

/**
 * How long the provider keeps the prompt prefix of the last request, from the controls actually
 * sent (specs/provider-cache-controls.md). Undefined: no provider prompt cache Orvlet knows of (a
 * local engine, an unknown endpoint, a request without cache marks).
 */
export function promptCacheLifetimeMs(controls: ProviderCacheControls | undefined): number | undefined {
  if (!controls) return undefined;
  if (controls.surface === "anthropic") {
    if (controls.breakpoints.state !== "sent") return undefined;
    return controls.breakpoints.ttls.includes("1h")
      ? PROMPT_CACHE_LIFETIME_MS.anthropicExtended
      : PROMPT_CACHE_LIFETIME_MS.anthropicStandard;
  }
  if (controls.surface === "openai") {
    const retention = controls.retention.state === "sent" ? controls.retention.value : undefined;
    return retention === "24h" ? PROMPT_CACHE_LIFETIME_MS.openaiExtended : PROMPT_CACHE_LIFETIME_MS.openaiInMemory;
  }
  return undefined;
}

export type IdleCacheCompactionPlan =
  | { kind: "off" | "local" | "no_cache" | "below_minimum" | "too_short" | "expired" }
  | { kind: "schedule"; dueAt: number; expiresAt: number };

/** When to compact an idle task so its next turn does not pay for an uncached long prompt. */
export function planIdleCacheCompaction(input: {
  preference: IdleCacheCompactionPreference;
  lastRequestAt: number;
  lifetimeMs: number | undefined;
  contextTokens: number;
  now: number;
  local: boolean;
}): IdleCacheCompactionPlan {
  if (!input.preference.enabled) return { kind: "off" };
  if (input.local) return { kind: "local" };
  if (input.lifetimeMs === undefined) return { kind: "no_cache" };
  if (input.contextTokens < input.preference.minTokens) return { kind: "below_minimum" };
  if (input.lifetimeMs < MIN_USEFUL_LIFETIME_MS) return { kind: "too_short" };
  const expiresAt = input.lastRequestAt + input.lifetimeMs;
  const dueAt = expiresAt - IDLE_CACHE_COMPACTION_LEAD_MS;
  if (input.now >= expiresAt) return { kind: "expired" };
  return { kind: "schedule", dueAt: Math.max(input.now, dueAt), expiresAt };
}

export type ResumeEstimate =
  | { kind: "cached"; contextTokens: number; expiresAt: number }
  | { kind: "expired"; uncachedTokens: number; idleMs: number; costUsd?: number }
  | { kind: "local"; contextTokens: number; prefillSeconds?: number; idleMs?: number }
  | { kind: "unknown"; contextTokens: number };

/**
 * What resuming an idle task costs. `inputPerMillionUsd` is the user's own price for the model
 * (absent: tokens only); `prefillTokensPerSecond` is a local engine's measured prefill speed.
 */
export function estimateResume(input: {
  lastRequestAt: number | undefined;
  lifetimeMs: number | undefined;
  contextTokens: number;
  now: number;
  local: boolean;
  inputPerMillionUsd?: number;
  prefillTokensPerSecond?: number;
}): ResumeEstimate {
  const contextTokens = Math.max(0, Math.floor(input.contextTokens));
  if (input.local) {
    const speed = input.prefillTokensPerSecond;
    return {
      kind: "local",
      contextTokens,
      ...(speed && speed > 0 ? { prefillSeconds: Math.round((contextTokens / speed) * 10) / 10 } : {}),
      ...(input.lastRequestAt !== undefined ? { idleMs: Math.max(0, input.now - input.lastRequestAt) } : {}),
    };
  }
  if (input.lastRequestAt === undefined || input.lifetimeMs === undefined) return { kind: "unknown", contextTokens };
  const expiresAt = input.lastRequestAt + input.lifetimeMs;
  if (input.now < expiresAt) return { kind: "cached", contextTokens, expiresAt };
  const price = input.inputPerMillionUsd;
  return {
    kind: "expired",
    uncachedTokens: contextTokens,
    idleMs: input.now - input.lastRequestAt,
    ...(price !== undefined && price >= 0 ? { costUsd: (contextTokens * price) / 1_000_000 } : {}),
  };
}

/** `session/estimateResume` (specs/prompt-cache-idle.md): asked before a message in an idle task. */
export const sessionEstimateResumeParamsSchema = z
  .object({
    sessionId: z.string().min(1).max(512),
    /** The user's own input price for the task's model, when one is set. */
    inputPerMillionUsd: z.number().nonnegative().max(1_000_000).optional(),
  })
  .strict();

const resumeEstimateSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cached"), contextTokens: z.number().int().nonnegative(), expiresAt: z.number() }).strict(),
  z
    .object({
      kind: z.literal("expired"),
      uncachedTokens: z.number().int().nonnegative(),
      idleMs: z.number().nonnegative(),
      costUsd: z.number().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("local"),
      contextTokens: z.number().int().nonnegative(),
      prefillSeconds: z.number().nonnegative().optional(),
      idleMs: z.number().nonnegative().optional(),
    })
    .strict(),
  z.object({ kind: z.literal("unknown"), contextTokens: z.number().int().nonnegative() }).strict(),
]);

export const sessionEstimateResumeResultSchema = z
  .object({ sessionId: z.string(), estimate: resumeEstimateSchema })
  .strict();
export type SessionEstimateResumeResult = z.infer<typeof sessionEstimateResumeResultSchema>;

/** The composer warns before resuming an expired cache of at least this many tokens. */
export const RESUME_WARNING_MIN_TOKENS = 50_000;

/** A local engine's resume notice shows only after this much idle time (the default cache lifetime). */
export const RESUME_PREFILL_NOTICE_MIN_IDLE_MS = 5 * 60_000;

/** ...and only when the estimated prefill is at least this long. */
export const RESUME_PREFILL_NOTICE_MIN_SECONDS = 10;
