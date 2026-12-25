// Answer a bot's pending tool permission from the room (specs/bot-rooms.md, slice 1h): the
// Local Host forwards the chosen option to the bot's task and returns the fresh rooms snapshot.
import { useCallback, useLayoutEffect, useRef } from "react";
import type { ITeamRoomsService, TeamBoardRef, TeamRoomApprovalView, TeamRoomsSnapshot } from "@orvlet/services";
import { logger } from "@/logger.js";

export function useRoomApprovalAnswer(
  service: ITeamRoomsService | null,
  ref: TeamBoardRef | null,
  roomId: string | null,
  setSnapshot: (snapshot: TeamRoomsSnapshot) => void,
  setNotice: (notice: string | null) => void,
) {
  const generation = useRef(0);
  useLayoutEffect(() => () => { generation.current += 1; }, [service, ref, roomId]);
  return useCallback(
    async (approval: TeamRoomApprovalView, optionId: string): Promise<void> => {
      if (!service || !ref || !roomId) return;
      const submittedGeneration = generation.current;
      try {
        const result = await service.answerRoomApproval({
          ...ref,
          roomId,
          taskId: approval.taskId,
          requestId: approval.requestId,
          optionId,
        });
        if (submittedGeneration !== generation.current) return;
        setSnapshot(result.rooms);
        setNotice(result.ok ? null : result.message);
      } catch (cause) {
        if (submittedGeneration !== generation.current) return;
        const message = cause instanceof Error ? cause.message : String(cause);
        logger.warn("[team-rooms] approval answer failed", { error: message });
        setNotice(message);
      }
    },
    [ref, roomId, service, setNotice, setSnapshot],
  );
}
