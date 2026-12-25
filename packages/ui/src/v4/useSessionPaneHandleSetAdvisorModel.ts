// Advisor-model handler for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only dispatches setAdvisorModel and toasts a
// refusal; no pane state is written.
import { useCallback } from "react";
import type { CommandAck, CommandType } from "@orvlet/shared/orvlet-protocol-v4";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";

export interface SessionPaneHandleSetAdvisorModelInput {
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
  ) => Promise<CommandAck>;
  intl: IntlInstance;
  sessionId: string | null;
}

export function useSessionPaneHandleSetAdvisorModel({
  dispatchCommand,
  intl,
  sessionId,
}: SessionPaneHandleSetAdvisorModelInput) {
  // Advisor model (specs/advisor-model.md): the owning agent validates and stores the choice.
  const handleSetAdvisorModel = useCallback(
    (choice: { providerId: string; modelId: string } | null) => {
      if (!sessionId) return;
      void dispatchCommand("setAdvisorModel", { modelSelection: choice }, sessionId)
        .then((ack) => {
          if (ack.status === "accepted" || ack.status === "noop") return;
          toast(ack.message ?? intl.formatMessage({ id: "advisor.picker.failed" }), {
            variant: "warning",
          });
        })
        .catch((error: unknown) => {
          logger.warn(`[v4-pane] setAdvisorModel failed: ${String(error)}`);
          toast(intl.formatMessage({ id: "advisor.picker.failed" }), { variant: "warning" });
        });
    },
    [dispatchCommand, intl, sessionId],
  );
  return { handleSetAdvisorModel };
}
