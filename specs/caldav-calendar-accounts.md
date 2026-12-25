# CalDAV calendar accounts (row 3239)

## Scope

Row 3239: **CalDAV calendar account sync with pull/push and ETags**. Add optional,
user-configured CalDAV accounts; read their calendars and events; write changes back with
`If-Match` ETag conflict handling; and reconcile remote additions and deletions.

This is separate from the native macOS calendar read (`specs/meetings.md`, rows 966 and 1463):
that path reads calendars macOS already owns through EventKit. A CalDAV account here owns its own
endpoint, user name and password, its own Host-side cache and its own explicit sync.

CardDAV contacts have a separate account owner (`specs/carddav-contacts.md`). Only stateless public
DAV transport and XML utilities are shared; CalDAV never shares an account store, secret key or
cache with CardDAV, native Apple calendars, or a remote workspace.

## Ownership

```text
Settings → Connectors → CalDAV calendars
        │  useCalDav → ICalDavService (runtime-validated commands)
        ▼
window Local Host: CalDAV service
        ├── accounts file        <data root>/caldav/accounts.json        (0600, atomic, file lock)
        ├── per-account cache    <data root>/caldav/cache/<accountId>.json (0600, atomic, file lock)
        └── secret               credential file key `caldav:<accountId>` (OS-backed, fail closed)
```

- The **Local Host** owns every account record, cache entry, secret and CalDAV request. Main owns
  no CalDAV state. A remote workspace never receives a CalDAV account or secret; the service is
  local-only.
- The renderer reads state and sends user actions through `ICalDavService.run`. The command schema
  is validated again in the Host before any file or network access.
- No account is created, contacted or synced at startup. Creating the service performs no I/O.
  `getState` reads local files only. Only a user `sync`, write or resolve command contacts a server.
- There are no timers, background sync, webhooks or hidden retries. A failed request fails that
  command; the user may run it again.

## Command ordering and transport boundary

The Local Host serializes CalDAV commands. A sync, write or account removal finishes before the
next command reads its account/cache snapshot; stale async results cannot overwrite a later
command. There is no replay queue, timer, lease transfer or remote delivery path. Explicit user
commands are the sole admission path. A repeated sync is idempotent; creates use a new UID and a
server precondition, and writes are never automatically replayed.

`@orvlet/shared/dav-transport` owns only stateless URL/origin validation, manual redirect refusal,
request cancellation and incremental response-byte bounds. `@orvlet/shared/dav-xml` validates a
bounded XML document with namespace resolution and successful DAV propstat projection. Neither
utility owns credentials, state or retries. Unknown namespaces, malformed/truncated XML, DTDs,
weak entity tags and failed properties cannot authorize writes or prove remote deletion.

Partial calendar discovery preserves the whole previous snapshot. A complete empty discovery
removes remote calendars/events but retains unresolved local conflicts. Changing an existing
account's URL or user is refused; the user adds a distinct account, preserving the old cache.
A delete conflict resolved with Keep mine performs conditional DELETE, never PUT. Oversized or
nonregular local store files fail closed and are preserved.

Protocol authority: [RFC 4791](https://www.rfc-editor.org/rfc/rfc4791),
[RFC 4918](https://www.rfc-editor.org/rfc/rfc4918), and the checked-out Fetch/package contracts.
No new dependency or startup service is introduced.

## Accounts

An account is `{ id, label, url, username, createdAt, identity? }`:

- `id` is `cal-` and 12 lowercase hexadecimal characters.
- `label` is 1–60 user-chosen characters.
- `url` is the CalDAV collection or principal URL. It must be `https://`, or `http://` on this Mac
  or a private network address (the same rule as Remote Files and account connectors). A URL with
  a user name, password or fragment is refused.
- `username` is the Basic-auth user name (at most 320 characters; no control characters). Basic
  authentication is sent only over the validated account origin.
- `identity`, when present, is what the server itself reported (for example a principal display
  name). It is never typed by the user.

The password is stored once, when the user saves the account, in the Host's OS-backed credential
file as `{"password":"…"}` under `caldav:<accountId>`. Encryption failures fail the save closed.
The password is never returned to the renderer, written to the accounts file, logged, included in
an error or put in a tool result.

## Reading

UTC timestamps, DATE values, floating local times and IANA TZID wall times are parsed distinctly.
Invalid dates, nonexistent wall times and unsupported timezone identifiers fail that calendar read
without deleting its cache. Unknown custom VTIMEZONE definitions are retained in raw data but are
not interpreted as UTC. Date-only display uses UTC to preserve the source calendar date.

A user `sync` command:

1. Reads the account and its secret.
2. Discovers the current user principal and the calendar home with `PROPFIND`
   (`current-user-principal`, `calendar-home-set`).
3. Lists the calendar home with `PROPFIND` Depth 1, reading `resourcetype`, `displayname`,
   `supported-calendar-component-set`, `getctag` and `sync-token`.
4. Lists events per calendar with `REPORT calendar-query`, requesting `getetag` and
   `calendar-data` for `VEVENT`.
5. Stores calendars, events, ETags, CTags and the raw iCalendar body in the per-account cache, and
   returns views without raw bodies.

Calendars that do not support `VEVENT` are not synced. Event fields parsed for display are UID,
summary, description, location, start, end, all-day flag, status and sequence. The raw iCalendar
body is retained so writes and conflict resolution never discard unknown properties (for example
`RRULE`, `VALARM` or organizer fields).

## Reconciliation

- A remote event href that is new in a successful report is added.
- A known href whose ETag changed is replaced.
- A known href absent from a successful report is removed (a remote deletion).
- A calendar absent from a successful discovery is removed with its events.
- A failed calendar report or a failed discovery never deletes cached events for the calendars it
  covers. The error is reported per calendar and the successful calendars are still applied.
- An active conflict keeps both sides; a later remote change updates the conflict's remote copy
  instead of overwriting the local copy.

## Writes and ETag conflicts

Writes are explicit user actions; they are never scheduled or retried. In this version they are
Settings actions on the Local Host, not agent tools: no CalDAV write is offered to the model, so the
existing `AccountWrite` approval card is not involved and no approval policy is bypassed. A later
agent-facing CalDAV write must route through that existing approval path before it is offered; that
integration is not exposed by this Settings feature. The retained row criterion does not require
an agent-facing calendar tool.

- **Create** generates a new `VEVENT` with a new UID and `DTSTAMP`, then `PUT`s it to
  `<calendar>/<uid>.ics` with `If-None-Match: *`. A `412` means the href already exists; the local
  draft is kept as a conflict with the server copy.
- **Update** modifies the cached raw iCalendar body in place (summary, description, location,
  start, end), advances `SEQUENCE` and `DTSTAMP`, then `PUT`s with `If-Match: <cached ETag>`.
- **Delete** sends `DELETE` with `If-Match: <cached ETag>`.
- A write answered `409` or `412` is a conflict. The service keeps the complete local iCalendar
  body and, with one follow-up `GET` (not a retry of the write), the complete remote body and
  current ETag. It never overwrites the remote copy. A conflict view names both sides and their
  times.
- While a conflict is unresolved, the Host refuses ordinary update and delete commands for that
  event before credential lookup or network access. Repeated Save preserves the original local
  draft and the remote copy; only an explicit resolution command can resolve the conflict.
- **Resolve keep local** re-sends the local body with the remote ETag. If the remote changed again,
  the conflict is refreshed and both sides remain.
- **Resolve keep remote** discards only the local draft and adopts the remote body/ETag.
- A conflict is never resolved or discarded by sync.

## Transport and URL safety

- Only `https:` is accepted, except `http:` on loopback or a private network address. A remote
  plain-HTTP endpoint is refused before a socket is opened.
- The client sends Basic authentication only over the validated account origin. Server-provided
  hrefs must resolve to the same origin as the account URL; otherwise the response is refused as
  malformed.
- Redirects are never followed (`redirect: "manual"`); any `3xx` fails the command. There is no
  retry, no proxy discovery and no hidden request.
- Each request has a 20-second timeout and a response body cap of 8 MiB. XML is parsed only after
  those bounds. A missing required field, a non-XML answer or a bad status is `malformed`.
- Work offline refuses every network command before a request. The Host passes the existing
  offline setting into the service.
- Errors are redacted: the password, the Basic authorization value and any value from the stored
  secret never appear in a message, log line, state or result.

## Failure semantics

`run` answers `{ ok: false, code, message }` and leaves cached data unchanged for that action:

- `auth`: HTTP 401 or 403 from the account origin.
- `network`: the server could not be reached or the request timed out.
- `redirect`: a `3xx` answer.
- `invalid`: the account URL, label, user name, event draft or target href is not allowed.
- `notFound`: the event or calendar is gone.
- `conflict`: a write was refused by the server's precondition; both sides are retained.
- `malformed`: XML, multistatus, event data or a required ETag could not be parsed.
- `offline`: Work offline is on.
- `unavailable`: the account or service is not available in this app.

## Settings surface

Settings → Connectors → **CalDAV calendars** lists accounts with label, URL, identity, last sync,
calendars, upcoming events and conflicts. **Add account** collects label, URL, user name and
password; saving makes no request. **Sync now** is the only pull action. **Remove** asks first and
deletes the account, its cache and its secret. Event create, edit and delete are explicit buttons;
a conflict shows both copies with **Keep mine** and **Keep server**.

## Verification

`packages/services/test/caldav.row3239.test.ts` drives the service against
`tests/support/testCalDavServer.ts`, a local scripted CalDAV/WebDAV HTTP server (no real account).
It covers: no request on save or state read; discovery/read; create/update/delete with ETags;
`If-Match` conflict preserving both local and remote bodies; conflict resolution; remote additions
and deletions; partial calendar failure keeping prior data; redirect refusal; plain-HTTP refusal;
authentication failure with no secret in errors or logs; and offline refusal.

Real-account acceptance remains an owner step; a loopback fixture does not prove any particular
vendor server. The receipt records the exact commands run and this limit.

## Reviewed DAV correction invariants

Settings edits send only changed temporal fields. A title-only edit preserves raw DTSTART, DTEND
and DURATION, including DATE, floating and TZID forms. Intentional time edits retain the source
DATE/floating/TZID representation, so a recurring IANA-zone master keeps its wall time across DST.
Replacing an end removes DURATION; decoding rejects simultaneous DTEND and DURATION. Changing
the all-day type converts both endpoints together. Detached occurrences remain unchanged.

DAV property statuses remain attached to their exact namespace/name. Calendar discovery requires
a successful DAV:resourcetype on every response before treating a non-calendar or absent calendar
as deletion. A displayname success cannot hide a resourcetype failure; incomplete classification
keeps the entire prior calendar/event snapshot.

Keep mine with no known remote ETag performs one GET. Only a confirmed 404 permits conditional
creation with If-None-Match: * for an update/create conflict, or resolves an already absent delete
without a write. A racing recreation that answers 412 keeps the conflict and both copies. Other
GET errors preserve the conflict and never authorize creation. No write is automatically retried.

These invariants follow RFC 5545 sections 3.3.4, 3.3.5 and 3.6.1, and RFC 4918 section 14.22.

Temporal lookup, DTEND/DURATION validation and event property replacement apply only to the
VEVENT's own properties. Nested components, including repeating VALARM durations and alarm
text, remain intact during reads, title-only edits and intentional endpoint edits. A VEVENT
with both its own DTEND and DURATION remains invalid.
