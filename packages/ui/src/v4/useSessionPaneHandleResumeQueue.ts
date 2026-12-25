// Queue-resume handler for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only re-enables auto-drain through the config
// CAS helper; no pane state is written.
import { useCallback } from "react";
import type { CommandAck, CommandType, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { toast } from "@/components/ui/toast.js";

export interface SessionPaneHandleResumeQueueInput {
  snapshotRef: { current: ConversationSnapshot | null };
  sessionId: string | null;
  dispatchConfigCas: (
    type: CommandType,
    payload: Record<string, unknown>,
    options?: { initialBaseRevision?: number; targetSessionId?: string },
  ) => Promise<CommandAck | null>;
}

export function useSessionPaneHandleResumeQueue({
  snapshotRef,
  sessionId,
  dispatchConfigCas,
}: SessionPaneHandleResumeQueueInput) {
  const handleResumeQueue = useCallback(async () => {
    const current = snapshotRef.current;
    if (!sessionId || !current || current.queue.autoDrain || current.queue.items.length === 0) return;
    const ack = await dispatchConfigCas("setAutoDrain", { autoDrain: true }, {
      targetSessionId: sessionId, initialBaseRevision: current.revision,
    });
    if (!ack || (ack.status !== "accepted" && ack.status !== "noop")) {
      toast(ack?.message ?? "The queue could not resume. Please try again.");
    }
  }, [dispatchConfigCas, sessionId]);
  return { handleResumeQueue };
}
