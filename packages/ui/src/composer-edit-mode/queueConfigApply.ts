// Non-escalating queue config propagation (specs/queued-prompts.md, specs/standalone-desktop.md).
// Propagates model and non-escalating mode changes to other eligible queued items while enforcing
// the hard safety invariant that Full access (`yolo`) is NEVER auto-escalated onto queued items.
import type { ModelSelection } from "@orvlet/shared";
import type { CommandAck, SubmissionMode } from "@orvlet/shared/orvlet-protocol-v4";
import {
  readQueueItemEditLock,
  type QueueItemEditLock,
  type QueueItemWithEditLock,
} from "./contract.js";

export interface QueueConfigApplySubmission {
  modelSelection?: ModelSelection;
  mode?: SubmissionMode;
}

export interface QueueConfigApplyPlan {
  queueItemIds: string[];
  modelSelection?: ModelSelection;
  mode?: Exclude<SubmissionMode, "yolo">;
  /** True when `submitted.mode === "yolo"` was withheld to prevent auto-escalating queued items. */
  skippedFullAccessEscalation: boolean;
}

export interface ApplyQueueItemsConfigResult {
  applied: boolean;
  plan: QueueConfigApplyPlan | null;
  skippedFullAccessEscalation: boolean;
  ack?: CommandAck;
}

export function isFullAccessSubmissionMode(mode: SubmissionMode | undefined): mode is "yolo" {
  return mode === "yolo";
}

function sameModelSelection(a: ModelSelection | undefined, b: ModelSelection): boolean {
  return (
    a?.providerId === b.providerId &&
    a.modelId === b.modelId &&
    a.options?.reasoningLevel === b.options?.reasoningLevel
  );
}

/**
 * Selects eligible queued items (still `queued`, unlocked, non-`compact`, not the just-edited item)
 * whose model or non-escalating mode differs from the submitted configuration.
 *
 * Security invariant: Full access (`yolo`) is NEVER propagated to queued items. If `submitted.mode`
 * is `"yolo"`, mode propagation is blocked while any non-escalating model change may still apply.
 */
export function planQueueConfigApply(
  items: readonly QueueItemWithEditLock[],
  submitted: QueueConfigApplySubmission,
  options: {
    excludeQueueItemId?: string;
    editLocks?: Readonly<Record<string, QueueItemEditLock | undefined>>;
  } = {},
): QueueConfigApplyPlan | null {
  const skippedFullAccessEscalation = isFullAccessSubmissionMode(submitted.mode);
  const safeMode: Exclude<SubmissionMode, "yolo"> | undefined =
    submitted.mode === undefined || submitted.mode === "yolo" ? undefined : submitted.mode;
  const model = submitted.modelSelection;

  if (!model && !safeMode) {
    return null;
  }

  const eligible = items.filter(
    (item) =>
      item.queueItemId !== options.excludeQueueItemId &&
      item.dispatch.state === "queued" &&
      !readQueueItemEditLock(item, options.editLocks) &&
      item.kind !== "compact",
  );

  const modelDiffers = (item: QueueItemWithEditLock) =>
    model !== undefined && !sameModelSelection(item.modelSelection, model);
  const modeDiffers = (item: QueueItemWithEditLock) =>
    safeMode !== undefined && item.mode !== safeMode;

  const targets = eligible.filter((item) => modelDiffers(item) || modeDiffers(item));
  if (targets.length === 0) return null;

  return {
    queueItemIds: targets.map((item) => item.queueItemId),
    ...(targets.some(modelDiffers) && model ? { modelSelection: model } : {}),
    ...(targets.some(modeDiffers) && safeMode ? { mode: safeMode } : {}),
    skippedFullAccessEscalation,
  };
}

/**
 * Re-plans against the latest live queue projection and dispatches `applyQueueItemsConfig`
 * carrying strictly non-escalating settings (never propagating `"yolo"`).
 */
export async function applyQueueItemsConfig(params: {
  sessionId: string;
  items: readonly QueueItemWithEditLock[];
  submitted: QueueConfigApplySubmission;
  excludeQueueItemId?: string;
  editLocks?: Readonly<Record<string, QueueItemEditLock | undefined>>;
  dispatchCommand: (
    type: "applyQueueItemsConfig",
    payload: {
      queueItemIds: string[];
      modelSelection?: ModelSelection;
      mode?: Exclude<SubmissionMode, "yolo">;
    },
    sessionId: string,
  ) => Promise<CommandAck>;
}): Promise<ApplyQueueItemsConfigResult> {
  const skippedFullAccessEscalation = isFullAccessSubmissionMode(params.submitted.mode);
  const plan = planQueueConfigApply(params.items, params.submitted, {
    excludeQueueItemId: params.excludeQueueItemId,
    editLocks: params.editLocks,
  });
  if (!plan) {
    return { applied: false, plan: null, skippedFullAccessEscalation };
  }
  const payload = {
    queueItemIds: plan.queueItemIds,
    ...(plan.modelSelection ? { modelSelection: plan.modelSelection } : {}),
    ...(plan.mode ? { mode: plan.mode } : {}),
  };
  const ack = await params.dispatchCommand("applyQueueItemsConfig", payload, params.sessionId);
  return {
    applied: ack.status === "accepted" || ack.status === "duplicate",
    plan,
    skippedFullAccessEscalation,
    ack,
  };
}
