// Handler of PlatformChannels.NotificationSoundOp (specs/app-ui-refresh-2026-10.md §12).
import {
  notificationSoundRequestSchema,
  planNotificationSound,
  type NotificationSoundResponse,
} from "@orvlet/shared/notification-sounds";
import { formatZodError } from "@orvlet/shared";
import type { NotificationSoundCatalog } from "./desktopNotificationSounds.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export async function handleNotificationSoundOp(
  raw: unknown,
  logger: Logger,
  catalog: NotificationSoundCatalog,
): Promise<NotificationSoundResponse> {
  const parsed = notificationSoundRequestSchema.safeParse(raw);
  if (!parsed.success) {
    logger.warn("[notification-sound] invalid request:", formatZodError(parsed.error));
    return { ok: false, error: "That request is not valid." };
  }
  const request = parsed.data;
  try {
    const listing = async () => ({ system: await catalog.listSystem(), imported: await catalog.listImported() });
    switch (request.op) {
      case "list":
        return { ok: true, ...(await listing()) };
      case "import": {
        const result = await catalog.importFile(request.path);
        if (!result.ok) return { ok: false, error: result.error };
        return { ok: true, ...(await listing()), imported_choice: result.choice };
      }
      case "remove": {
        await catalog.remove(request.choice);
        return { ok: true, ...(await listing()) };
      }
      case "preview": {
        const plan = planNotificationSound(request.choice);
        // The bundled sounds play in the window itself (a preview works while notifications are off).
        if (plan.kind === "none" || plan.kind === "bundled") return { ok: true, ...(await listing()), playedByMain: false };
        const played = await catalog.playNative(request.choice);
        if (!played) return { ok: false, error: "That sound cannot be played on this computer." };
        return { ok: true, ...(await listing()), playedByMain: true };
      }
    }
  } catch (error) {
    logger.warn("[notification-sound] request failed:", error instanceof Error ? error.message : String(error));
    return { ok: false, error: "Could not complete that request." };
  }
}
