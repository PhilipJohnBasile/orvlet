// Task-routing handler for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only dispatches setTaskRouting and toasts a
// refusal; no pane state is written.
import { useCallback } from "react";
import type { CommandAck, CommandType } from "@orvlet/shared/orvlet-protocol-v4";
import type { TaskRouting } from "@orvlet/shared/task-routing";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";

export interface SessionPaneHandleSetTaskRoutingInput {
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
  ) => Promise<CommandAck>;
  intl: IntlInstance;
  sessionId: string | null;
}

export function useSessionPaneHandleSetTaskRouting({
  dispatchCommand,
  intl,
  sessionId,
}: SessionPaneHandleSetTaskRoutingInput) {
  // Model routing and review loops (specs/model-routing-and-review-loops.md): the owning agent
  // validates the models and stores the setting; a refusal is shown as a toast.
  const handleSetTaskRouting = useCallback(
    (routing: TaskRouting | null) => {
      if (!sessionId) return;
      void dispatchCommand("setTaskRouting", { routing }, sessionId)
        .then((ack) => {
          if (ack.status === "accepted" || ack.status === "noop") return;
          toast(ack.message ?? intl.formatMessage({ id: "taskRouting.failed" }), {
            variant: "warning",
          });
        })
        .catch((error: unknown) => {
          logger.warn(`[v4-pane] setTaskRouting failed: ${String(error)}`);
          toast(intl.formatMessage({ id: "taskRouting.failed" }), { variant: "warning" });
        });
    },
    [dispatchCommand, intl, sessionId],
  );
  return { handleSetTaskRouting };
}
