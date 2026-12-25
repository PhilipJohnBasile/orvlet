/**
 * What's new (specs/whats-new.md): the installed version and build, and the release notes bundled
 * with the app. Pure: the desktop main process reads the file; nothing is fetched from a network.
 */
import { z } from "zod";
import { parseCalendarReleaseVersion } from "./release-version.js";

/** Largest release notes file Main reads; a larger file is reported instead of shown. */
export const MAX_RELEASE_NOTES_BYTES = 512 * 1024;

export const whatsNewInfoSchema = z.strictObject({
  version: z.string(),
  /** Commit the build was made from, when the build recorded it. */
  commit: z.string().optional(),
  buildTime: z.string().optional(),
  electronVersion: z.string().optional(),
  chromiumVersion: z.string().optional(),
  nodeVersion: z.string().optional(),
  /** The notes section shown, or null when the bundled file has none. */
  notes: z
    .strictObject({
      version: z.string(),
      markdown: z.string(),
      /** False when there is no section for the installed version and the newest one is shown. */
      matchesInstalledVersion: z.boolean(),
    })
    .nullable(),
  /** Why no notes are shown (missing file, unreadable, too large), when `notes` is null. */
  notesProblem: z.string().optional(),
  /** Orvlet has no update client: it never checks for, downloads or installs updates. */
  updates: z.literal("none"),
});
export type WhatsNewInfo = z.infer<typeof whatsNewInfoSchema>;

export interface ReleaseNotesSection {
  version: string;
  markdown: string;
}

const VERSION_HEADING = /^##[ \t]+v?([0-9][0-9A-Za-z.+-]*)[ \t]*$/u;

/** Splits the bundled file into `## <version>` sections, newest first as written. */
export function parseReleaseNotes(text: string): ReleaseNotesSection[] {
  const withoutComments = text.replace(/<!--[\s\S]*?-->/gu, "");
  const sections: ReleaseNotesSection[] = [];
  let current: { version: string; lines: string[] } | null = null;
  for (const line of withoutComments.split(/\r?\n/u)) {
    const heading = VERSION_HEADING.exec(line);
    if (heading) {
      if (current) sections.push({ version: current.version, markdown: current.lines.join("\n").trim() });
      current = { version: heading[1]!, lines: [] };
      continue;
    }
    if (current) {
      // A first-level heading ends the versioned part of the file.
      if (/^#[ \t]/u.test(line)) {
        sections.push({ version: current.version, markdown: current.lines.join("\n").trim() });
        current = null;
        continue;
      }
      current.lines.push(line);
    }
  }
  if (current) sections.push({ version: current.version, markdown: current.lines.join("\n").trim() });
  return sections;
}

/** The section for the installed version, or the newest one marked as not matching. */
export function selectReleaseNotes(
  text: string,
  installedVersion: string,
): WhatsNewInfo["notes"] {
  const sections = parseReleaseNotes(text);
  const wanted = installedVersion.trim().replace(/^v/u, "");
  const exact = sections.find((section) => section.version === wanted);
  if (exact) return { ...exact, matchesInstalledVersion: true };
  // Calendar patch builds (e.g. 2026.11.18.13) share their day's 3-part release notes heading (2026.11.18).
  const calendarShort = parseCalendarReleaseVersion(wanted)?.bundleShortVersion;
  if (calendarShort && calendarShort !== wanted) {
    const shortMatch = sections.find((section) => section.version === calendarShort);
    if (shortMatch) return { ...shortMatch, matchesInstalledVersion: true };
  }
  const newest = sections[0];
  return newest ? { ...newest, matchesInstalledVersion: false } : null;
}
