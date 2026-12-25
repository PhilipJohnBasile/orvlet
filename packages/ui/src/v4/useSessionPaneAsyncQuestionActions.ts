// Async-question actions for SessionPane (extracted from
// SessionPane.tsx, row 3494). The memo only builds the submit/read
// actions for async questions; no pane state is written.
import { useMemo } from "react";
import type {
  CommandAck,
  CommandEnvelope,
  CommandType,
  CommandsQueryParams,
  CommandsQueryResult,
  ConversationSnapshot,
} from "@orvlet/shared/orvlet-protocol-v4";
import { asyncQuestionCommandId } from "@orvlet/shared/orvlet-protocol-v4";
import type { AsyncQuestionActions } from "@/v4/AsyncQuestionCard.js";

export interface SessionPaneAsyncQuestionActionsInput {
  sessionId: string | null;
  readOnly: boolean;
  snapshotRef: { current: ConversationSnapshot | null };
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string | null,
    baseRevision?: number,
    baseLogEpoch?: string,
    onEnvelopeCreated?: (envelope: CommandEnvelope) => void,
  ) => Promise<CommandAck>;
  layer: {
    queryCommands: (params: CommandsQueryParams) => Promise<CommandsQueryResult>;
  };
}

export function useSessionPaneAsyncQuestionActions({
  sessionId,
  readOnly,
  snapshotRef,
  dispatchCommand,
  layer,
}: SessionPaneAsyncQuestionActionsInput) {
  const asyncQuestionActions = useMemo<AsyncQuestionActions | undefined>(() => {
    if (!sessionId || readOnly) return undefined;
    const assertCurrent = () => {
      if (snapshotRef.current?.sessionId !== sessionId)
        throw new Error("The task changed. Reopen its question.");
    };
    return {
      submit: async (answer, text) => {
        assertCurrent();
        return dispatchCommand(
          "sendText",
          { text, asyncQuestionAnswer: answer },
          sessionId,
          undefined,
          snapshotRef.current?.logEpoch,
          (envelope) => {
            envelope.commandId = asyncQuestionCommandId(answer);
          },
        );
      },
      read: async (answer) => {
        assertCurrent();
        const result = await layer.queryCommands({
          commands: [{ sessionId, commandId: asyncQuestionCommandId(answer) }],
        });
        assertCurrent();
        return result.results[0]?.result ?? "unknown";
      },
    };
  }, [dispatchCommand, sessionId, readOnly, layer]);
  return { asyncQuestionActions };
}
