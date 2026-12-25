// Prewarm-config-before-send guard for SessionPane (extracted
// from SessionPane.tsx, row 3494). The callback only syncs the
// draft followup mode and service tier before a send; no pane
// state is written.
import { useCallback } from "react";
import type {
  CommandAck,
  CommandType,
  ConversationSnapshot,
  SessionConfigState,
} from "@orvlet/shared/orvlet-protocol-v4";
import { buildDraftCreateConfigPayload } from "@/v4/composer/useDraftConfigControl.js";

export interface SessionPaneEnsureDraftPrewarmConfigBeforeSendInput {
  draftConfigRef: { current: Partial<SessionConfigState> };
  appFollowupMode: SessionConfigState["followupMode"] | null | undefined;
  snapshotRef: { current: ConversationSnapshot | null };
  dispatchConfigCas: (
    type: CommandType,
    payload: Record<string, unknown>,
    options?: { initialBaseRevision?: number; targetSessionId?: string },
  ) => Promise<CommandAck | null>;
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
    baseRevision?: number,
    baseLogEpoch?: string,
  ) => Promise<CommandAck>;
}

export function useSessionPaneEnsureDraftPrewarmConfigBeforeSend({
  draftConfigRef,
  appFollowupMode,
  snapshotRef,
  dispatchConfigCas,
  dispatchCommand,
}: SessionPaneEnsureDraftPrewarmConfigBeforeSendInput) {
  const ensureDraftPrewarmConfigBeforeSend = useCallback(
    async (targetSessionId: string) => {
      // followupMode Still is Session The behavior set; the model and the model belong to this Submission, by sendText
      // Atomic submission cannot be passed before submission CAS Rewrite the sharing Session.
      const desiredConfig = buildDraftCreateConfigPayload(
        draftConfigRef.current,
        appFollowupMode,
      ).config;
      if (!desiredConfig) return;
      const projectedConfig =
        snapshotRef.current?.sessionId === targetSessionId ? snapshotRef.current.config : null;

      const requireAcceptedConfigAck = (type: CommandType, ack: CommandAck | null) => {
        if (
          ack &&
          (ack.status === "accepted" || ack.status === "noop" || ack.status === "duplicate")
        ) {
          return;
        }
        throw new Error(
          `${type} Not overwhelmed before the start: ${ack?.status ?? "missing-ack"} ${ack?.reasonCode ?? ""}`,
        );
      };

      if (
        desiredConfig.followupMode &&
        desiredConfig.followupMode !== projectedConfig?.followupMode
      ) {
        const ack = await dispatchConfigCas(
          "setFollowupMode",
          { mode: desiredConfig.followupMode },
          { targetSessionId },
        );
        requireAcceptedConfigAck("setFollowupMode", ack);
      }
      if (desiredConfig.serviceTierSelection !== undefined) {
        const ack = await dispatchCommand(
          "setTaskServiceTier",
          { selection: desiredConfig.serviceTierSelection },
          targetSessionId,
        );
        requireAcceptedConfigAck("setTaskServiceTier", ack);
      } else if (desiredConfig.fastMode !== undefined) {
        const ack = await dispatchCommand(
          "setTaskFastMode",
          { enabled: desiredConfig.fastMode === true },
          targetSessionId,
        );
        requireAcceptedConfigAck("setTaskFastMode", ack);
      }
    },
    [appFollowupMode, dispatchCommand, dispatchConfigCas, draftConfigRef],
  );
  return { ensureDraftPrewarmConfigBeforeSend };
}
