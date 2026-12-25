// `session/lastModelRequest` (specs/request-inspector.md): the redacted, in-memory copy of a
// session's last model request. Read only; nothing is written or sent anywhere.
import {
  draftSessionReadAhead,
  getLastModelRequest,
  getModelRequestById,
  getProviderRateLimits,
  revealPrivacyFilterPlaceholder,
  warmSessionPromptCache,
} from "@orvlet/adapters/model";
import {
  draftReadAheadParamsSchema,
  promptCacheWarmParamsSchema,
  type DraftReadAheadResult,
  type PromptCacheWarmResult,
} from "@orvlet/shared/provider-cache-controls";
import {
  providerRateLimitsParamsSchema,
  type ProviderRateLimitsResult,
} from "@orvlet/shared/provider-rate-limits";
import {
  privacyFilterRevealParamsSchema,
  type PrivacyFilterRevealResult,
} from "@orvlet/shared/privacy-filter";
import {
  lastModelRequestParamsSchema,
  type LastModelRequestResult,
} from "@orvlet/shared/last-model-request";
import { modelVisibleMessages } from "@orvlet/shared";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";

export function queryLastModelRequest(rawParams: unknown): LastModelRequestResult {
  const params = lastModelRequestParamsSchema.parse(rawParams);
  return {
    sessionId: params.sessionId,
    request: params.requestId
      ? getModelRequestById(params.sessionId, params.requestId)
      : getLastModelRequest(params.sessionId),
  };
}

/**
 * `session/warmPromptCache` (specs/provider-cache-controls.md): prefills the task's last agent-step
 * prompt into its own Orvlet Engine partition, without generating. Other providers are refused.
 */
export async function warmSessionPromptCacheRequest(rawParams: unknown): Promise<PromptCacheWarmResult> {
  const params = promptCacheWarmParamsSchema.parse(rawParams);
  return await warmSessionPromptCache(params.sessionId);
}

/**
 * `session/draftReadAhead` (row 2142): prefills the composer's typed draft on the exact rendered
 * prefix of the task's last agent step, without generating. The source lives only in a running agent.
 */
export async function draftReadAheadRequest(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<DraftReadAheadResult> {
  const params = draftReadAheadParamsSchema.parse(rawParams);
  // The row's A/B control (row 2142): the app-wide switch is checked in Main too, but the agent
  // path must honor it as well or the control arm would still prefill.
  if (process.env.ORVLET_READ_AHEAD === "0") {
    return { sessionId: params.sessionId, outcome: "failed", message: "Draft read-ahead is turned off for this instance (ORVLET_READ_AHEAD=0)." };
  }
  // The last request ends at the user turn it answered; the next turn first carries the stored
  // assistant answer, so the warmed messages must carry it too (text parts only, as the model saw).
  let assistantTail: string | undefined;
  try {
    const stored = await context.deps.sessionStore?.messages({ sessionID: params.sessionId as never });
    const messages = stored ? modelVisibleMessages(stored as never) as typeof stored : stored;
    const last = messages?.at(-1);
    if (last?.info.role === "assistant") {
      const text = last.parts
        .flatMap((part) => (part.type === "text" && typeof (part as { text?: unknown }).text === "string" ? [(part as { text: string }).text] : []))
        .join("\n");
      if (text.trim()) assistantTail = text;
    }
  } catch {
    // No stored session: the exact prefix cannot be completed; the read-ahead reports no request.
  }
  return await draftSessionReadAhead(params.sessionId, params.model, params.draft, assistantTail);
}

/**
 * `session/privacyFilterReveal` (specs/privacy-filter.md): the original value of a placeholder the
 * privacy filter minted for this session's task, from memory only. Null after an agent restart.
 */
export function queryPrivacyFilterReveal(rawParams: unknown): PrivacyFilterRevealResult {
  const params = privacyFilterRevealParamsSchema.parse(rawParams);
  return {
    sessionId: params.sessionId,
    value: revealPrivacyFilterPlaceholder(params.sessionId, params.placeholder),
  };
}

/**
 * `session/providerRateLimits` (specs/rate-limits-and-reset.md): the rate-limit headers of each
 * provider's latest response in this agent process. The session id only routes the request.
 */
export function queryProviderRateLimits(rawParams: unknown): ProviderRateLimitsResult {
  const params = providerRateLimitsParamsSchema.parse(rawParams);
  return { sessionId: params.sessionId, providers: getProviderRateLimits() };
}
