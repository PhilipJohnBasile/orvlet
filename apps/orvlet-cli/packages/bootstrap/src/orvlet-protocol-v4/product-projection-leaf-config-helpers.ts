import type { ModelSelectedPayload } from "@orvlet/contracts";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";

export function withoutPermissionGrant(
  config: ConversationSnapshot["config"],
): ConversationSnapshot["config"] {
  if (!config.permissionGrant) return config;
  const next = { ...config };
  delete next.permissionGrant;
  return next;
}

export function cloneSparseModelSelection(
  selection: ModelSelectedPayload["modelSelection"],
): ModelSelectedPayload["modelSelection"] {
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(selection.options ? { options: { ...selection.options } } : {}),
  };
}

export function sameSparseModelSelection(
  left: ModelSelectedPayload["modelSelection"] | undefined,
  right: ModelSelectedPayload["modelSelection"] | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.providerId === right.providerId &&
    left.modelId === right.modelId &&
    left.options?.reasoningLevel === right.options?.reasoningLevel
  );
}

/** Collaboration mode shown in config-change notices: plan wins over the stored mode. */
export function resolveConfigNoticeMode(config: { mode?: string; planEnabled?: boolean }): string {
  return config.planEnabled === true ? "plan" : (config.mode ?? "build");
}
