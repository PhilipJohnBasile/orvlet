// Minimal iCalendar (RFC 5545) event reader/writer for CalDAV (specs/caldav-calendar-accounts.md).
// The cached raw body is authoritative: updates change only the properties Settings edits and keep
// unknown components (RRULE, VALARM, ORGANIZER, ATTENDEE) intact.
import { randomUUID } from "node:crypto";
import type { CalDavEventChanges, CalDavEventDraft, CalDavEventView } from "@orvlet/shared/caldav";
import { CalDavError } from "./caldavErrors.js";

export interface ParsedCalDavEvent {
  uid: string;
  summary: string;
  description: string;
  location: string;
  start: number;
  end: number;
  allDay: boolean;
  status: CalDavEventView["status"];
  sequence: number;
}

export interface ParsedCalDavBody {
  events: ParsedCalDavEvent[];
  raw: string;
}

export function unfoldICalendar(raw: string): string[] {
  const text = raw.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  return text
    .replace(/\n[ \t]/gu, "")
    .split("\n")
    .filter((line) => line.length > 0);
}

function splitProperty(line: string): { name: string; params: string; value: string } | null {
  const colon = line.indexOf(":");
  if (colon <= 0) return null;
  const left = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const semicolon = left.indexOf(";");
  const rawName = semicolon < 0 ? left : left.slice(0, semicolon);
  const params = semicolon < 0 ? "" : left.slice(semicolon + 1);
  // A property can carry an item group prefix ("item1.SUMMARY").
  const name = rawName.slice(rawName.lastIndexOf(".") + 1).toUpperCase();
  return { name, params, value };
}

function unescapeText(value: string): string {
  return value
    .replace(/\\[nN]/gu, "\n")
    .replace(/\\,/gu, ",")
    .replace(/\\;/gu, ";")
    .replace(/\\\\/gu, "\\");
}

export function escapeICalendarText(value: string): string {
  return value
    .replace(/\\/gu, "\\\\")
    .replace(/\r?\n/gu, "\\n")
    .replace(/;/gu, "\\;")
    .replace(/,/gu, "\\,");
}

function parseDate(value: string, params = ""): { ms: number; allDay: boolean } | null {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/u.exec(value.trim());
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const ms = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour ?? 0),
    Number(minute ?? 0),
    Number(second ?? 0),
  );
  if (!Number.isFinite(ms)) return null;
  const expected = [Number(year), Number(month), Number(day), Number(hour ?? 0), Number(minute ?? 0), Number(second ?? 0)];
  const date = new Date(ms);
  if ([date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()]
    .some((part, index) => part !== expected[index])) return null;
  if (!match[4] || match[7]) return { ms, allDay: !match[4] };
  const tzid = /(?:^|;)TZID=(?:"([^"]+)"|([^;]+))/iu.exec(params);
  const timeZone = tzid?.[1] ?? tzid?.[2] ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    const formatter = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit",
      day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    const wall = (instant: number) => {
      const parts = Object.fromEntries(formatter.formatToParts(instant).map((part) => [part.type, part.value]));
      return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
    };
    let instant = ms;
    for (let attempt = 0; attempt < 4; attempt++) instant += ms - wall(instant);
    return wall(instant) === ms ? { ms: instant, allDay: false } : null;
  } catch { return null; }
}

/** Properties belong to one component; nested alarms retain their own fields. */
function ownProperties(block: string[]) {
  const properties: Array<{ index: number; property: NonNullable<ReturnType<typeof splitProperty>> }> = [];
  let depth = 0;
  block.forEach((line, index) => {
    const property = splitProperty(line);
    if (!property) return;
    if (property.name === "BEGIN") depth += 1;
    else if (property.name === "END") depth -= 1;
    else if (depth === 1) properties.push({ index, property });
  });
  return properties;
}

function parseDateProperty(block: string[], name: string) {
  const property = ownProperties(block).find((item) => item.property.name === name)?.property;
  return property ? parseDate(property.value, property.params) : null;
}

function parseDuration(value: string): number | null {
  const match = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/u.exec(
    value.trim().toUpperCase(),
  );
  if (!match) return null;
  const sign = match[1] === "-" ? -1 : 1;
  const weeks = Number(match[2] ?? 0);
  const days = Number(match[3] ?? 0);
  const hours = Number(match[4] ?? 0);
  const minutes = Number(match[5] ?? 0);
  const seconds = Number(match[6] ?? 0);
  return (
    sign * (((weeks * 7 + days) * 24 + hours) * 60 + minutes) * 60_000 + sign * seconds * 1_000
  );
}

function componentBlocks(lines: string[], name: string): string[][] {
  const blocks: string[][] = [];
  let current: string[] | null = null;
  let depth = 0;
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (!current) {
      if (upper === `BEGIN:${name}`) {
        current = [line];
        depth = 1;
      }
      continue;
    }
    current.push(line);
    if (upper.startsWith("BEGIN:")) depth += 1;
    else if (upper.startsWith("END:")) {
      depth -= 1;
      if (depth === 0) {
        blocks.push(current);
        current = null;
      }
    }
  }
  return blocks;
}

function fieldsOf(block: string[]): Map<string, string> {
  const fields = new Map<string, string>();
  for (const { property } of ownProperties(block)) {
    if (!fields.has(property.name)) fields.set(property.name, property.value);
  }
  return fields;
}

export function parseICalendarEvents(raw: string, fallbackUid: string): ParsedCalDavEvent[] {
  const blocks = componentBlocks(unfoldICalendar(raw), "VEVENT");
  return blocks.map((block) => parseEventBlock(block, fallbackUid));
}

function parseEventBlock(block: string[], fallbackUid: string): ParsedCalDavEvent {
  const fields = fieldsOf(block);
  const uid = fields.get("UID")?.trim() || fallbackUid;
  const start = parseDateProperty(block, "DTSTART");
  const end = parseDateProperty(block, "DTEND");
  if (fields.has("DTEND") && fields.has("DURATION"))
    throw new CalDavError("malformed", "An event cannot contain both DTEND and DURATION.");
  const duration = !end && fields.get("DURATION") ? parseDuration(fields.get("DURATION")!) : null;
  if (!start) throw new CalDavError("malformed", `The event ${uid} has no readable start time.`);
  const endMs =
    end?.ms ??
    (duration !== null ? start.ms + duration : start.ms + (start.allDay ? 86_400_000 : 3_600_000));
  if (endMs < start.ms)
    throw new CalDavError("malformed", `The event ${uid} ends before it starts.`);
  const statusText = (fields.get("STATUS") ?? "CONFIRMED").toUpperCase();
  return {
    uid,
    summary: unescapeText(fields.get("SUMMARY") ?? ""),
    description: unescapeText(fields.get("DESCRIPTION") ?? ""),
    location: unescapeText(fields.get("LOCATION") ?? ""),
    start: start.ms,
    end: endMs,
    allDay: start.allDay,
    status:
      statusText === "TENTATIVE"
        ? "tentative"
        : statusText === "CANCELLED"
          ? "cancelled"
          : "confirmed",
    sequence: Number.parseInt(fields.get("SEQUENCE") ?? "0", 10) || 0,
  };
}

export function parseICalendarEvent(raw: string, fallbackUid: string): ParsedCalDavEvent {
  const lines = unfoldICalendar(raw);
  const blocks = componentBlocks(lines, "VEVENT");
  if (blocks.length === 0)
    throw new CalDavError("malformed", "The server returned a calendar object without an event.");
  // A recurring series can carry detached occurrences (RECURRENCE-ID). The master is the event the
  // cache and the Settings editor use; every component stays in the raw body.
  const master = blocks.find((block) => !fieldsOf(block).has("RECURRENCE-ID")) ?? blocks[0]!;
  const event = parseEventBlock(master, fallbackUid);
  return event;
}

function formatDate(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace(/[-:]/gu, "")
    .replace(/\.\d{3}Z$/u, "Z");
}

function formatDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10).replace(/-/gu, "");
}

function propertyLine(name: string, value: string): string {
  return `${name}:${value}`;
}

export function serializeICalendarEvent(
  draft: CalDavEventDraft,
  options: { uid?: string; now: number },
): { raw: string; uid: string } {
  const uid = options.uid ?? `${randomUUID()}@orvlet.local`;
  const end = draft.allDay
    ? Math.max(draft.end, draft.start + 86_400_000)
    : Math.max(draft.end, draft.start);
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Orvlet//CalDAV calendar accounts//EN",
    "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    propertyLine("UID", uid),
    propertyLine("DTSTAMP", formatDate(options.now)),
    draft.allDay
      ? `DTSTART;VALUE=DATE:${formatDay(draft.start)}`
      : `DTSTART:${formatDate(draft.start)}`,
    draft.allDay ? `DTEND;VALUE=DATE:${formatDay(end)}` : `DTEND:${formatDate(end)}`,
    propertyLine("SUMMARY", escapeICalendarText(draft.summary)),
    ...(draft.description
      ? [propertyLine("DESCRIPTION", escapeICalendarText(draft.description))]
      : []),
    ...(draft.location ? [propertyLine("LOCATION", escapeICalendarText(draft.location))] : []),
    "STATUS:CONFIRMED",
    "SEQUENCE:0",
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return { uid, raw: `${lines.join("\r\n")}\r\n` };
}

function replaceProperty(lines: string[], name: string, value: string | null): string[] {
  return replaceLine(lines, name, value === null ? null : `${name}:${value}`);
}

function replaceLine(lines: string[], name: string, line: string | null): string[] {
  const upper = name.toUpperCase();
  const index = ownProperties(lines).find((item) => item.property.name === upper)?.index ?? -1;
  if (line === null) return lines.filter((_line, at) => at !== index);
  if (index >= 0) return lines.map((candidate, at) => (at === index ? line : candidate));
  const end = lines.findIndex((candidate, at) => at > 0 && (candidate.toUpperCase().startsWith("BEGIN:") || candidate.toUpperCase() === "END:VEVENT"));
  const insertAt = end >= 0 ? end : lines.length;
  return [...lines.slice(0, insertAt), line, ...lines.slice(insertAt)];
}

function setDateProperty(
  lines: string[],
  name: "DTSTART" | "DTEND",
  ms: number,
  allDay: boolean,
  template?: string,
): string[] {
  const sourceIndex = ownProperties(lines).find((item) => item.property.name === name)?.index;
  const source = sourceIndex === undefined ? template : lines[sourceIndex];
  const original = source && splitProperty(source);
  let line: string;
  if (allDay) line = `${name};VALUE=DATE:${formatDay(ms)}`;
  else if (original && !original.value.endsWith("Z") && original.value.includes("T")) {
    const tzid = /(?:^|;)TZID=(?:"([^"]+)"|([^;]+))/iu.exec(original.params);
    const timeZone = tzid?.[1] ?? tzid?.[2] ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    try {
      const formatter = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit",
        day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
      const parts = Object.fromEntries(formatter.formatToParts(ms).map((part) => [part.type, part.value]));
      line = `${name}${original.params ? `;${original.params}` : ""}:${parts.year}${parts.month}${parts.day}T${parts.hour}${parts.minute}${parts.second}`;
    } catch { throw new CalDavError("invalid", "The event timezone cannot be edited."); }
  } else line = `${name}:${formatDate(ms)}`;
  return replaceLine(lines, name, line);
}

export function updateICalendarEvent(
  raw: string,
  changes: CalDavEventChanges,
  now: number,
): { raw: string; uid: string } {
  const lines = unfoldICalendar(raw);
  const blocks = componentBlocks(lines, "VEVENT");
  if (blocks.length === 0)
    throw new CalDavError("malformed", "The cached event is not a calendar event.");
  const masterIndex = Math.max(
    0,
    blocks.findIndex((candidate) => !fieldsOf(candidate).has("RECURRENCE-ID")),
  );
  const block = blocks[masterIndex]!;
  const fields = fieldsOf(block);
  const uid = fields.get("UID")?.trim() || "event";
  const currentStart = parseDateProperty(block, "DTSTART");
  const allDay = changes.allDay ?? currentStart?.allDay ?? false;
  let updated = [...block];
  if (changes.summary !== undefined)
    updated = replaceProperty(updated, "SUMMARY", escapeICalendarText(changes.summary));
  if (changes.description !== undefined)
    updated = replaceProperty(
      updated,
      "DESCRIPTION",
      changes.description ? escapeICalendarText(changes.description) : null,
    );
  if (changes.location !== undefined)
    updated = replaceProperty(
      updated,
      "LOCATION",
      changes.location ? escapeICalendarText(changes.location) : null,
    );
  const typeChanged = changes.allDay !== undefined && changes.allDay !== currentStart?.allDay;
  const current = parseEventBlock(block, uid);
  const startIndex = ownProperties(block).find((item) => item.property.name === "DTSTART")?.index;
  const startTemplate = startIndex === undefined ? undefined : block[startIndex];
  if (changes.start !== undefined || typeChanged)
    updated = setDateProperty(updated, "DTSTART", changes.start ?? current.start, allDay);
  if (changes.end !== undefined || typeChanged) {
    updated = replaceLine(updated, "DURATION", null);
    updated = setDateProperty(updated, "DTEND", changes.end ?? current.end, allDay, startTemplate);
  }
  const sequence = Number.parseInt(fields.get("SEQUENCE") ?? "0", 10) || 0;
  updated = replaceProperty(updated, "SEQUENCE", String(sequence + 1));
  updated = replaceProperty(updated, "DTSTAMP", formatDate(now));
  const begins = lines
    .map((line, index) => (line.toUpperCase() === "BEGIN:VEVENT" ? index : -1))
    .filter((index) => index >= 0);
  const first = begins[masterIndex]!;
  const rebuilt = [...lines.slice(0, first), ...updated, ...lines.slice(first + block.length)];
  const result = `${rebuilt.join("\r\n")}\r\n`;
  parseICalendarEvent(result, uid);
  return { uid, raw: result };
}
