// Summarize-up-to context value for SessionPane (extracted
// from SessionPane.tsx, row 3494). The memo only builds the
// summarize-up-to actions; no pane state is written.
import { useMemo } from "react";
import type { CommandAck, CommandType } from "@orvlet/shared/orvlet-protocol-v4";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import type { SummarizeUpToContextValue } from "@/v4/SummarizeUpToAction.js";

export interface SessionPaneSummarizeUpToValueInput {
  sessionId: string | null;
  readOnly: boolean;
  summarizeUpToRunning: boolean;
  firstLoadedUserRowId: number | undefined;
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string | null,
  ) => Promise<CommandAck>;
  intl: IntlInstance;
}

export function useSessionPaneSummarizeUpToValue({
  sessionId,
  readOnly,
  summarizeUpToRunning,
  firstLoadedUserRowId,
  dispatchCommand,
  intl,
}: SessionPaneSummarizeUpToValueInput) {
  const summarizeUpToValue = useMemo<SummarizeUpToContextValue | null>(
    () =>
      sessionId && !readOnly
        ? {
            canSummarizeUpTo: (row) => !summarizeUpToRunning && row.rowId !== firstLoadedUserRowId,
            summarizeUpTo: async (target) => {
              try {
                const ack = await dispatchCommand("compact", { upTo: target }, sessionId);
                if (ack.status === "accepted" || ack.status === "noop") {
                  toast("Summarizing everything before this message. Restore the earlier context from the checkpoint tree if needed.");
                } else if (ack.reasonCode === "activeTurn") {
                  toast("Wait for the task to finish before summarizing up to a message.");
                } else if (ack.reasonCode === "compactOperationLock") {
                  toast(intl.formatMessage({ id: "chat.compact.duplicateBlocked" }));
                } else {
                  toast(`Could not summarize up to this message (${ack.reasonCode ?? ack.status}).`, { variant: "warning" });
                }
              } catch (error) {
                logger.warn("[v4-pane] summarize up to here failed", error);
                toast("Could not summarize up to this message.", { variant: "warning" });
              }
            },
          }
        : null,
    [dispatchCommand, firstLoadedUserRowId, intl, readOnly, sessionId, summarizeUpToRunning],
  );
  return { summarizeUpToValue };
}
