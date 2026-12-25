// The window's notification sound catalog (specs/app-ui-refresh-2026-10.md §12): created on first use
// with the app's data folder, replaceable in tests.
import { join } from "node:path";
import { app } from "electron";
import { createNotificationSoundCatalog, type NotificationSoundCatalog } from "./desktopNotificationSounds.js";

let catalog: NotificationSoundCatalog | null = null;

export function getNotificationSoundCatalog(): NotificationSoundCatalog {
  catalog ??= createNotificationSoundCatalog({
    platform: process.platform,
    importDirectory: join(app.getPath("userData"), "notification-sounds"),
  });
  return catalog;
}

export function setNotificationSoundCatalogForTests(next: NotificationSoundCatalog | null): void {
  catalog = next;
}
