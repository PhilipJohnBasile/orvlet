import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { davRequest, davUrl, readDavBody, isStrongDavEtag } from "../packages/shared/src/dav-transport.ts";
import { davResponses } from "../packages/shared/src/dav-xml.ts";

const xml = (body: string) => `<d:multistatus xmlns:d="DAV:">${body}</d:multistatus>`;

test("DAV XML rejects incomplete documents and uses only successful properties", () => {
  assert.throws(() => davResponses(xml("<d:response>")));
  assert.throws(() => davResponses('<!DOCTYPE x [<!ENTITY x "secret">]>' + xml("")));
  assert.throws(() => davResponses('<d:multistatus xmlns:d="untrusted:"/>'));
  const entries = davResponses(xml('<d:response><d:href>/book/a</d:href><d:propstat><d:prop><d:getetag>"good"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop><d:getetag>"bad"</d:getetag></d:prop><d:status>HTTP/1.1 403 Forbidden</d:status></d:propstat></d:response>'));
  assert.deepEqual(entries[0]!.props.map((prop) => prop.text), ['"good"']);
});

test("DAV transport refuses unsafe URLs and weak/wildcard entity tags before requests", async () => {
  for (const value of ['http://example.com/', 'file:///tmp/x', 'https://u:p@example.com/', 'https://example.com/#fragment'])
    assert.throws(() => davUrl(value));
  assert.throws(() => davUrl('https://other.example/x', new URL('https://example.com/')));
  for (const value of ['*', 'W/"weak"', '"bad\n"', 'unquoted', '"one", "two"']) assert.equal(isStrongDavEtag(value), false);
  assert.equal(isStrongDavEtag('"version-1"'), true);
});

test("loopback DAV response caps cancel chunked bodies and redirects never reach a second target", async (t) => {
  let redirected = 0;
  const server = createServer((request, response) => {
    if (request.url === '/redirect') { response.writeHead(302, { location: '/secret' }); response.end(); }
    else if (request.url === '/secret') { redirected++; response.end('unexpected'); }
    else { response.writeHead(207); response.write('a'.repeat(64)); response.end('b'.repeat(64)); }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const base = davUrl(`http://127.0.0.1:${address.port}/`);
  const request = (path: string) => davRequest({ base, url: new URL(path, base).href,
    fetch, signal: AbortSignal.timeout(2_000), method: 'GET' });
  const body = await request('/large');
  await assert.rejects(readDavBody(body, 32), /malformed/u);
  await assert.rejects(request('/redirect'), /redirect/u);
  assert.equal(redirected, 0);
});

test("CalDAV interprets IANA wall times and refuses invalid dates without changing raw timezone data", async () => {
  const { parseICalendarEvent, updateICalendarEvent } = await import('../packages/services/src/caldav/icalendar.ts');
  const raw = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:timezone',
    'DTSTART;TZID=America/New_York:20261110T090000', 'DTEND;TZID=America/New_York:20261110T100000',
    'SUMMARY:Morning', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  assert.equal(parseICalendarEvent(raw, 'timezone').start, Date.UTC(2026, 10, 10, 14));
  const changed = updateICalendarEvent(raw, { summary: 'Renamed' }, Date.UTC(2026, 10, 6));
  assert.match(changed.raw, /DTSTART;TZID=America\/New_York:20261110T090000/u);
  assert.throws(() => parseICalendarEvent(raw.replaceAll('20261110', '20260230'), 'bad'));
  assert.throws(() => parseICalendarEvent(raw.replaceAll('America/New_York', 'Unsupported/Custom'), 'bad'));
});
