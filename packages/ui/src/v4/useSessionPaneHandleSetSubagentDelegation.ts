// Subagent-delegation handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only dispatches
// setSubagentDelegation and toasts a refusal; no pane state is written.
import { useCallback } from "react";
import type { CommandAck, CommandType } from "@orvlet/shared/orvlet-protocol-v4";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";

export interface SessionPaneHandleSetSubagentDelegationInput {
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
  ) => Promise<CommandAck>;
  intl: IntlInstance;
  sessionId: string | null;
}

export function useSessionPaneHandleSetSubagentDelegation({
  dispatchCommand,
  intl,
  sessionId,
}: SessionPaneHandleSetSubagentDelegationInput) {
  // Subagent delegation mode (row 1787, specs/subagent-delegation-controls.md): applies from the next model request.
  const handleSetSubagentDelegation = useCallback(
    async (mode: "off" | "on_request" | "proactive"): Promise<boolean> => {
      if (!sessionId) return false;
      try {
        const ack = await dispatchCommand("setSubagentDelegation", { mode }, sessionId);
        if (ack.status === "accepted" || ack.status === "noop") return true;
        toast(ack.message ?? intl.formatMessage({ id: "delegation.picker.failed" }), { variant: "warning" });
      } catch (error) {
        logger.warn(`[v4-pane] setSubagentDelegation failed: ${String(error)}`);
        toast(intl.formatMessage({ id: "delegation.picker.failed" }), { variant: "warning" });
      }
      return false;
    },
    [dispatchCommand, intl, sessionId],
  );
  return { handleSetSubagentDelegation };
}
