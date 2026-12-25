import type { TurnInputIntentMetadata } from "../deps.js";

/**
 * the runtime The protocol does not relate to the parameters composed transcript/ledger Comprehensive input facts.
 *
 * Only preserved text with a group metadata The recovery end must be reassumed delivery,
 * steer and dispatch, It is easy to live projection and cold snapshot There are different conditions. here
 * admission/drain The boundaries are once fixed, the subsequent consumers can only read, and can not re-taste.
 */
export function buildPersistedConversationInputIntent(
  text: string,
  intent: TurnInputIntentMetadata | undefined,
  dispatchState: "queued" | "drained",
): Record<string, unknown> | undefined {
  if (!intent) return undefined;

  const steer = intent.fallbackReasonCode
    ? { state: "fellBack", reasonCode: intent.fallbackReasonCode }
    : intent.admittedDelivery === "guide"
      ? { state: dispatchState === "drained" ? "guided" : "steering" }
      : { state: "notRequested" };

  return {
    sourceCommandId: intent.sourceCommandId,
    queueItemId: intent.queueItemId,
    clientId: intent.clientId,
    kind: intent.kind,
    // goal of message text can be `/goal ...` Showing the document; admission has been held runtime
    // After the analysis canonical objective, Persistence must use it as a priority live/cold The equal price.
    text: intent.text ?? text,
    attachments: intent.attachmentRefs ?? [],
    ...(intent.modelSelection ? { modelSelection: intent.modelSelection } : {}),
    ...(intent.mode ? { mode: intent.mode } : {}),
    ...(intent.planEnabled !== undefined ? { planEnabled: intent.planEnabled } : {}),
    ...(intent.useModelCardDefaults === true ? { useModelCardDefaults: true } : {}),
    ...(intent.turnOrigin === "remote-bridge" ? { turnOrigin: "remote-bridge" as const } : {}),
    ...(intent.sharedContextRefs ? { sharedContextRefs: intent.sharedContextRefs } : {}),
    delivery: {
      requested: intent.requestedDelivery,
      admitted: intent.admittedDelivery,
      ...(intent.fallbackReasonCode ? { fallbackReasonCode: intent.fallbackReasonCode } : {}),
    },
    order: {
      admissionSeq: intent.admissionSeq,
      ...(intent.queuePosition !== undefined ? { queuePosition: intent.queuePosition } : {}),
    },
    steer,
    dispatch: { state: dispatchState },
    admittedAt: intent.admittedAt,
    ...(intent.provenance ? { provenance: intent.provenance } : {}),
  };
}
