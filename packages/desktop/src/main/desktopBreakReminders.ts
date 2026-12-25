// Break reminders (specs/time-and-focus.md): once a minute while the setting is on, Main reads the
// system idle time and whether an Orvlet window is focused, and shows one local notification after
// the configured stretch of continuous active use. Off by default; the timer exists only while on.
import { BrowserWindow, Notification, powerMonitor } from "electron";
import {
  createBreakReminderTracker,
  DEFAULT_TIME_AND_FOCUS,
  normalizeTimeAndFocus,
  type TimeAndFocusPreferences,
} from "@orvlet/shared/time-and-focus";

const CHECK_INTERVAL_MS = 60_000;

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export function createDesktopBreakReminders(logger: Logger) {
  const tracker = createBreakReminderTracker();
  let preferences: TimeAndFocusPreferences = DEFAULT_TIME_AND_FOCUS;
  let interval: ReturnType<typeof setInterval> | null = null;
  const retained = new Set<Notification>();

  const check = () => {
    const decision = tracker.observe({
      now: new Date(),
      preferences,
      systemIdleSeconds: powerMonitor.getSystemIdleTime(),
      appActive: BrowserWindow.getFocusedWindow() !== null,
    });
    if (decision !== "remind" || !Notification.isSupported()) return;
    const notification = new Notification({
      title: "Time for a break",
      body: `You have been working in Orvlet for ${preferences.breakReminders.activeMinutes} minutes.`,
      silent: true,
    });
    retained.add(notification);
    notification.once("close", () => retained.delete(notification));
    notification.once("click", () => retained.delete(notification));
    notification.show();
    logger.info("[break-reminder] shown");
  };

  return {
    setPreferences(value: unknown) {
      preferences = value === undefined ? DEFAULT_TIME_AND_FOCUS : normalizeTimeAndFocus(value);
      if (preferences.breakReminders.enabled && interval === null) {
        interval = setInterval(check, CHECK_INTERVAL_MS);
      } else if (!preferences.breakReminders.enabled && interval !== null) {
        clearInterval(interval);
        interval = null;
      }
    },
    dispose() {
      if (interval !== null) clearInterval(interval);
      interval = null;
      retained.clear();
    },
  };
}
