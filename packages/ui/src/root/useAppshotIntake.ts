// Appshots in a main window (specs/appshots.md): Main pushes the captured front window of another
// app (or why nothing was captured); this window attaches it to the listening composer or says why
// it could not.
import { useOptionalSettingsSnapshot } from "../hooks/useSettingService.js";
import {
  addPendingAppshot,
  readPendingAppshots,
  removePendingAppshot,
  runAppshotFeedback,
  type AppshotFeedbackSettings,
} from "../lib/appshotFeedback.js";
import { useEffect, useRef } from "react";
import {
  APPSHOT_APP_TEXT_TRUNCATION_MARKER,
  appshotFileName,
  describeAppshotFailure,
  appshotDeliverySchema,
  type AppshotDelivery,
  type IPlatformService,
} from "@orvlet/shared";
import { toast } from "../components/ui/toast.js";
import { base64ImageToFile, IMAGE_COMPOSER_READY_EVENT, requestImageAddToChat } from "../lib/imageAddToChat.js";
import {
  requestAppWindowContextAddToChat,
  type AppWindowContextPayload,
} from "../lib/appWindowContext.js";
import { isTaskWindow } from "../lib/desktopWindowRole.js";
import { logger } from "../logger.js";

export const APPSHOT_NO_COMPOSER_MESSAGE = "Open a task to attach the window capture.";

export type AppshotIntakeOutcome =
  | { kind: "attached" }
  | { kind: "no-composer" }
  | { kind: "failed"; message: string; offerPermissionSettings: boolean };

/** Handles one delivery; `attach` hands the file to a composer and says whether one took it. */
export function handleAppshotDelivery(
  delivery: AppshotDelivery,
  attach: (file: File) => boolean,
): AppshotIntakeOutcome {
  if (!delivery.ok) {
    return {
      kind: "failed",
      message: describeAppshotFailure(delivery.code, delivery.app),
      offerPermissionSettings: delivery.code === "screen_recording_permission_missing",
    };
  }
  const file = base64ImageToFile(
    delivery.data,
    delivery.mimeType,
    appshotFileName(delivery.app, new Date(delivery.capturedAt), delivery.mimeType),
  );
  return attach(file) ? { kind: "attached" } : { kind: "no-composer" };
}

/**
 * Hands each pending capture to a composer that takes it, once: an attached (or unreadable) capture leaves the pending list, a
 * capture no composer took stays for the next composer that mounts. Returns how many were attached.
 */
export function flushPendingAppshots(deps: {
  read: () => ReadonlyArray<{ id: string; delivery: unknown }>;
  deliver: (delivery: AppshotDelivery, pendingId: string) => AppshotIntakeOutcome;
  remove: (pendingId: string) => void;
}): number {
  let attached = 0;
  for (const pending of deps.read()) {
    const parsed = appshotDeliverySchema.safeParse(pending.delivery);
    if (!parsed.success) {
      deps.remove(pending.id);
      continue;
    }
    if (deps.deliver(parsed.data, pending.id).kind === "attached") attached += 1;
  }
  return attached;
}

/**
 * Handles one delivery and its window text (row 3151, specs/appshots.md "Include app text"): once a
 * composer takes the image, the captured accessibility text goes to the same composer as an
 * inspectable chip. `addContext` reports whether a composer took the text; losing only the text is
 * logged, never fatal — the image the user asked for is already attached.
 */
export function handleAppshotDeliveryWithContexts(
  delivery: AppshotDelivery,
  pendingId: string,
  attach: (file: File) => boolean,
  addContext: (context: AppWindowContextPayload) => boolean,
): AppshotIntakeOutcome {
  const outcome = handleAppshotDelivery(delivery, attach);
  if (delivery.ok && delivery.appText && outcome.kind === "attached") {
    const taken = addContext({
      id: pendingId,
      app: delivery.app,
      ...(delivery.windowTitle ? { windowTitle: delivery.windowTitle } : {}),
      capturedAt: delivery.capturedAt,
      clipped: delivery.appText.endsWith(APPSHOT_APP_TEXT_TRUNCATION_MARKER),
      text: delivery.appText,
    });
    if (!taken) logger.warn("[appshots] the composer took the image but not its window text");
  }
  return outcome;
}

export function useAppshotIntake(input: { platform: IPlatformService; enabled: boolean }): void {
  const { platform, enabled } = input;
  const active = enabled && !isTaskWindow();
  const platformRef = useRef(platform);
  platformRef.current = platform;
  const appearance = useOptionalSettingsSnapshot()?.appearancePreferences;
  const feedbackRef = useRef<AppshotFeedbackSettings>({ sound: true, flash: true, flyIn: true });
  feedbackRef.current = {
    sound: appearance?.appshotSound !== false,
    flash: appearance?.appshotFlash !== false,
    flyIn: appearance?.appshotFlyIn !== false,
  };
  useEffect(() => {
    if (!active) return;
    const deliver = (delivery: AppshotDelivery, pendingId: string, showFeedback: boolean) => {
      let outcome: AppshotIntakeOutcome;
      try {
        outcome = handleAppshotDeliveryWithContexts(
          delivery,
          pendingId,
          (file) => requestImageAddToChat({ file }),
          (context) => requestAppWindowContextAddToChat(context),
        );
      } catch (error) {
        logger.warn("[appshots] attaching the capture failed", error);
        outcome = { kind: "failed", message: describeAppshotFailure("screenshot_failed"), offerPermissionSettings: false };
      }
      if (delivery.ok && showFeedback) {
        runAppshotFeedback(feedbackRef.current, `data:${delivery.mimeType};base64,${delivery.data}`);
      }
      if (outcome.kind === "attached" || outcome.kind === "failed") removePendingAppshot(pendingId);
      return outcome;
    };
    // Captures that had no composer to receive them before the window closed attach to the first composer that listens, now or
    // when one mounts later (a restored task's composer after a reload), and only once.
    const flushPending = () => {
      const attached = flushPendingAppshots({ read: readPendingAppshots, deliver: (delivery, id) => deliver(delivery, id, false), remove: removePendingAppshot });
      if (attached > 0) toast("A capture from earlier was added to your draft.", { variant: "info", dedupeKey: "appshot-pending" });
    };
    flushPending();
    window.addEventListener(IMAGE_COMPOSER_READY_EVENT, flushPending);
    const stopListening = platform.onAppshotDelivered?.((delivery) => {
      const id = `appshot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      if (delivery.ok) addPendingAppshot(id, delivery);
      const outcome = deliver(delivery, id, true);
      if (outcome.kind === "no-composer") {
        toast(APPSHOT_NO_COMPOSER_MESSAGE, { variant: "warning", dedupeKey: "appshot" });
      } else if (outcome.kind === "failed") {
        const openSettings = platformRef.current.openComputerUsePermissionSettings;
        toast(outcome.message, {
          variant: "warning",
          dedupeKey: "appshot",
          durationMs: 10_000,
          ...(outcome.offerPermissionSettings && openSettings
            ? {
                actionLabel: "Open System Settings",
                onAction: () => void openSettings("screenRecording"),
              }
            : {}),
        });
      }
    });
    return () => {
      window.removeEventListener(IMAGE_COMPOSER_READY_EVENT, flushPending);
      stopListening?.();
    };
  }, [active, platform]);
}
