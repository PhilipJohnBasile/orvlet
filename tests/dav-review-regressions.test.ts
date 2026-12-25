import assert from "node:assert/strict";
import test from "node:test";
import { updateICalendarEvent, parseICalendarEvent } from "../packages/services/src/caldav/icalendar.ts";
import { CardDavClient } from "../packages/server/src/account-connectors/carddavClient.ts";
import { davResponses } from "../packages/shared/src/dav-xml.ts";

const body = (temporal: string) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:review@example.test\r\n${temporal}\r\nRRULE:FREQ=WEEKLY\r\nSUMMARY:Original\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
const now = Date.UTC(2026, 10, 6);

test("DATE, floating, TZID and DURATION survive title-only edits", () => {
  for (const temporal of ["DTSTART;VALUE=DATE:20260302\r\nDTEND;VALUE=DATE:20260303", "DTSTART:20260302T090000\r\nDURATION:PT1H", "DTSTART;TZID=America/New_York:20260302T090000\r\nDTEND;TZID=America/New_York:20260302T100000"]) {
    const updated = updateICalendarEvent(body(temporal), { summary: "Renamed" }, now).raw;
    assert.ok(updated.includes(temporal));
    assert.equal(parseICalendarEvent(updated, "fallback").summary, "Renamed");
  }
});

test("intentional NY recurring edit retains TZID and local hour across DST", () => {
  const updated = updateICalendarEvent(body("DTSTART;TZID=America/New_York:20260302T090000\r\nDTEND;TZID=America/New_York:20260302T100000"), { start: Date.UTC(2026, 2, 2, 15), end: Date.UTC(2026, 2, 2, 16) }, now).raw;
  assert.match(updated, /DTSTART;TZID=America\/New_York:20260302T100000/u);
  assert.match(updated, /DTEND;TZID=America\/New_York:20260302T110000/u);
  assert.match(updated, /RRULE:FREQ=WEEKLY/u);
  const next = updated.replaceAll("20260302", "20260309");
  assert.equal(parseICalendarEvent(next, "fallback").start, Date.UTC(2026, 2, 9, 14));
});

test("intentional DATE and floating edits retain representation; explicit end removes duration", () => {
  const day = updateICalendarEvent(body("DTSTART;VALUE=DATE:20260302\r\nDTEND;VALUE=DATE:20260303"), { start: Date.UTC(2026, 2, 3), end: Date.UTC(2026, 2, 4) }, now).raw;
  assert.match(day, /DTSTART;VALUE=DATE:20260303/u);
  const floating = updateICalendarEvent(body("DTSTART:20260302T090000\r\nDURATION:PT1H"), { end: Date.UTC(2026, 2, 2, 16) }, now).raw;
  assert.doesNotMatch(floating, /DURATION:/u);
  assert.match(floating, /DTEND:\d{8}T\d{6}\r\n/u);
  assert.doesNotThrow(() => parseICalendarEvent(floating, "fallback"));
});

test("decoder rejects simultaneous DTEND and DURATION", () => {
  assert.throws(() => parseICalendarEvent(body("DTSTART:20260302T090000Z\r\nDTEND:20260302T100000Z\r\nDURATION:PT1H"), "fallback"), /DTEND|DURATION/u);
});

test("DAV responses retain property-specific status", () => {
  const xml = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/book/</d:href><d:propstat><d:prop><d:displayname>Book</d:displayname></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 403 Forbidden</d:status></d:propstat></d:response></d:multistatus>`;
  const response = davResponses(xml)[0]!;
  assert.deepEqual((response as unknown as { propertyStatuses: unknown }).propertyStatuses, [
    { name: "displayname", namespace: "DAV:", status: 200 }, { name: "resourcetype", namespace: "DAV:", status: 403 },
  ]);
});

const esc = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
const multi = (props: string, href = "/book/") => `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav" xmlns:x="urn:wrong"><d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
const card = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:valid\r\nFN:Readable\r\nEMAIL:readable@example.test\r\nEND:VCARD\r\n";
for (const wrong of ["addressbook", "address-data", "getetag", "addressbook-home-set", "href"] as const) {
  test(`CardDAV refuses wrong namespace ${wrong}`, async () => {
    const requests: string[] = [];
    const client = new CardDavClient({ baseUrl: "https://dav.example.test/book/", username: "fixture", password: "fixture", signal: AbortSignal.timeout(1000), fetch: async (_input, init) => {
      requests.push(init?.method ?? "GET");
      if (init?.method === "PROPFIND") return new Response(multi(wrong === "addressbook-home-set" || wrong === "href"
        ? `<d:resourcetype><d:collection/></d:resourcetype><${wrong === "href" ? "c" : "d"}:addressbook-home-set><${wrong === "href" ? "c" : "d"}:href>/book/</${wrong === "href" ? "c" : "d"}:href></${wrong === "href" ? "c" : "d"}:addressbook-home-set>`
        : `<d:resourcetype><d:collection/><${wrong === "addressbook" ? "d" : "c"}:addressbook/></d:resourcetype>`), { status: 207 });
      if (init?.method === "GET") return new Response(card, { status: 200 });
      return new Response(multi(`<${wrong === "getetag" ? "c" : "d"}:getetag>"1"</${wrong === "getetag" ? "c" : "d"}:getetag><${wrong === "address-data" ? "d" : "c"}:address-data>${esc(card)}</${wrong === "address-data" ? "d" : "c"}:address-data>`, "/book/valid.vcf"), { status: 207 });
    } });
    if (wrong === "addressbook" || wrong === "addressbook-home-set" || wrong === "href") await assert.rejects(client.resolveAddressBook());
    else {
      const listed = await client.listContacts();
      assert.equal(listed.contacts.length, 0);
      assert.equal(listed.skipped, 1);
      assert.equal(requests.includes("GET"), false);
    }
  });
}
