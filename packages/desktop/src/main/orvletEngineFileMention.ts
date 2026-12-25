import { ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { fileMentionLocalRequestSchema, type FileMentionLocalResult } from "@orvlet/shared/file-mention-local";
import type { OrvletEngineMediaService } from "@orvlet/services/node";

/**
 * File mentions IPC (specs/file-mention-modes.md, row 2781): the composer's token count through the selected
 * local model's tokenizer and a local summary of one file. The engine's endpoint and token stay in Main; the
 * request is validated here and a cancelled window aborts the call.
 */
export function registerOrvletEngineFileMentionIpcHandlers(media: Pick<OrvletEngineMediaService, "fileMentionLocal">): void {
  ipcMain.handle(PlatformChannels.EngineFileMention, async (event, payload: unknown): Promise<FileMentionLocalResult> => {
    const parsed = fileMentionLocalRequestSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, message: "The file mention sent an invalid request." };
    const controller = new AbortController();
    const abort = () => controller.abort();
    event.sender.once("destroyed", abort);
    try {
      return await media.fileMentionLocal({ ...parsed.data, signal: controller.signal });
    } catch (error) {
      return { ok: false, message: (error instanceof Error ? error.message : String(error)).slice(0, 2_000) };
    } finally {
      event.sender.removeListener("destroyed", abort);
    }
  });
}
