import type {
  CommandAck,
  ConversationRowTarget,
  V4ConversationFileRewindPreviewResult,
} from "@orvlet/shared/orvlet-protocol-v4";

type FileRewindOutcome =
  | { applied: true }
  | { applied: false; preview: V4ConversationFileRewindPreviewResult | null; error: string };

/** Command admission can succeed even when the final on-disk check blocks the write. */
export async function confirmFileRewind(
  apply: (target: ConversationRowTarget) => Promise<CommandAck>,
  target: ConversationRowTarget,
  messages: { blocked: string; unconfirmed: string },
): Promise<FileRewindOutcome> {
  const unconfirmed = { applied: false, preview: null, error: messages.unconfirmed } as const;
  try {
    const { status, result, message } = await apply(target);
    if (status !== "accepted" && status !== "duplicate") {
      return { ...unconfirmed, error: message || messages.unconfirmed };
    }
    if (result?.type !== "applyFileRewind") return unconfirmed;
    if (result.applied === true) return { applied: true };
    // A disabled rewind can still return a technically safe plan. Never resubmit that plan.
    return {
      applied: false,
      preview: result.preview.canApply ? null : result.preview,
      error: messages.blocked,
    };
  } catch {
    return unconfirmed;
  }
}
