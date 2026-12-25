// The manager bot in Work chat (specs/bot-rooms.md, "Manager bot"): setting it up and answering its
// plans. The Local Host rooms service applies an approved plan as the owner; this hook only asks.
import { createContext, useCallback, useContext } from "react";
import type { ITeamRoomsService, TeamBoardRef, TeamRoomsSnapshot } from "@orvlet/services";
import { logger } from "@/logger.js";

export type AnswerRoomPlan = (roomId: string, messageId: string, approve: boolean) => Promise<void>;

export const RoomPlanContext = createContext<AnswerRoomPlan | null>(null);

export function useRoomPlanAnswer(): AnswerRoomPlan | null {
  return useContext(RoomPlanContext);
}

export function useRoomManager(
  service: ITeamRoomsService | null,
  ref: TeamBoardRef | null,
  setSnapshot: (snapshot: TeamRoomsSnapshot) => void,
  setNotice: (notice: string | null) => void,
) {
  const run = useCallback(
    async (task: () => Promise<{ ok: boolean; message?: string; rooms: TeamRoomsSnapshot }>) => {
      try {
        const result = await task();
        setSnapshot(result.rooms);
        setNotice(result.ok ? null : (result.message ?? null));
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        logger.warn("[team-rooms] manager action failed", { error: message });
        setNotice(message);
      }
    },
    [setNotice, setSnapshot],
  );
  const answerPlan = useCallback<AnswerRoomPlan>(
    async (roomId, messageId, approve) => {
      if (service && ref) await run(() => service.answerRoomPlan({ ...ref, roomId, messageId, approve }));
    },
    [ref, run, service],
  );
  const setupManager = useCallback(async () => {
    if (service && ref) await run(() => service.setupManager(ref));
  }, [ref, run, service]);
  return { answerPlan, setupManager };
}
