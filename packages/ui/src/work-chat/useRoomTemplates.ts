// Room templates for the create form and Room settings (specs/bot-rooms.md, "Room templates"):
// the Local Host rooms service owns the templates; this hook holds the list it last returned and
// performs create-from-template and save-as-template.
import { useCallback, useEffect, useState } from "react";
import type { ITeamRoomsService, TeamBoardRef, TeamRoomTemplate, TeamRoomsSnapshot } from "@orvlet/services";
import { logger } from "@/logger.js";

export function useRoomTemplates(
  service: ITeamRoomsService | null,
  ref: TeamBoardRef | null,
  setSnapshot: (snapshot: TeamRoomsSnapshot) => void,
  setNotice: (notice: string | null) => void,
) {
  const [templates, setTemplates] = useState<readonly TeamRoomTemplate[]>([]);
  const [templateId, setTemplateId] = useState("");
  useEffect(() => {
    if (!service) return;
    let cancelled = false;
    service
      .listRoomTemplates()
      .then((list) => {
        if (!cancelled) setTemplates(list);
      })
      .catch((cause: unknown) => logger.warn("[team-rooms] could not list templates", { error: cause instanceof Error ? cause.message : String(cause) }));
    return () => {
      cancelled = true;
    };
  }, [service]);
  /** Create a room from the chosen template; resolves with the new room's slug on success. */
  const createFromTemplate = useCallback(
    async (slug: string, title: string): Promise<boolean> => {
      if (!service || !ref || !templateId) return false;
      try {
        const result = await service.createRoomFromTemplate({ ...ref, templateId, slug, title });
        setSnapshot(result.rooms);
        setNotice(result.ok ? null : result.message);
        if (result.ok) setTemplateId("");
        return result.ok;
      } catch (cause) {
        setNotice(cause instanceof Error ? cause.message : String(cause));
        return false;
      }
    },
    [ref, service, setNotice, setSnapshot, templateId],
  );
  const saveAsTemplate = useCallback(
    async (roomId: string, name: string): Promise<void> => {
      if (!service || !ref) return;
      try {
        const result = await service.saveRoomAsTemplate({ ...ref, roomId, name });
        if (result.ok) setTemplates(result.templates);
        setNotice(result.ok ? null : result.message);
      } catch (cause) {
        setNotice(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [ref, service, setNotice],
  );
  const removeTemplate = useCallback(
    async (id: string): Promise<boolean> => {
      if (!service || !id) return false;
      try {
        const next = await service.removeRoomTemplate({ templateId: id });
        setTemplates(next);
        setTemplateId((current) => (current === id ? "" : current));
        setNotice(null);
        return true;
      } catch (cause) {
        setNotice(cause instanceof Error ? cause.message : String(cause));
        return false;
      }
    },
    [service, setNotice],
  );
  return { templates, templateId, setTemplateId, createFromTemplate, saveAsTemplate, removeTemplate };
}
