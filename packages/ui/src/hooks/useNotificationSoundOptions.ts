// The notification sound choices Settings offers (specs/app-ui-refresh-2026-10.md §12): the bundled
// sounds and None everywhere, and, where the platform provides them (the desktop), the system
// sounds and the audio files the user imported.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { NotificationSoundChoice, NotificationSoundOption, NotificationSoundResponse } from "@orvlet/shared/notification-sounds";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

export interface NotificationSoundOptions {
  /** True when the platform can list system sounds, import files and play them. */
  native: boolean;
  system: NotificationSoundOption[];
  imported: NotificationSoundOption[];
  error: string | null;
  /** Chooses a file with the platform's file picker and imports it; resolves the new choice. */
  importFile: () => Promise<NotificationSoundChoice | null>;
  remove: (choice: NotificationSoundChoice) => Promise<void>;
  /** Plays a native sound; a bundled sound is the caller's to play. */
  previewNative: (choice: NotificationSoundChoice) => Promise<boolean>;
}

export function useNotificationSoundOptions(): NotificationSoundOptions {
  const platform = useOptionalPlatform();
  // Stable per platform, so the list is read once and not on every render.
  const op = useMemo(() => platform?.notificationSoundOp?.bind(platform), [platform]);
  const [system, setSystem] = useState<NotificationSoundOption[]>([]);
  const [imported, setImported] = useState<NotificationSoundOption[]>([]);
  const [error, setError] = useState<string | null>(null);

  const apply = useCallback((response: NotificationSoundResponse): response is Extract<NotificationSoundResponse, { ok: true }> => {
    if (!response.ok) {
      setError(response.error);
      return false;
    }
    setError(null);
    setSystem(response.system);
    setImported(response.imported);
    return true;
  }, []);

  useEffect(() => {
    if (!op) return;
    let active = true;
    op({ op: "list" }).then(
      (response) => {
        if (active) apply(response);
      },
      (reason: unknown) => logger.warn("[notifications] could not list notification sounds", reason),
    );
    return () => {
      active = false;
    };
  }, [apply, op]);

  const importFile = useCallback(async () => {
    if (!op || !platform) return null;
    const path = await platform.selectFile();
    if (!path) return null;
    const response = await op({ op: "import", path });
    return apply(response) ? (response.imported_choice ?? null) : null;
  }, [apply, op, platform]);
  const remove = useCallback(
    async (choice: NotificationSoundChoice) => {
      if (op) apply(await op({ op: "remove", choice }));
    },
    [apply, op],
  );
  const previewNative = useCallback(
    async (choice: NotificationSoundChoice) => {
      if (!op) return false;
      const response = await op({ op: "preview", choice });
      if (!response.ok) {
        setError(response.error);
        return false;
      }
      return true;
    },
    [op],
  );

  return { native: Boolean(op), system, imported, error, importFile, remove, previewNative };
}
