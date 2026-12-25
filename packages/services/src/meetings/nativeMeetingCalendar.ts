import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { APPLE_DATA_HELPER_PATH_ENV } from "@orvlet/shared";
import { meetingCalendarRequestSchema, meetingCalendarSnapshotSchema, type MeetingCalendarRequest } from "@orvlet/shared/meetings";

/** Short-lived, read-only EventKit access. macOS owns account credentials and cloud synchronization. */
export async function readNativeMeetingCalendar(request: MeetingCalendarRequest) {
  const helper = process.env[APPLE_DATA_HELPER_PATH_ENV]?.trim();
  if (process.platform !== "darwin" || !helper) throw new Error("Calendar sync is available in the Mac app with its Apple data helper.");
  const input = meetingCalendarRequestSchema.parse(request);
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)(helper, ["meeting-calendars", JSON.stringify(input)], { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }));
  } catch {
    throw new Error("Calendars could not be read. Check Calendar access in System Settings, then choose Refresh. Your meeting notes are saved.");
  }
  try { return meetingCalendarSnapshotSchema.parse(JSON.parse(stdout)); }
  catch { throw new Error("The calendar helper returned an unusable response. Update Orvlet and try again; your meeting notes are saved."); }
}
