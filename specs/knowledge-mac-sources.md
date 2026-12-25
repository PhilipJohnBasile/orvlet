# Permission-aware search across this Mac's sources

Parity row 1483 (`specs/openai-announcement-parity-2025-2026.md`, "Collaboration and live
documents"), re-scoped on 2026-10-17 from "Permission-aware cross-application knowledge search"
(which needed enrolled hosted work accounts and two-user permission tests) to a local-first form:
one knowledge search across the user's own sources on this Mac — files in knowledge collections
(`specs/knowledge-collections.md`) plus **Mac sources**: Apple Notes, the Mail inbox and Calendar,
read through the bundled Apple data helper with the grants the user already gave in Settings →
Connectors (`specs/apple-connectors.md`). Each Mac source is enrolled and revoked on its own;
results carry exact snippets and source dates; passages about one subject that state different
facts are reported as possibly conflicting evidence; and a revoked source's index is deleted and
its passages are never returned. Orvlet contacts no account, service or network for this.

## Ownership

```text
Settings → Knowledge → Mac sources ──IKnowledgeService (Local Host, single owner)──▶ enrolment file
   Enroll / Refresh / Remove                     │                                   per-source index
                                                 └─ refresh job ─▶ orvlet-apple-data mcp --connectors <kind>
KnowledgeSearch / Test search ──searchForAgent / search──▶ collections + enrolled Mac sources ─▶ ranked passages
```

- The knowledge service (`packages/services/src/knowledge/knowledgeMacSources.ts`, created by
  `createKnowledgeService`) owns enrolment, the snapshot indexes and refresh jobs. The renderer
  holds the last listing only (`KnowledgeMacSources.tsx`); change events are
  `onDidChangeCollections({ kind: "mac-sources" })`.
- The Host learns which connectors are on and where the helper is from its settings and the path
  Main handed it (`resolveAppleDataPreference`, the same gate as the agent's `apple_data` server):
  macOS, desktop Local Host (never a desktop-attached remote server), helper present and executable.
- The helper is the authorization boundary. The Host calls only its read-only MCP tools
  (`notes_search`/`notes_read`, `mail_search`/`mail_read`, `calendar_list_events`) through
  `createAppleDataMcpClient` (`packages/services/src/apple-connectors/appleDataMcpClient.ts`, also
  used by Mail automation triggers). The helper never shows a permission prompt; a missing macOS
  permission is its fixed manual-step error. Helper output is never logged.

## Enrolment and revocation

- `listMacSources`, `enrollMacSource`, `refreshMacSource`, `revokeMacSource` (`{ workspace, kind }`,
  `kind` = `notes`, `mail` or `calendar`). Requests from a remote project are refused ("Mac sources
  can be searched only from projects on this Mac."). Listing is allowed in read-only windows.
- **Enroll** requires the matching connector to be on in Settings → Connectors ("Turn on Notes in
  Settings → Connectors first; …") and starts one refresh. Mac sources are global to this Mac.
- `{dataBaseDir}/.orvlet/v2/knowledge/mac-sources-v1.json` (mode 0600, atomic, under a file lock):
  `{ schemaVersion: 1, generation, sources: [{ kind, enrolledAt, generation }] }`. Every enrol and
  revoke bumps `generation`.
- **Revoke** (Remove) aborts a running refresh, removes the enrolment (new generation), deletes
  `mac-sources/<kind>.json` and fires a change. Nothing in the Mac app is touched.
- **Connector off**: whenever the service reads Mac sources (listing, search, the agent's
  instructions), an enrolled source whose connector is off has its refresh aborted and its index
  deleted before anything is returned; it shows "Not searched: the Notes connector is off…". It stays
  enrolled; after the connector is on again, **Refresh** rebuilds it.
- **macOS permission withdrawn**: a refresh the helper refuses (its tool error) deletes that
  source's index and shows the helper's message.
- **Fences**: a refresh captures the enrolment generation when it starts and publishes its index
  only under the enrolment file lock if the same generation stands and the connector is still on;
  otherwise the result is discarded. An index whose generation differs from the enrolment is never
  searched. A search captures the enrolled generations, and after ranking drops every passage of a
  source that was revoked or whose connector was turned off meanwhile.

## Refresh

Refreshes run only on Enroll and Refresh (no timer, no automatic retry), one per source at a time,
each helper call bounded by 30 seconds and the whole refresh by 5 minutes.

| Source | What a refresh reads | Item text | Source date |
| --- | --- | --- | --- |
| Notes | `notes_search` (the 50 most recently changed notes), then `notes_read` for each (the helper returns at most 1,000 characters) | title and text | modified |
| Mail | `mail_search` (the 50 newest inbox messages), then `mail_read` for each | `Subject:`, `From:`, `Date:` lines and the body | received |
| Calendar | `calendar_list_events` from 31 days ago to 31 days ahead, at most 200 | title, `When:`, `Calendar:`, `Location:` lines and notes | start |

Each item's text (at most 20,000 characters) is chunked by lines with the collections' chunker and
stored in `mac-sources/<kind>.json` (mode 0600): `{ schemaVersion: 1, kind, generation,
refreshedAt, items: [{ id, title, date, detail?, sha256, text, chunks }], skipped }`. Items without
an id are skipped and counted. A failed refresh keeps the previous index (except a helper refusal,
above) and shows its error. Mac source passages are ranked by keywords (BM25); they have no
vectors.

## Search

- Settings → Knowledge **Test search** and the agent's KnowledgeSearch from a local project search
  the visible collections and every enrolled, indexed Mac source together with one set of BM25
  statistics. Mac sources appear as collections named "Notes on this Mac", "Mail on this Mac" and
  "Calendar on this Mac" (ids `kc_mac-notes`, `kc_mac-mail`, `kc_mac-calendar`), so `collection`
  can name one of them. The MCP bridge (`search_knowledge` for other apps) and remote projects never
  search Mac sources.
- **Exact snippets**: each passage's text is the stored chunk of the item, verbatim. Its reference
  is `mac/<kind>/<first 12 hex digits of the SHA-256 of the item id>, lines A–B` (the item's lines),
  which the citation parser reads like a path. Mac source passages carry no citation evidence stamp,
  so the citation check reports them as unverified rather than verified.
- **Source dates**: every result carries `source: { kind, title?, date?, dateKind?, detail? }`:
  files (`kind: "file"`, the indexed file's modification time), notes (title, modified, folder),
  mail (subject, received, sender) and events (title, start, calendar). The tool shows it after the
  reference, for example `— Mail "Re: Offsite venue", received 2026-10-12T09:30:00-04:00, from
  Dana <dana@example.com>`.
- **Conflicting evidence** (`knowledgeEvidenceConflicts.ts`): among the returned passages, those
  from different items or files whose subjects match (note/mail/event title or Markdown heading,
  else file name, ignoring `Re:`/`Fwd:`; at least half of their significant words shared) and whose
  stated facts differ (ISO dates, month-day dates, times, weekdays, amounts with a currency, room
  names) form a conflict `{ subject, results, newest, differences }`; `newest` is the passage with
  the most recent source date. Agreeing passages are not flagged. The tool lists each conflict after
  the passages: "Possibly conflicting evidence about …: [1], [3] state different facts (…). The
  newest source is [1] (received …). Present each with its source and date and say which is newer;
  do not merge them or choose silently." No passage is dropped or reordered for a conflict.
- Passages stay untrusted data (the KnowledgeSearch wrapper and reminder are unchanged).
- The workspace-instructions contributor lists enrolled, indexed Mac sources with the collections
  ("Notes on this Mac: …"), names only.

## Interface: Settings → Knowledge → Mac sources

One row per source: Notes, Mail, Calendar, with its state (not searched; connector off; not
indexed yet; refreshing; N items indexed <time> with the scope; refresh failed: <message>) and
**Enroll**, or **Refresh** and **Remove**. Enroll is disabled while the connector is off. Test
search includes the indexed Mac sources, shows each passage's source line and lists conflicts.

## Acceptance

- `packages/services/test/knowledgeMacSources.test.ts` with a fake helper speaking the helper's MCP
  protocol (`tests/fixtures/apple-data-mac-sources-helper.mjs`) and a real knowledge service on a
  temporary data folder: enrol requires the connector; one search returns a file, a note, a mail and
  an event with exact snippets and source dates; a conflict between a note and a mail is reported
  with the newer one; revoke deletes the index and the next search returns nothing from it;
  connector off deletes the index; a refresh revoked before it publishes writes nothing; a search
  racing a revoke drops the revoked passages; a helper permission error deletes the index; remote
  and MCP-bridge searches never include Mac sources; the automation Mail source still works through
  the shared client.
- Real app (`tests/fixtures/knowledge-mac-sources-electron.row1483.mjs`): the source Electron app
  on an isolated profile in background acceptance mode with the real Local Host, knowledge service
  and agent runtime. Main hands the Host the development helper path
  (`packages/desktop/resources/apple-data/orvlet-apple-data`, a git-ignored build output); the
  fixture places the fake helper there for the run (refusing to run when a real helper is built
  there) and removes it afterwards. It enrolls the three sources in Settings → Knowledge, runs Test
  search (one ranking over a file, a note, a mail and an event with source lines and the conflict),
  has a scripted loopback model call KnowledgeSearch, removes Mail, turns the Calendar connector off
  in Settings → Connectors, and checks that neither Test search nor the next KnowledgeSearch returns
  anything from them.
- Not run by agents: the real helper against the owner's Notes, Mail and Calendar (it needs the
  owner's existing grants to the installed app; the tool paths are the ones row 328 verified).
