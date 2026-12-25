/**
 * Provider cache controls of one physical model request and the result of explicit warming
 * (specs/provider-cache-controls.md). Pure protocol shapes shared by the agent runtime, the Host and
 * the renderer. Nothing here carries a cache key, a credential or prompt text.
 */
import { z } from "zod";
import { orvletEngineDraftReceiptSchema } from "./orvlet-engine.js";

export const PROVIDER_CACHE_SURFACES = ["openai", "anthropic", "orvlet-engine", "other"] as const;
export type ProviderCacheSurface = (typeof PROVIDER_CACHE_SURFACES)[number];

const note = z.string().max(500);

export const providerCacheControlsSchema = z
  .object({
    surface: z.enum(PROVIDER_CACHE_SURFACES),
    partition: z.discriminatedUnion("state", [
      z
        .object({
          state: z.literal("sent"),
          carrier: z.enum(["prompt_cache_key", "x-mtplx-session-id", "id_slot", "cache_salt"]),
          /** First 12 hex characters of SHA-256 of the carried value; never the value. */
          fingerprint: z.string().regex(/^[0-9a-f]{12}$/u),
        })
        .strict(),
      z.object({ state: z.literal("not_sent") }).strict(),
    ]),
    breakpoints: z
      .object({
        state: z.enum(["sent", "sent_unverified", "none", "not_applicable"]),
        count: z.number().int().nonnegative().max(4_096),
        ttls: z.array(z.string().max(16)).max(8),
        truncated: z.boolean().optional(),
      })
      .strict(),
    retention: z
      .object({
        state: z.enum(["sent", "not_sent", "not_requested", "skipped"]),
        value: z.string().max(32).optional(),
        message: note.optional(),
      })
      .strict(),
    warming: z.enum(["available", "not_wired", "unavailable"]),
    appendOnlyUpdates: z.literal("not_wired"),
    /**
     * The surface came from a test-only declaration of a loopback provider double
     * (specs/provider-cache-controls.md, "Test-only cache surface doubles"), never a real provider.
     */
    testDouble: z.literal(true).optional(),
    /**
     * The account scope the request was sent under: the provider and its saved-credential
     * reference (never a key). `keyPool`: a key pool may re-send the request with another key of
     * the same provider. Providers keep prompt caches per account, so a changed scope is shown.
     */
    account: z
      .object({
        providerId: z.string().min(1).max(200),
        credentialRef: z.string().max(200).optional(),
        keyPool: z.literal(true).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ProviderCacheControls = z.infer<typeof providerCacheControlsSchema>;

export const PROMPT_CACHE_WARM_METHOD = "session/warmPromptCache";

export const promptCacheWarmParamsSchema = z.strictObject({ sessionId: z.string().min(1).max(512) });
export type PromptCacheWarmParams = z.infer<typeof promptCacheWarmParamsSchema>;

const tokens = z.number().int().nonnegative();

export const promptCacheWarmResultSchema = z.discriminatedUnion("outcome", [
  z
    .object({
      sessionId: z.string(),
      outcome: z.literal("warmed"),
      receipt: z
        .object({
          model: z.string().max(2048),
          partition: z.string().regex(/^(default|pc-[0-9a-f]{16})$/u),
          promptTokens: tokens,
          cachedTokens: tokens,
          keptTokens: tokens,
          outputTokens: z.literal(0),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      sessionId: z.string(),
      outcome: z.enum(["unsupported", "no_request", "failed"]),
      message: note,
      statusCode: z.number().int().optional(),
    })
    .strict(),
]);
export type PromptCacheWarmResult = z.infer<typeof promptCacheWarmResultSchema>;

/**
 * Row 2142: the composer asks the task's own running agent to read ahead the draft, because only the
 * agent holds the exact rendered prefix (system prompt, tools, conversation). The renderer supplies
 * the task, model and typed text; it sends no system prompt or tool schema of its own.
 */
export const DRAFT_READ_AHEAD_METHOD = "session/draftReadAhead";

export const draftReadAheadParamsSchema = z.strictObject({
  sessionId: z.string().min(1).max(512),
  model: z.string().min(1).max(2048),
  draft: z.string().min(1).max(262144),
});
export type DraftReadAheadParams = z.infer<typeof draftReadAheadParamsSchema>;

export const draftReadAheadResultSchema = z.discriminatedUnion("outcome", [
  z
    .object({
      sessionId: z.string(),
      outcome: z.literal("prefilled"),
      receipt: orvletEngineDraftReceiptSchema,
    })
    .strict(),
  z
    .object({
      sessionId: z.string(),
      outcome: z.enum(["no_request", "failed"]),
      message: note,
    })
    .strict(),
]);
export type DraftReadAheadResult = z.infer<typeof draftReadAheadResultSchema>;

/** One line for the controls a request sent ("Sent: partition key · retention 24h · ..."). */
export function describeProviderCacheControls(controls: ProviderCacheControls): string {
  const sent: string[] = [];
  const notes: string[] = [];
  if (controls.partition.state === "sent") sent.push(`partition key (${controls.partition.fingerprint})`);
  if (controls.retention.state === "sent" && controls.retention.value) sent.push(`retention ${controls.retention.value}`);
  if (controls.breakpoints.state === "sent" || controls.breakpoints.state === "sent_unverified") {
    const ttls = controls.breakpoints.ttls.length > 0 ? ` (${controls.breakpoints.ttls.join(", ")})` : "";
    sent.push(`${controls.breakpoints.count} cache breakpoint${controls.breakpoints.count === 1 ? "" : "s"}${ttls}`);
    if (controls.breakpoints.state === "sent_unverified") notes.push("Whether this endpoint honors the breakpoints is unknown.");
  }
  if (controls.retention.state === "not_sent" && controls.retention.message) notes.push(controls.retention.message);
  if (controls.retention.state === "skipped") notes.push("Retention skipped: the request has no cache breakpoint.");
  const head = sent.length > 0 ? `Sent: ${sent.join(" · ")}.` : "No cache control sent.";
  const account = controls.account ? [describeProviderCacheAccount(controls.account)] : [];
  return [head, ...account, ...notes].join(" ");
}

/** "Account: provider p, credential provider:…" (the reference, never a key). */
export function describeProviderCacheAccount(account: NonNullable<ProviderCacheControls["account"]>): string {
  const credential = account.credentialRef ? `credential ${account.credentialRef}` : "no saved credential";
  const pool = account.keyPool ? "; a key pool may re-send with another key" : "";
  return `Account: provider ${account.providerId}, ${credential}${pool}.`;
}

/** Whether two requests were sent under different account scopes (provider or credential). */
export function providerCacheAccountChanged(
  previous: ProviderCacheControls["account"],
  next: ProviderCacheControls["account"],
): boolean {
  if (!previous || !next) return false;
  return previous.providerId !== next.providerId || (previous.credentialRef ?? "") !== (next.credentialRef ?? "");
}

/**
 * One line for the result of explicit warming, shared by the CLI (`/warm-cache`) and the desktop
 * Warm button. A refusal or failure is never worded as a success.
 */
export function describePromptCacheWarmResult(result: PromptCacheWarmResult): string {
  if (result.outcome !== "warmed") return result.message;
  const { receipt } = result;
  return `Warmed this task's engine cache (partition ${receipt.partition}): ${receipt.promptTokens} prompt tokens, ${receipt.cachedTokens} already cached, ${receipt.keptTokens} kept. Nothing was generated.`;
}
