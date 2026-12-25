import { davRequest, readDavBody, DavTransportError, isStrongDavEtag } from "@orvlet/shared/dav-transport";
// CalDAV HTTP client (RFC 4791 discovery and calendar-query, RFC 4918 PROPFIND, RFC 6578 tokens):
// no redirects, no retries, a timeout and a response bound on every request.
import {
  CALDAV_RESPONSE_BYTES,
  CALDAV_TIMEOUT_MS,
  type CalDavCalendar,
} from "@orvlet/shared/caldav";
import { CalDavError } from "./caldavErrors.js";
import { parseICalendarEvent, type ParsedCalDavEvent } from "./icalendar.js";
import { calDavBasicAuthorization, parseCalDavAccountUrl, resolveCalDavHref } from "./caldavUrl.js";
import {
  CALENDAR_PROPFIND_BODY,
  CALENDAR_QUERY_BODY,
  HOME_PROPFIND_BODY,
  PRINCIPAL_PROPFIND_BODY,
  calendarHomeHref,
  parseMultiStatus,
  principalHref,
  type CalDavMultiStatusEntry,
} from "./webdavXml.js";

export interface CalDavRemoteEvent {
  href: string;
  etag: string;
  raw: string;
  parsed: ParsedCalDavEvent;
}

export interface CalDavEventList {
  events: CalDavRemoteEvent[];
  /** Responses that were not 2xx/404, kept as partial failures. */
  failures: Array<{ href: string; status: number }>;
}

export interface CalDavWriteResult {
  status: number;
  etag: string | null;
  body?: string;
}

export interface CalDavClient {
  discover(): Promise<{ calendars: CalDavCalendar[]; principal?: string }>;
  listEvents(calendarHref: string): Promise<CalDavEventList>;
  getEvent(href: string): Promise<{ raw: string; etag: string }>;
  putEvent(
    href: string,
    raw: string,
    precondition: { etag: string } | { create: true },
  ): Promise<CalDavWriteResult>;
  deleteEvent(href: string, etag: string): Promise<CalDavWriteResult>;
}

export function createCalDavClient(options: {
  url: string;
  username: string;
  password: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): CalDavClient {
  const base = parseCalDavAccountUrl(options.url);
  const authorization = calDavBasicAuthorization(options.username, options.password);
  const fetcher = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? CALDAV_TIMEOUT_MS;

  const request = async (
    url: URL,
    method: string,
    body?: string,
    headers: Record<string, string> = {},
  ): Promise<Response> => {
    let response: Response;
    try {
      response = await davRequest({ fetch: fetcher, base, url: url.href, method,
        headers: { ...(authorization ? { authorization } : {}),
          ...(body !== undefined ? { "content-type": "application/xml; charset=utf-8" } : {}), ...headers },
        ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      if (error instanceof DavTransportError && error.code !== "network")
        throw new CalDavError(error.code, error.message);
      const name = error instanceof Error ? error.name : "";
      if (name === "TimeoutError" || name === "AbortError")
        throw new CalDavError("network", "The CalDAV server did not answer within 20 seconds.");
      throw new CalDavError("network", "The CalDAV server could not be reached.");
    }
    if (response.status >= 300 && response.status < 400) {
      throw new CalDavError(
        "redirect",
        "The CalDAV server answered with a redirect, which Orvlet does not follow.",
        response.status,
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new CalDavError(
        "auth",
        "The CalDAV server rejected this account's user name or password.",
        response.status,
      );
    }
    return response;
  };

  const readText = async (response: Response): Promise<string> => {
    try { return new TextDecoder("utf-8", { fatal: true }).decode(await readDavBody(response, CALDAV_RESPONSE_BYTES)); }
    catch { throw new CalDavError("malformed", "The CalDAV answer was incomplete, invalid UTF-8 or over the response limit."); }
  };

  const expectOk = async (response: Response, what: string): Promise<string> => {
    if (response.ok) return readText(response);
    throw new CalDavError(
      response.status === 404 ? "notFound" : "malformed",
      `The CalDAV server refused ${what} (HTTP ${response.status}).`,
      response.status,
    );
  };

  const discover = async (): Promise<{ calendars: CalDavCalendar[]; principal?: string }> => {
    const principalResponse = await request(base, "PROPFIND", PRINCIPAL_PROPFIND_BODY, {
      depth: "0",
    });
    const principalXml = await expectOk(principalResponse, "calendar discovery");
    const principalRaw = principalHref(principalXml);
    const principal = principalRaw ? resolveCalDavHref(base, principalRaw) : base;
    let home = base;
    const homeResponse = await request(principal, "PROPFIND", HOME_PROPFIND_BODY, { depth: "0" });
    const homeXml = await expectOk(homeResponse, "the calendar home");
    const homeRaw = calendarHomeHref(homeXml);
    if (homeRaw) home = resolveCalDavHref(base, homeRaw);
    const listResponse = await request(home, "PROPFIND", CALENDAR_PROPFIND_BODY, { depth: "1" });
    const entries = parseMultiStatus(await expectOk(listResponse, "the calendar list"));
    if (entries.some((entry) => entry.status < 200 || entry.status >= 300 || !entry.resourceTypeReadable))
      throw new CalDavError("malformed", "Calendar discovery was incomplete; cached calendars were kept.");
    const calendars: CalDavCalendar[] = [];
    for (const entry of entries) {
      if (entry.status < 200 || entry.status >= 300) continue;
      const href = resolveCalDavHref(base, entry.href);
      if (href.href === home.href) continue;
      if (!entry.resourceTypes.includes("calendar")) continue;
      if (entry.componentTypes.length > 0 && !entry.componentTypes.includes("VEVENT")) continue;
      calendars.push({
        href: href.href,
        name:
          entry.displayName?.trim() ||
          decodeURIComponent(href.pathname.split("/").filter(Boolean).at(-1) ?? "Calendar"),
        ...(entry.ctag ? { ctag: entry.ctag } : {}),
        ...(entry.syncToken ? { syncToken: entry.syncToken } : {}),
        componentTypes: entry.componentTypes.length > 0 ? entry.componentTypes : ["VEVENT"],
      });
    }
    return { calendars, ...(principal.href !== base.href ? { principal: principal.href } : {}) };
  };

  const listEvents = async (calendarHref: string): Promise<CalDavEventList> => {
    const calendarUrl = resolveCalDavHref(base, calendarHref);
    const response = await request(calendarUrl, "REPORT", CALENDAR_QUERY_BODY, { depth: "1" });
    const entries = parseMultiStatus(await expectOk(response, "the calendar events"));
    const events: CalDavRemoteEvent[] = [];
    const failures: Array<{ href: string; status: number }> = [];
    for (const entry of entries) {
      if (entry.status === 404 && !entry.hasPropertyStatuses) continue;
      if (entry.status < 200 || entry.status >= 300) {
        failures.push({ href: entry.href, status: entry.status });
        continue;
      }
      events.push(eventFromEntry(base, entry));
    }
    return { events, failures };
  };

  const getEvent = async (href: string): Promise<{ raw: string; etag: string }> => {
    const url = resolveCalDavHref(base, href);
    const response = await request(url, "GET");
    const raw = await expectOk(response, "the event");
    const etag = response.headers.get("etag");
    if (!isStrongDavEtag(etag)) throw new CalDavError("malformed", "The server returned an event without an ETag.");
    parseICalendarEvent(raw, url.pathname);
    return { raw, etag };
  };

  const putEvent = async (
    href: string,
    raw: string,
    precondition: { etag: string } | { create: true },
  ): Promise<CalDavWriteResult> => {
    if ("etag" in precondition && !isStrongDavEtag(precondition.etag))
      throw new CalDavError("invalid", "A strong ETag is required to update an event.");
    const url = resolveCalDavHref(base, href);
    const response = await request(url, "PUT", raw, {
      "content-type": "text/calendar; charset=utf-8",
      ...("etag" in precondition ? { "if-match": precondition.etag } : { "if-none-match": "*" }),
    });
    if (response.status === 409 || response.status === 412)
      return {
        status: response.status,
        etag: null,
        body: await readText(response).catch(() => ""),
      };
    if (response.status !== 201 && response.status !== 204 && !response.ok) {
      throw new CalDavError(
        response.status === 404 ? "notFound" : "malformed",
        `The CalDAV server refused the event write (HTTP ${response.status}).`,
        response.status,
      );
    }
    const header = response.headers.get("etag");
    if (isStrongDavEtag(header)) return { status: response.status, etag: header };
    // RFC 4791 expects an ETag on a successful PUT, but some servers omit it. One follow-up GET is
    // part of this write, not a retry of it.
    const stored = await getEvent(url.href);
    return { status: response.status, etag: stored.etag };
  };

  const deleteEvent = async (href: string, etag: string): Promise<CalDavWriteResult> => {
    const url = resolveCalDavHref(base, href);
    if (!isStrongDavEtag(etag)) throw new CalDavError("invalid", "A strong ETag is required to delete an event.");
    const response = await request(url, "DELETE", undefined, { "if-match": etag });
    if (response.status === 409 || response.status === 412)
      return {
        status: response.status,
        etag: null,
        body: await readText(response).catch(() => ""),
      };
    if (!response.ok && response.status !== 404) {
      throw new CalDavError(
        response.status === 404 ? "notFound" : "malformed",
        `The CalDAV server refused the event delete (HTTP ${response.status}).`,
        response.status,
      );
    }
    return { status: response.status, etag: null };
  };

  return { discover, listEvents, getEvent, putEvent, deleteEvent };
}

function eventFromEntry(base: URL, entry: CalDavMultiStatusEntry): CalDavRemoteEvent {
  const href = resolveCalDavHref(base, entry.href);
  if (!isStrongDavEtag(entry.etag) || !entry.calendarData)
    throw new CalDavError(
      "malformed",
      `The server returned the event ${href.pathname} without an ETag or calendar data.`,
    );
  return {
    href: href.href,
    etag: entry.etag,
    raw: entry.calendarData,
    parsed: parseICalendarEvent(entry.calendarData, href.pathname),
  };
}
