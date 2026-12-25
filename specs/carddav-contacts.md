# CardDAV contact accounts

Row 3240. Adds the user's own CardDAV contact accounts, VCF and CSV import/export, and contact
search/update through the existing account-connector approval path. This is a separate account kind
from mail: a mail account's address books are never read, changed or used as a contact source, and
the macOS Apple Contacts connector (`specs/apple-connectors.md`) is a different, read-only surface.
CalDAV calendars use their separate account/cache/secret owner; only stateless public DAV transport and XML validation are shared.

## Protocol basis

The client follows the checked protocol documents, not a vendor extension:

- **CardDAV** — RFC 6352: address book collections advertise the `urn:ietf:params:xml:ns:carddav`
  `addressbook` resource type; discovery uses `DAV:current-user-principal` and
  `CARDDAV:addressbook-home-set`; reads use the `addressbook-query` REPORT with
  `DAV:getetag` and `CARDDAV:address-data`; writes are `PUT` with `If-None-Match: *` (create) or
  `If-Match: <etag>` (update); a changed ETag answers `412 Precondition Failed` and is a conflict,
  not a retry.
- **WebDAV** — RFC 4918: `PROPFIND`, `Depth`, XML multistatus, `GET`, `PUT`, ETags, Basic
  authentication over TLS.
- **vCard** — RFC 6350 (vCard 4.0 output), with vCard 3.0 input accepted: CRLF lines, folding at 75
  octets, UTF-8, backslash escapes, structured `N`/`ORG` and repeated `EMAIL`/`TEL` properties.
- **CSV** — RFC 4180: comma delimiter, doubled quotes, quoted commas and line breaks, UTF-8.

No protocol field, endpoint, vendor account or OAuth service is invented. The server URL is supplied
by the user. HTTP is accepted only for loopback and private-network hosts, the same rule as Remote
Files (`specs/remote-files.md`).

## Account ownership

```text
Settings (renderer) ── IAccountConnectorsService ──┐
agent (AccountRead / AccountWrite) ────────────────┤
                                                   ▼
              window's Local Host: accounts file, OS-backed credential file,
              CardDAV client and import/export previews (packages/server/src/account-connectors)
```

- A contact account is an ordinary account-connector record with `kind: "carddav"` in
  `{data root}/account-connectors/accounts.json`. The existing account file lock, atomic write and
  unreadable-file handling remain the only owner of the record. There is no second contact-account
  store.
- Settings are non-secret: `url` (the server root or the exact address book collection),
  `username`, and optional `addressBookUrl` (the exact collection when the root serves several
  address books). A supplied `addressBookUrl` must have the same origin as `url`, so credentials
  cannot be sent to a second host.
- The password is stored only in the Host's OS-backed credential file under the existing
  `account-connector:<accountId>` key, shape `{ password }`. Without OS-backed encryption no
  account or password is saved (fail closed). The renderer never reads it back, and it never appears
  in logs, errors, tool results, exports or the account file.
- The service does not contact a server on save or on `getState`. Only **Check**, an agent read or
  write, or an explicit import/export contacts the account's configured origin.
- Several windows' Hosts share the account file and credential file under their existing locks. No
  contact data is persisted locally; remote address data is the only source of truth. Nothing polls,
  subscribes or synchronizes in the background.

## Discovery

`url` may be the address book collection itself or a server/principal collection:

1. `PROPFIND Depth: 0` on `url`; if its `resourcetype` contains `CARDDAV:addressbook`, that is the
   address book.
2. Otherwise read `DAV:current-user-principal` from the same answer, then
   `PROPFIND Depth: 0` on the principal for `CARDDAV:addressbook-home-set`.
3. `PROPFIND Depth: 1` on the home set and collect direct children whose `resourcetype` contains
   `addressbook`.
4. Exactly one address book is used automatically. Several produce a `resource` failure that lists
   their display names and URLs; the user then sets `addressBookUrl` in Settings. None is a
   `resource` failure naming the missing CardDAV advertisement. Redirects are never followed.

`Check` records the service-reported identity (`<display name> at <host>`) on success. Discovery
results are held only in the client instance for the duration of one operation.

## Search and update (agent)

The account summary offered to a task is built by the same Host service that answers the call:
`contact_search` (read) and `contact_update` (write), resource `contacts`, address-book name in the
summary. A mail, Slack, Google or other account never advertises these operations.

### `contact_search` (read)

Input: `query?` (1–200 characters, matched case-insensitively in name, organization, title, email
and phone), `limit?` (1–100, default 50). The Host fetches the address book through an
`addressbook-query` REPORT, parses valid vCards, filters locally for portability, sorts by formatted
name and returns at most `limit`:

```text
{ operation: "contact_search", addressBook, contacts: [{
    id, uid, etag, name, organization?, title?,
    emails: [{ value, type? }], phones: [{ value, type? }]
}], truncated, skipped }
```

`id` is the address object's CardDAV href resolved on that origin; `etag` is its strong entity tag.
`skipped` counts address objects the Host could not parse; their content is never shown.

`AccountRead` keeps its existing approval rules. A project allow rule for this account's `contacts`
resource covers `contact_search`; Full access still asks unless that rule exists. The result is
untrusted data and is wrapped as such.

### `contact_update` (write)

Input: `id` (the href from a search), `expectedEtag` (the ETag from that search), `name`
(1–500), optional `organization` (≤ 500), `title` (≤ 500), `note` (≤ 4,000), `emails` (0–20),
`phones` (0–20). The Host:

1. Re-resolves `id` against the discovered collection and refuses any origin or path outside it.
2. Rebuilds the vCard: `UID` and `VERSION` are preserved, `FN`, `N`, `ORG`, `TITLE`, `EMAIL`,
   `TEL`, `NOTE` and `REV` are replaced; every other property in the existing resource is preserved
   in place. Values are escaped and lines folded by RFC 6350.
3. Sends one `PUT` with `If-Match: <expectedEtag>` and `Content-Type: text/vcard; charset=utf-8`.
4. `412` or `409` is a `conflict` failure: the server changed or already holds that UID, nothing is
   overwritten, and Orvlet does not retry or force the write. `401` is `auth`, `403` `scope`,
   `404` `notFound`; a network failure is reported as `network`.

`AccountWrite` keeps its existing rules: it asks every time in every mode, Full access and Plan
included, offers no "always", and shows the contact name, address book and the complete new field
values. A denied call writes nothing.

## VCF and CSV import/export (Settings)

Import and export are explicit Settings actions, not agent tools and not background synchronization.
The file is chosen with the native open panel (`IPlatformService.selectFile`), read through the
Local Host file service, and saved with the native save panel (`IPlatformService.saveFile`).

### Preview, then approve, then write

- `previewContactImport` takes the account, `format` (`vcf` or `csv`), the file text (≤ 8 MiB,
  ≤ 5,000 contacts) and an optional file name. It parses the file, resolves the address book and
  performs one bounded read of its current address data. It **writes nothing**. The answer is a
  preview: `importId`, counts `create`/`update`/`unchanged`, up to 20 sample names and actions,
  warnings (for example ignored columns), and the total.
- Account edits or removal invalidate pending previews. Offline admission finishes before a preview is synchronously consumed, so simultaneous confirmation applies it once. A report with failed resources or skipped contacts refuses import planning, preserving remote data.
- The preview is held only in the Host's memory, bound to that account, expires after ten minutes,
  and at most four exist. A Host restart, a different account, an expired preview or an unknown id
  refuses the apply with `notFound`; the user previews the file again.
- `applyContactImport` requires the exact `importId`, the account id and `confirm: true`. It deletes
  the preview before the first write, so one preview writes at most once. It sends at most one
  request per contact; nothing is retried.
- **Matching and idempotence.** A contact matches an existing resource by `UID` first, then by an
  identical normalized field set, then by normalized `name` plus first email. A vCard without `UID`
  (and every CSV row) receives a deterministic UID derived from its normalized fields, so importing
  the same file twice updates or leaves the same resources instead of creating duplicates. Equal
  fields are `unchanged` and send no request.
- **Conflicts.** An update uses the ETag read at preview time. If the resource changed meanwhile the
  `412`/`409` is reported as a conflict for that contact and the remote content is left untouched;
  other independent contacts may still finish. `auth`, `scope`, `offline`, `network` and malformed
  answers stop the run immediately and report what was already written. No retry is attempted.
- The Settings confirmation shows the account, address book, format, counts and sample names before
  the **Import** button becomes available. There is no automatic import.

### Parsing rules

- **VCF:** multiple cards per file; CRLF or LF input; folded lines unfolded before parsing;
  escaped `\\`, `\,`, `\;`, `\n`; quoted parameters; UTF-8; repeated `EMAIL`/`TEL`; structured
  `N` and `ORG`; `FN` is required by vCard 4.0 but a card without it is accepted when `N` can form a
  name. A malformed card, a card without a name, or two cards with the same UID in
  one file refuses the whole import with the card number; nothing is written.
- **CSV:** RFC 4180 quoting; a header row with case-insensitive `name`/`fn`, `organization`/`org`,
  `title`, `email`/`emails`, `phone`/`phones`/`tel`, `note`, `uid` columns. Unknown columns are
  ignored and counted as a warning. Multiple emails or phones in one cell are separated by `;`.
  A row with no name and no email/phone is refused. A row with only a name is accepted. Over-limit fields or repeated values refuse the file rather than silently truncating user data.
- Imported text is data only. No cell, vCard value, URL, formula or note is executed, evaluated,
  interpreted as a formula, or turned into a request. A leading `=`, `+`, `-` or `@` remains a
  literal string.

### Export

`exportContacts` takes the account and `vcf` or `csv`, performs one bounded read, and returns UTF-8
text with a suggested file name; the renderer saves it only where the user chooses. VCF output is
vCard 4.0 with CRLF and folded lines. CSV output follows RFC 4180 and prefixes a cell that begins
with `=`, `+`, `-`, `@`, tab or carriage return with `'`, so opening the file in a spreadsheet cannot
execute a formula. Export performs no write to the server.

## Failure semantics and limits

- `auth` — HTTP 401 (or an invalid saved credential); Settings shows "Rejected: update the password".
- `scope` — HTTP 403.
- `conflict` — HTTP 409/412 on a write, or a UID already used by another resource. Nothing is
  overwritten.
- `notFound` — HTTP 404, an unknown href, or a preview that expired or was already applied.
- `malformed` — invalid XML, a non-multistatus answer, a malformed vCard/CSV, or a body over the
  bound. Nothing from the unusable answer is shown as a contact.
- `resource` — no address book, several address books without `addressBookUrl`, an href outside the
  configured collection, or an over-limit file/contact.
- `offline` — Work offline is on; no request leaves the Mac.
- `network` — a connection or timeout failure, a redirect, or any other HTTP status.
- `invalid` — a schema, origin, path or input problem.
- Bounds: 30 s per call, 8 MiB per response and per import/export file, 5,000 contacts per import,
  100 search results, 20 email and 20 phone values, 256 KiB per address object. No credentials or
  contact data are logged, and no response is retried.

## Migration

No migration is needed. Existing account files contain no `carddav` kind, so they load unchanged.
Removing an account deletes its credential record through the existing account path. Delete All Data
removes the account file and credential file with the rest of the data root. Mail account settings,
Apple Contacts permissions, CalDAV sources and unrelated provider credentials are untouched.

## Verification

- `tests/carddav-contacts.row3240.test.ts` runs the Local Host service against a scripted loopback
  CardDAV server: discovery, search, update, ETag conflict, VCF/CSV import preview, explicit apply,
  idempotent re-import, formula-as-text, export quoting, offline refusal and credential redaction.
- `packages/ui/test/permissionAccountConnector.test.ts` covers the contact approval presentation.
- A real CardDAV account (for example a self-hosted Nextcloud address book) is an owner step and is
  not claimed by the tests; the parent owns consented real-account and desktop acceptance.

Settings commands are serialized by the account owner, including preview, confirmation, save and
removal. A configuration change cannot overtake an in-flight preview or import; a pending apply
sees invalidation before it can write. Agent execution retains the existing runtime approval path.

## DAV boundary and implementation evidence

Transport and namespace-aware XML validation use `@orvlet/shared/dav-transport` and
`@orvlet/shared/dav-xml`. Each operation supplies its own signal and credentials. Incremental
response bounds apply to chunked responses; redirects and cross-origin, credential-bearing or
fragment-bearing hrefs are refused. Conditional updates require a quoted strong ETag, never `*`
or a weak tag. Import/export remains a separate explicit Settings command; remote accounts,
workspace identity, AccountWrite approval ordering and native Apple Contacts are unchanged.

The candidate receipt is `docs/parity-workstreams/receipts/sol-completion-20261106/dav-integration.md`.
It records current synthetic checks and parent-owned real-account/desktop gates.

## Reviewed DAV correction invariants

Discovery and reports retain parsed XML elements with their exact namespace and local name.
Only CARDDAV:addressbook inside DAV:resourcetype classifies an address book; only
CARDDAV:addressbook-home-set, CARDDAV:address-data and DAV:getetag supply those properties.
Same-name elements in another namespace cannot supply protocol values or trigger a fallback GET.
Property-specific WebDAV statuses survive parsing; failed required properties fail closed.

VCF and CSV exports refuse any list with skipped address objects before producing export content
or opening a save operation. One readable object plus one skipped object is an incomplete export,
not a successful one-contact export. The error explicitly reports the omission count. Ownership,
credential storage, command serialization and AccountWrite approval admission stay unchanged.

Authority: RFC 6352 sections 5.2, 10.1 and 10.4; RFC 4918 section 14.22.
