/**
 * The notification shown when the scheduler starts a catch-up run (specs/scheduled-tasks.md,
 * "Catch-up notification"). Pure: the caller passes the time formatter.
 */
export const CATCH_UP_NOTIFICATION_TITLE = "Catch-up run started";
const MAX_TITLE_CHARS = 120;

export interface CatchUpRunNotificationInput {
  title: string;
  scheduledAt: number;
}

export function catchUpRunNotificationContent(
  input: CatchUpRunNotificationInput,
  formatTime: (epochMs: number) => string,
): { title: string; body: string } {
  const name = input.title.trim() || "A scheduled task";
  const shortName = name.length > MAX_TITLE_CHARS ? `${name.slice(0, MAX_TITLE_CHARS - 1)}…` : name;
  return {
    title: CATCH_UP_NOTIFICATION_TITLE,
    body: `"${shortName}" missed its run at ${formatTime(input.scheduledAt)}. Orvlet started one catch-up run.`,
  };
}
