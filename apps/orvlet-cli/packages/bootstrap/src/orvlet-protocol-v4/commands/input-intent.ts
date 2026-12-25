import type { TurnInputIntentMetadata } from "@orvlet/contracts";
import type { ModelSelection } from "@orvlet/shared";
import type { AttachmentRef, CommandEnvelope, QueueItem } from "@orvlet/shared/orvlet-protocol-v4";
import type { SubmissionMode } from "@orvlet/shared/orvlet-protocol-v4";
import { commandAdmissionOf } from "./admission.js";

interface CanonicalCommandIntent {
  kind: "sendText" | "sendGoalCommand";
  text: string;
  modelSelection?: ModelSelection;
  mode?: SubmissionMode;
  planEnabled?: boolean;
  useModelCardDefaults?: boolean;
  turnOrigin?: "remote-bridge";
  sourceCommandId?: string;
  clientId?: string;
  queueItemId?: string;
  requestedDelivery?: TurnInputIntentMetadata["requestedDelivery"];
  admittedDelivery?: TurnInputIntentMetadata["admittedDelivery"];
  fallbackReasonCode?: string;
  attachmentRefs?: readonly AttachmentRef[];
  sharedContextRefs?: TurnInputIntentMetadata["sharedContextRefs"];
  provenance?: TurnInputIntentMetadata["provenance"];
  outputSchema?: Record<string, unknown>;
}

export function inputIntentMetadata(
  envelope: CommandEnvelope,
  options: {
    text: string;
    requestedDelivery: TurnInputIntentMetadata["requestedDelivery"];
    admittedDelivery?: TurnInputIntentMetadata["admittedDelivery"];
    fallbackReasonCode?: string;
    attachmentRefs?: readonly AttachmentRef[];
    modelSelection?: ModelSelection;
    mode?: SubmissionMode;
    planEnabled?: boolean;
    useModelCardDefaults?: boolean;
    turnOrigin?: "remote-bridge";
    sharedContextRefs?: TurnInputIntentMetadata["sharedContextRefs"];
    outputSchema?: Record<string, unknown>;
  },
): TurnInputIntentMetadata {
  const admission = commandAdmissionOf(envelope);
  return {
    sourceCommandId: envelope.commandId,
    queueItemId: admission.queueItemId,
    clientId: envelope.clientId || "cli",
    kind:
      envelope.type === "compact"
        ? "compact"
        : envelope.type === "sendGoalCommand"
          ? "sendGoalCommand"
          : "sendText",
    // live intent The past only carried kind/The source, projection Only to see back command The document;
    // goal of displayText (as `/GoAl replace X`)not runtime has been analyzed canonical objective.
    text: options.text,
    ...(options.modelSelection ? { modelSelection: options.modelSelection } : {}),
    ...(options.mode ? { mode: options.mode } : {}),
    ...(options.planEnabled !== undefined ? { planEnabled: options.planEnabled } : {}),
    ...(options.useModelCardDefaults === true ? { useModelCardDefaults: true } : {}),
    // The Host marks a whole command from a remote connection (the web) remote (row #3453).
    ...(options.turnOrigin === "remote-bridge" || envelope.turnOrigin === "remote-bridge" ? { turnOrigin: "remote-bridge" as const } : {}),
    admissionSeq: admission.admissionSeq,
    admittedAt: admission.admittedAt,
    requestedDelivery: options.requestedDelivery,
    admittedDelivery:
      options.admittedDelivery ??
      (options.requestedDelivery === "guide"
        ? "guide"
        : options.requestedDelivery === "queue"
          ? "queue"
          : "startNow"),
    ...(options.fallbackReasonCode ? { fallbackReasonCode: options.fallbackReasonCode } : {}),
    ...(options.attachmentRefs ? { attachmentRefs: [...options.attachmentRefs] } : {}),
    ...(options.sharedContextRefs ? { sharedContextRefs: [...options.sharedContextRefs] } : {}),
    ...(options.outputSchema ? { outputSchema: options.outputSchema } : {}),
  };
}

/** edit/retry by new commandId Restored, but retained canonical kind/delivery/cause. */
export function inputIntentMetadataFromCanonical(
  envelope: CommandEnvelope,
  canonical: CanonicalCommandIntent,
  text = canonical.text,
): TurnInputIntentMetadata {
  const admission = commandAdmissionOf(envelope);
  const originalSourceCommandId =
    canonical.provenance?.sourceCommandId ?? canonical.sourceCommandId;
  return {
    sourceCommandId: envelope.commandId,
    queueItemId: admission.queueItemId,
    clientId: envelope.clientId || canonical.clientId || "cli",
    kind: canonical.kind,
    text,
    ...(canonical.modelSelection ? { modelSelection: canonical.modelSelection } : {}),
    ...(canonical.mode ? { mode: canonical.mode } : {}),
    ...(canonical.planEnabled !== undefined ? { planEnabled: canonical.planEnabled } : {}),
    ...(canonical.useModelCardDefaults === true ? { useModelCardDefaults: true } : {}),
    ...(canonical.turnOrigin === "remote-bridge" || envelope.turnOrigin === "remote-bridge" ? { turnOrigin: "remote-bridge" as const } : {}),
    admissionSeq: admission.admissionSeq,
    admittedAt: admission.admittedAt,
    requestedDelivery: canonical.requestedDelivery ?? "startNow",
    admittedDelivery: canonical.admittedDelivery ?? "startNow",
    ...(canonical.fallbackReasonCode ? { fallbackReasonCode: canonical.fallbackReasonCode } : {}),
    ...(canonical.attachmentRefs ? { attachmentRefs: [...canonical.attachmentRefs] } : {}),
    ...(canonical.sharedContextRefs ? { sharedContextRefs: [...canonical.sharedContextRefs] } : {}),
    ...(canonical.outputSchema ? { outputSchema: canonical.outputSchema } : {}),
    ...(originalSourceCommandId
      ? {
          provenance: canonical.provenance ?? {
            sourceCommandId: originalSourceCommandId,
            ...(canonical.queueItemId ? { queueItemId: canonical.queueItemId } : {}),
            ...(canonical.clientId ? { clientId: canonical.clientId } : {}),
          },
        }
      : {}),
  };
}

/** sendQueuedNow Only to convert QueueItem, prohibited promotion commandId Restoration of sources. */
export function inputIntentMetadataFromQueueItem(
  item: QueueItem,
  canonicalText: string,
): TurnInputIntentMetadata {
  return {
    sourceCommandId: item.sourceCommandId,
    queueItemId: item.queueItemId,
    clientId: item.clientId,
    kind: item.kind,
    text: canonicalText,
    ...(item.modelSelection ? { modelSelection: item.modelSelection } : {}),
    ...(item.mode ? { mode: item.mode } : {}),
    ...(item.planEnabled !== undefined ? { planEnabled: item.planEnabled } : {}),
    ...(item.useModelCardDefaults === true ? { useModelCardDefaults: true } : {}),
    ...(item.turnOrigin === "remote-bridge" ? { turnOrigin: "remote-bridge" as const } : {}),
    admissionSeq: item.order.admissionSeq,
    admittedAt: item.admittedAt,
    requestedDelivery: item.delivery.requested,
    admittedDelivery: item.delivery.admitted,
    ...(item.order.queuePosition !== undefined ? { queuePosition: item.order.queuePosition } : {}),
    ...(item.delivery.fallbackReasonCode
      ? { fallbackReasonCode: item.delivery.fallbackReasonCode }
      : {}),
    attachmentRefs: item.attachments,
    ...(item.sharedContextRefs ? { sharedContextRefs: [...item.sharedContextRefs] } : {}),
    ...(item.outputSchema ? { outputSchema: item.outputSchema } : {}),
    // Upgrade only changes the condition; re-test/The source link to the editing original entry cannot be lost here.
    ...(item.provenance ? { provenance: { ...item.provenance } } : {}),
  };
}
