// A local scripted CalDAV/WebDAV server for tests (specs/caldav-calendar-accounts.md). It implements
// only the request shapes the Orvlet client uses: principal/home discovery, calendar listing,
// calendar-query, GET, PUT with If-Match/If-None-Match and DELETE with If-Match. No real account,
// no external network and nothing outside the fixture's memory.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface TestCalDavEvent {
  name: string;
  raw: string;
  etag: string;
}

export interface TestCalDavCalendar {
  href: string;
  name: string;
  etag?: string;
  events: Map<string, TestCalDavEvent>;
}

export interface TestCalDavServer {
  url: string;
  calendars: Map<string, TestCalDavCalendar>;
  requests: Array<{ method: string; path: string }>;
  /** Simulate another CalDAV client changing one event. */
  replaceEvent(calendarHref: string, name: string, raw: string): string;
  removeEvent(calendarHref: string, name: string): void;
  addEvent(calendarHref: string, name: string, raw: string): string;
  setReportFailure(calendarHref: string | null): void;
  setEventFailure(name: string | null): void;
  redirectNext(): void;
  setDiscoveryFailure(value: boolean): void;
  close(): Promise<void>;
}

function xml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

function response(href: string, body: string, status = "HTTP/1.1 200 OK"): string {
  return `<d:response><d:href>${xml(href)}</d:href><d:propstat><d:prop>${body}</d:prop><d:status>${status}</d:status></d:propstat></d:response>`;
}

function multistatus(responses: string[]): string {
  return `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${responses.join("")}</d:multistatus>`;
}

function calendarEntry(calendar: TestCalDavCalendar): string {
  return response(
    calendar.href,
    `<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>${xml(calendar.name)}</d:displayname><cs:getctag xmlns:cs="http://calendarserver.org/ns/">${xml(calendar.etag ?? '"c1"')}</cs:getctag><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>`,
  );
}

function eventResponse(calendarHref: string, event: TestCalDavEvent): string {
  return response(
    `${calendarHref}${encodeURIComponent(event.name)}`,
    `<d:getetag>${xml(event.etag)}</d:getetag><c:calendar-data>${xml(event.raw)}</c:calendar-data>`,
  );
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function etagMatches(header: string | undefined, current: string): boolean {
  return header === current || header === "*";
}

function calendarKey(href: string): string {
  try {
    return new URL(href).pathname;
  } catch {
    return href;
  }
}

export async function startTestCalDavServer(
  options: { username?: string; password?: string } = {},
): Promise<TestCalDavServer> {
  const username = options.username ?? "fixture";
  const password = options.password ?? "fixture-password-3239";
  const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  const calendars = new Map<string, TestCalDavCalendar>();
  const requests: Array<{ method: string; path: string }> = [];
  let reportFailure: string | null = null;
  let eventFailure: string | null = null;
  let redirectOnce = false;
  let discoveryFailure = false;
  let nextEtag = 1;
  const etag = () => `"${nextEtag++}"`;
  const calendar = (href: string, name: string): TestCalDavCalendar => {
    const entry = { href, name, events: new Map<string, TestCalDavEvent>() };
    calendars.set(href, entry);
    return entry;
  };
  const work = calendar("/calendars/user/work/", "Work");
  const home = calendar("/calendars/user/home/", "Home");

  const add = (target: TestCalDavCalendar, name: string, raw: string): string => {
    const value = etag();
    target.events.set(name, { name, raw, etag: value });
    return value;
  };
  add(
    work,
    "standup.ics",
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:standup@fixture\r\nDTSTART:20261110T090000Z\r\nDTEND:20261110T093000Z\r\nSUMMARY:Standup\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
  );
  add(
    home,
    "dinner.ics",
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:dinner@fixture\r\nDTSTART:20261111T190000Z\r\nDTEND:20261111T200000Z\r\nSUMMARY:Dinner\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
  );

  const server: Server = createServer(async (request: IncomingMessage, res: ServerResponse) => {
    const method = request.method ?? "GET";
    const path = (request.url ?? "/").split("?")[0]!;
    requests.push({ method, path });
    if (redirectOnce) {
      redirectOnce = false;
      res.writeHead(302, { location: "https://elsewhere.invalid/" });
      res.end();
      return;
    }
    if (request.headers.authorization !== authorization) {
      res.writeHead(401);
      res.end("auth");
      return;
    }
    const body = await readBody(request).catch(() => "");
    if (method === "PROPFIND" && path === "/calendars/user/") {
      res.writeHead(207, { "content-type": "application/xml" });
      res.end(
        multistatus([
          response("/calendars/user/", "<d:resourcetype><d:collection/></d:resourcetype>"),
          ...[...calendars.values()].map((calendar) => discoveryFailure && calendar.name === "Home"
            ? response(calendar.href, "", "HTTP/1.1 503 Unavailable") : calendarEntry(calendar)),
        ]),
      );
      return;
    }
    if (method === "PROPFIND" && path === "/principals/user/") {
      res.writeHead(207, { "content-type": "application/xml" });
      res.end(
        multistatus([
          response(
            "/principals/user/",
            "<c:calendar-home-set><d:href>/calendars/user/</d:href></c:calendar-home-set>",
          ),
        ]),
      );
      return;
    }
    if (method === "PROPFIND" && path === "/") {
      res.writeHead(207, { "content-type": "application/xml" });
      res.end(
        multistatus([
          response(
            "/",
            "<d:current-user-principal><d:href>/principals/user/</d:href></d:current-user-principal>",
          ),
        ]),
      );
      return;
    }
    const calendarMatch = /^\/calendars\/user\/([^/]+)\/$/u.exec(path);
    if (calendarMatch) {
      const current = calendars.get(path);
      if (!current) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (method === "REPORT") {
        if (reportFailure === path) {
          res.writeHead(500);
          res.end("report failed");
          return;
        }
        res.writeHead(207, { "content-type": "application/xml" });
        res.end(
          multistatus(
            [...current.events.values()].map((event) =>
              eventFailure === event.name
                ? `<d:response><d:href>${xml(`${current.href}${encodeURIComponent(event.name)}`)}</d:href><d:status>HTTP/1.1 500 Failed</d:status></d:response>`
                : eventResponse(current.href, event),
            ),
          ),
        );
        return;
      }
    }
    const eventMatch = /^\/calendars\/user\/([^/]+)\/([^/]+)$/u.exec(path);
    if (eventMatch) {
      const current = calendars.get(`/calendars/user/${eventMatch[1]}/`);
      const name = decodeURIComponent(eventMatch[2]!);
      if (!current) {
        res.writeHead(404);
        res.end();
        return;
      }
      const existing = current.events.get(name);
      if (method === "GET") {
        if (!existing) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { etag: existing.etag, "content-type": "text/calendar" });
        res.end(existing.raw);
        return;
      }
      if (method === "PUT") {
        const ifMatch = request.headers["if-match"] as string | undefined;
        const ifNoneMatch = request.headers["if-none-match"] as string | undefined;
        if (ifNoneMatch === "*" && existing) {
          res.writeHead(412);
          res.end("exists");
          return;
        }
        if (ifMatch && (!existing || !etagMatches(ifMatch, existing.etag))) {
          res.writeHead(412);
          res.end("precondition");
          return;
        }
        const value = etag();
        current.events.set(name, { name, raw: body, etag: value });
        res.writeHead(existing ? 204 : 201, { etag: value });
        res.end();
        return;
      }
      if (method === "DELETE") {
        if (!existing) {
          res.writeHead(404);
          res.end();
          return;
        }
        if (!etagMatches(request.headers["if-match"] as string | undefined, existing.etag)) {
          res.writeHead(412);
          res.end("precondition");
          return;
        }
        current.events.delete(name);
        res.writeHead(204);
        res.end();
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}/`,
    calendars,
    requests,
    replaceEvent(calendarHref, name, raw) {
      const target = calendars.get(calendarKey(calendarHref));
      assert.ok(target, `calendar ${calendarHref}`);
      const value = etag();
      target.events.set(name, { name, raw, etag: value });
      return value;
    },
    removeEvent(calendarHref, name) {
      calendars.get(calendarKey(calendarHref))?.events.delete(name);
    },
    addEvent(calendarHref, name, raw) {
      const target = calendars.get(calendarKey(calendarHref));
      assert.ok(target, `calendar ${calendarHref}`);
      return add(target, name, raw);
    },
    setReportFailure(href) {
      reportFailure = href;
    },
    setEventFailure(name) {
      eventFailure = name;
    },
    setDiscoveryFailure(value) { discoveryFailure = value; },
    redirectNext() {
      redirectOnce = true;
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
