# Apple data connectors (macOS)

## Goal

On macOS the agent can work with the user's Calendar, Reminders, Contacts, Notes, Mail, Messages,
Maps, Music and Shortcuts through a local MCP server that ships with Orvlet: read events, reminders,
contacts, notes, mail and chats, and create a reminder, an event or a note, open a mail draft, send an
iMessage, control playback or run a shortcut. Each connector is off until the user turns it on in
**Settings → Connectors**, and every access needs the matching macOS permission, which only the
user's click in Settings requests. Writes follow the approval settings like every MCP tool (an
"Always allow" the user chose still applies); sending an iMessage asks every time. Data leaves the
Mac in these cases: inside the model request to the provider the user selected, and through the four
tools that reach the network through macOS (`maps_search` sends the search to Apple Maps,
`messages_send` sends an iMessage, `shortcuts_run` runs whatever the shortcut does, `music_control`
may start streaming), which Work offline refuses. There is no vendor service, no network listener
and no telemetry.

Supported on macOS 14 or later in the desktop app with a local workspace. Elsewhere (Windows, Linux,
the web client, SSH/WSL/Docker workspaces) the section says "not supported" and no tools are
registered.

## Processes and ownership

```
agent runtime ──stdio MCP (JSON-RPC)──▶ orvlet-apple-data mcp --connectors calendar,reminders
     ▲                                          EventKit, Contacts (read; reminder create)
     │ session runtime preferences
Local Host ── settings gate, helper path check
     ▲
Electron Main ── permission status and prompts:  orvlet-apple-data status | request <kind>
     ▲
renderer (Settings → Connectors) via IPlatformService
```

- **Main** owns native permission work. It resolves the helper path (packaged:
  `Contents/Resources/apple-data/orvlet-apple-data`; development:
  `packages/desktop/resources/apple-data/orvlet-apple-data`), hands that path to each window's Host
  in `ORVLET_APPLE_DATA_HELPER_PATH`, and serves `getAppleConnectorsStatus`,
  `requestAppleConnectorAccess(kind)` and `openAppleConnectorPrivacySettings(kind)` to the renderer.
- **Local Host** reads `AppSettings.appleConnectorsEnabled` when a session's runtime preferences are
  resolved and, when at least one connector is on, the platform is macOS, the workspace is local and
  the helper exists and is executable, returns `appleData: { connectors, helperPath }`.
- **Agent runtime** adds one built-in stdio MCP server named `apple_data` with
  `command = helperPath`, `args = ["mcp", "--connectors", "<ids>"]`. It is merged after user and
  plugin servers, so a user entry with the same name cannot replace it. Turning a connector on or off
  applies to sessions created or resumed afterwards.
- The **MCP server never asks for permission.** A tool whose connector is not authorized returns an
  MCP tool error naming the manual step ("Calendar access has not been granted to Orvlet. Open
  Settings → Connectors and choose Request access."). Only the user's **Request access** click in
  Settings runs `request <kind>`, which shows the macOS prompt.

Because Main (for prompts) and the agent runtime (for tools) are descendants of the Orvlet app,
macOS attributes the privacy permissions to Orvlet (in development: the Electron binary running
Orvlet). macOS can only show the prompt when that app's `Info.plist` declares the matching usage
description (`NSCalendarsFullAccessUsageDescription`, `NSRemindersFullAccessUsageDescription`,
`NSContactsUsageDescription`). Packaged builds declare them through `mac.extendInfo`; the
development app bundle created by `pnpm dev:desktop` (`Orvlet Dev.app`) declares them too. When the
running binary lacks the description (for example the unpatched `node_modules/electron` app), Main
does not start a request and the section says so, with the manual step, instead of letting macOS
terminate the helper.

## Helper

Source: `packages/desktop/native/apple-data/` (`Protocol.swift` pure protocol and formatting logic,
`AppleApps.swift` the app connectors' tools, arguments, AppleScript text and output parsing,
`MessagesStore.swift` the read-only Messages database reader, `MessagesAttributedBodyDecoder.swift`
the bounded static fallback for supported text in attributed Messages bodies, `main.swift` EventKit/Contacts,
Apple Events, MapKit and `shortcuts` access, `protocol-tests.swift` and `app-connector-tests.swift`). Built by
`packages/desktop/scripts/build-apple-data-helper.mjs` during `prepare:runtime-assets` into
`packages/desktop/resources/apple-data/orvlet-apple-data` and packaged with `extraResources`. Without a
Swift toolchain, or on another OS, the build is skipped and the section reports the helper as missing.

Command line:

- `orvlet-apple-data status` prints one JSON line with a key per connector plus `messages_send`
  (`{"calendar":"…","reminders":"…","contacts":"…","notes":"…",…}`) with `notDetermined`, `granted`,
  `writeOnly`, `denied`, `restricted` or `unknown`. Reading the state never prompts and never starts
  an app: an Automation permission (Notes, Mail, Music, `messages_send`) is read with
  `AEDeterminePermissionToAutomateTarget` without asking and is `unknown` while its app is not
  running; `messages` is `granted` when `~/Library/Messages/chat.db` can be opened (Full Disk
  Access), else `denied`; Maps and Shortcuts are always `granted`.
- `orvlet-apple-data request <connector>` asks macOS (full access for Calendar and Reminders;
  Automation for Notes, Mail, Music and Messages, after starting that app hidden in the background)
  and prints the same JSON line. Maps and Shortcuts need nothing. Full Disk Access cannot be
  requested: Settings opens its System Settings pane instead.
- `orvlet-apple-data mcp --connectors <ids>` runs the MCP server on stdin/stdout, one JSON-RPC message
  per line, protocol versions `2025-06-18`, `2025-03-26` and `2024-11-05`. It answers `initialize`,
  `ping`, `tools/list` and `tools/call`, ignores notifications, and exits when stdin closes. Unknown
  connector ids are rejected at start.
- `orvlet-apple-data meeting-calendars <json>` returns a bounded, read-only EventKit calendar/event
  snapshot for the Local Host Meetings service (`specs/meetings.md`). It never prompts, writes or
  enables agent tools. An empty selection lists calendars only. Calendar IDs, date bounds and output
  are validated. Main still owns permission requests and the Host owns project opt-in and selection.

### Tools

| Tool | Connector | Input | Annotations |
| --- | --- | --- | --- |
| `calendar_list_events` | calendar | `start?`, `end?` (ISO 8601 date or date-time; default today, at most 62 days), `calendar?` (name), `query?` (title/location/notes substring), `limit?` (1–200, default 50) | read-only |
| `reminders_list` | reminders | `list?` (name), `include_completed?` (default false), `due_before?`, `limit?` (1–200, default 50) | read-only |
| `reminders_create` | reminders | `title` (1–500 chars), `list?`, `due?`, `notes?` (≤ 4000), `priority?` (0–9) | destructive (high risk) |
| `contacts_search` | contacts | `query` (1–200 chars; name, organization, email or phone), `limit?` (1–100, default 20) | read-only |
| `calendar_create_event` | calendar | `title`, `start` (date-time, or date for all day), `end?`, `all_day?`, `calendar?`, `location?`, `notes?` (at most 31 days long) | destructive |
| `notes_search` | notes | `query?`, `folder?`, `limit?` (1–50) | read-only |
| `notes_read` | notes | `id` | read-only |
| `notes_create` | notes | `title`, `body?` (lines become paragraphs; HTML-escaped), `folder?` | destructive |
| `mail_search` | mail | `query?` (subject or sender), `mailbox?` (default inbox), `limit?` (1–50) | read-only |
| `mail_read` | mail | `id` (inbox message id) | read-only |
| `mail_create_draft` | mail | `to` (1–20 addresses), `cc?`, `subject?`, `body?`; opens a saved draft, never sends | destructive |
| `messages_list_chats` | messages | `limit?` (1–100) | read-only |
| `messages_read` | messages | `chat_id`, `limit?` (1–200), newest first | read-only |
| `messages_send` | messages | `to` (phone number or email handle), `text` (≤ 4000) | destructive, **always asks** |
| `maps_search` | maps | `query`, `latitude?` + `longitude?`, `limit?` (1–20); MapKit search sent to Apple | read-only |
| `maps_directions_link` | maps | `to`, `from?`, `mode?` (driving, walking, transit); only builds an Apple Maps URL | read-only |
| `music_now_playing` | music | none | read-only |
| `music_control` | music | `action` (play, pause, next, previous) | write, not destructive |
| `shortcuts_list` | shortcuts | none (`shortcuts list`) | read-only |
| `shortcuts_run` | shortcuts | `name`, `input?` (text ≤ 10,000, passed as a file); returns text output (5 min limit) | destructive |

Results are compact text plus `structuredContent`. Notes are truncated to 1000 characters, event and
reminder lists are sorted by time, and dates are ISO 8601 with the Mac's time zone offset. A contact
result has name, organization, job title, email addresses and phone numbers only (no notes, no
images, no postal addresses).

A note's `folder` is a folder name or `null`. The helper names the folder it searched or created in
directly; otherwise it reads `container of note` inside AppleScript `try`, because on macOS 27 Notes
answers "Can't get name of container of note id …" for some notes (seen in the 2026-10-10 owner
session for a newly created note in the default folder). A create without a folder then tries the
account's `default folder`. One unreadable folder never fails a search, a read or a create that
succeeded; the text result omits the folder rather than inventing one. AppleScript variable names
avoid reserved words (`st` is the ordinal suffix of `1st`; `music_now_playing` failed to compile with
"Expected expression but found “st”" until 2026-10-11).

### App connectors: permissions and safety

| Connector | macOS permission | How the helper reaches it |
| --- | --- | --- |
| Notes, Mail, Music | Automation for that app (`NSAppleEventsUsageDescription`) | AppleScript by bundle id (`tell application id "com.apple.Notes"`) run with `NSAppleScript` on the main thread |
| Messages (read) | Full Disk Access for Orvlet (no prompt exists) | `~/Library/Messages/chat.db` opened read-only with SQLite, parameters bound |
| Messages (send) | Automation for Messages | AppleScript `send` to the iMessage account |
| Maps | none | MapKit `MKLocalSearch` (the query goes to Apple); directions are only a link |
| Shortcuts | none (a shortcut may ask for its own permissions when it runs) | `/usr/bin/shortcuts list` / `run` with input and output files in a private temporary folder |

- **Mail without an account (row 328).** Every Mail script (`mail_search`, `mail_read`,
  `mail_create_draft`) first checks `count of accounts` inside Mail and, when it is 0, stops with
  AppleScript error 9328 before any message is read or any outgoing message is made. The helper
  maps that error to the tool error "Mail has no account set up, so Orvlet cannot search, read or
  draft mail. Add an account in Mail → Settings → Accounts, then try again. Nothing was created."
  An Automation refusal raised while the script runs (AppleScript error -1743) maps to the same
  Request access / System Settings message as the `ask: false` pre-check. Other script errors keep
  Mail's own message. Verified without the user's Mail: the protocol tests drive the mapping with a
  fake source and run the real `NSAppleScript` error path on a script that targets no app, and the
  osacompile check compiles each guarded Mail script.

- App content in script output (note titles, subjects, senders, track names) has the two separator
  characters (ASCII 30 and 31) replaced with spaces inside the script (`clean`), so content cannot
  forge fields or records.
- `shortcuts run` gets its options first and the name last after `--`.
- Every user value in AppleScript is an escaped string literal (`appleScriptString`: backslash and
  quote escaped, newline/return/tab escaped, other control characters dropped); the scripts never
  contain `do shell script` and the mail script never contains `send`.
- A tool call never shows a permission prompt: before an Automation tool runs, the helper starts the
  app hidden if needed and reads the permission without asking; a missing permission returns the
  manual step ("Open Settings → Connectors in Orvlet and choose Request access next to Notes").
- Reading Messages needs Full Disk Access, which also lets all of Orvlet read every other file on
  this Mac and cannot be scoped to one connector. Orvlet never asks for it; Settings says what it
  means and opens its pane, and the user decides.

### Knowledge search (Mac sources)

The Local Host's knowledge service can also read Notes, Mail and Calendar for knowledge search when
the user enrolls them in Settings → Knowledge (`specs/knowledge-mac-sources.md`). It starts the same
helper with one connector (`mcp --connectors notes`) through `createAppleDataMcpClient`
(`packages/services/src/apple-connectors/appleDataMcpClient.ts`, shared with Mail automation
triggers), calls only `notes_search`/`notes_read`, `mail_search`/`mail_read` and
`calendar_list_events`, and only while that connector is on; it never requests a permission.

## Approvals

- `apple_data` tools are MCP tools and go through the permission service like every MCP tool: in
  Build and Edit modes every call asks unless the user chose **Always allow**; Plan mode allows the
  read-only tools and denies `reminders_create`, which is marked destructive: it is high risk and
  asks in Build and Edit modes (an explicit project allow rule the user created still applies).
- `messages_send` asks every time in every mode, Full access and Plan included, and offers no
  "always" choice (`APPLE_DATA_ALWAYS_ASK_TOOLS`, `alwaysAsk` with `askOptions.allowAlways: false`
  in the agent's MCP tool entry): a sent message cannot be taken back.
- The other writes (`calendar_create_event`, `notes_create`, `mail_create_draft`, `shortcuts_run`)
  are destructive like `reminders_create`; `music_control` is a non-destructive write (medium risk).
- Tool descriptions and usage texts say exactly this: writes "ask for approval unless the user
  allowed it"; only `messages_send` "asks every time".
- **Work offline** (`specs/offline-mode.md`): `maps_search`, `messages_send`, `shortcuts_run` and
  `music_control` reach the network through macOS services and are refused by the MCP client (pool
  and adapter `callTool`, every call path) before they reach the helper; these four (only) carry
  `openWorldHint: true`.
- The MCP tool inspector and the Apps page also confirm `messages_send` every time: a project allow
  rule does not skip the confirmation there (`isAppleDataAlwaysAskTool`).
- The helper is recognized by its server name `apple_data` or by the binary it runs
  (`orvlet-apple-data`), so the always-ask rule also holds when the helper is registered under
  another name. The MCP adapter records a stdio server's configured command on each tool descriptor
  (`serverCommand`, never taken from the server); the agent's tool entry and the inspector both use
  it. Verified by `apps/orvlet-cli/packages/bootstrap/test/mcp-inspect.test.ts` (a real stdio server
  named `renamed` running a binary called `orvlet-apple-data`, with an allow rule).
- Full access (`yolo`) keeps its meaning: nothing in this feature selects it.

## Prompt size

Connector tools are MCP tools, and Compact (the default for local models,
`specs/provider-neutral-models.md`) keeps every connected MCP tool, so connectors work with any
Prompt size.

## Messages

Implemented as an opt-in connector (off by default) with the trade-off stated in Settings: reading
needs Full Disk Access for all of Orvlet, granted by the user in System Settings; sending needs
Automation for Messages and asks for every message. Messages reads the plain-text column first. When
it is empty, a bounded static parser may recover supported `NSString` text payloads from the
`attributedBody` typedstream. It does not call a Foundation unarchiver or instantiate archived
classes. Archives are capped at 1 MiB; parser work, depth, object/type tables, string payloads and
text chunks also have fixed limits. Malformed, oversized or unsupported payloads use the existing
no-text placeholder; this is not a general archive deserializer.

## Settings

`AppSettings.appleConnectorsEnabled` (list of `calendar`, `reminders`, `contacts`, `notes`, `mail`,
`messages`, `maps`, `music`, `shortcuts`; default empty;
unknown stored ids are ignored and kept). **Settings → Connectors** (desktop only, group Agent
capabilities) shows each connector with its switch, its live permission state (re-checked on focus
and every 3 seconds while open), **Request access** (only when not yet determined),
**Open System Settings**, and the tools it adds. When a configured provider's base URL is not on this
Mac or the local network, the section warns that calendar, reminder and contact details returned by
tools are sent to that cloud provider.

## Acceptance

1. With every connector off, no `apple_data` server is started.
2. With a connector on, only its tools are listed; the others are absent.
3. Without permission a tool returns the manual-step error; nothing is fabricated.
4. `reminders_create` asks in Build mode and is denied in Plan mode.
5. Settings reflects the real permission state and never requests without a click.
6. On other platforms and remote workspaces the section says "not supported" and nothing registers.
7. App connector tools never prompt; a missing Automation or Full Disk Access permission is a tool
   error naming the manual step, and no app data is read or written.
8. `messages_send` asks in every mode with no "always" choice.

## Verification

- `packages/desktop/native/apple-data/protocol-tests.swift` + `app-connector-tests.swift` (run by
  `tests/standalone-apple-connectors.test.ts`, which compiles them with
  `MessagesAttributedBodyDecoder.swift`): every tool listed per connector
  with its annotations, permission errors before any source call, argument validation, AppleScript
  escaping (an injected quote stays inside the literal), no `send` in the mail script, parsing of
  script output, a fixture Messages database (chats newest first, bound parameters, placeholder
  text, and a synthetic Unicode `NSArchiver` attributed body), plus malformed and oversized decoder
  inputs. Every generated AppleScript (Notes search/read/create, Mail search/read/draft, Messages
  send, Music now playing and control) is compiled with `/usr/bin/osacompile`, compile only: it
  reads each app's scripting dictionary from its bundle and sends no Apple event, so no Automation
  permission or app content is used. Notes scripts never read `container of note` outside `try`.
  No real app, database, network or permission is used.
- Real-app re-run with existing grants (row 328): `tests/fixtures/apple-data-real-app.row328.mjs`
  runs the installed, Developer ID signed app on a disposable home and profile with a scripted
  loopback model whose task calls `notes_create`, `notes_search`, `notes_read`, `music_now_playing`,
  `music_control` (pause), `maps_search` and `shortcuts_list` against the real apps. macOS credits
  privacy permissions to the responsible process, so the fixture execs Orvlet through a small
  launcher that disclaims responsibility (the attribution a Finder launch gets) and asserts that
  Orvlet is its own responsible process; only then do the owner's earlier grants to Orvlet apply.
  The fixture cannot show a permission prompt (the helper reads Automation with `ask: false`), it
  never grants anything, and an agent may run it only when the owner granted Automation before.
  Owner-only additions, each switched on by an environment variable the owner sets: `mail_search`,
  `mail_read` and `mail_create_draft` (needs a Mail account; opens one unsent draft window),
  `shortcuts_run` (needs a harmless echo shortcut) and `messages_send` + `messages_read` to the
  owner's own handle (needs the owner's consent). It replaces the owner re-run of the 2026-10-11
  fixes for the owner-session failures (receipts 110, 111, 114 in
  `docs/parity-workstreams/receipts/owner-session-20261010/`).
- `tests/standalone-apple-connectors.test.ts`: settings, runtime preference, connector ids and
  permission kinds, the status line of older and newer helpers, the approval decisions
  (`messages_send` asks in Build, Plan and Full access with no "always"), and the Settings texts.
  The real-helper smoke test reads permission status and lists all nine connectors' tools; it does
  not call a real app tool or read account content. Permission-before-source behavior is tested with
  fake sources. Real app reads and writes remain owner-run acceptance checks.
- Owner checks (real apps and permissions, not done by agents): with a packaged build, turn on each
  connector and choose Request access (Automation prompts for Notes, Mail, Music, Messages); grant
  Full Disk Access to read Messages; run each tool once from a task, including sending one message to
  yourself and running a harmless shortcut; confirm Maps search returns places.
