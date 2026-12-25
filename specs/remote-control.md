# Remote control from a phone or another browser

## Goal

Look at and steer the **running** desktop app from a phone or another browser on the same network
(or the same Tailscale network), without any hosted relay, account or vendor service. A paired
device can see the tasks, read a task's conversation live, send a follow-up, stop a task, answer a
pending approval once, and start a new task in a project the user allowed for this. Nothing else.

## Scope (v1)

- Allowed remotely: **read** (task list across projects, a task's conversation), **approve once /
  deny** a pending tool approval, **reply** (a follow-up message to a settled task), **stop** a
  running task, **start a task** in an allowed project
  (see "Starting tasks from a paired device"; always Ask before changes). A plain free-text
  **answer** to an agent's question is allowed only with the per-device grant below (row 3203,
  "Answering agent questions").
- Allowed remotely, per device and only when the owner chose it: reading artifact versions shared
  with that device and suggesting changes the owner applies on the Mac
  (`specs/remote-control-shared-artifacts-row1364.md`).
- Allowed remotely, read only: the provider limits the Mac already knows (row 3163).
- Allowed remotely, read only: a task's proposed plan text and checklist, running subagent names and states, and the number of queued
  messages (row 3159). Plan approval, tool output and reasoning stay excluded.
- Allowed remotely: attaching a file the person picks on the phone to a reply (row 2683, "Attachments
  from a paired device"). The phone never browses or reads files on the Mac unless the owner turned on the Workspace page for that device ("Opt-in phone pages").
- Never remotely: Full access, Edit automatically, Plan, "always" rules, custom options, plan
  approval, secret entry or secret-reference fields, new tasks in a project that is not
  allowed, archive, provider or credential changes.
- Only with a per-device grant the owner turns on at the Mac (row 3063 scoped grants,
  `specs/peer-environments.md`): file browsing and contents (`filesystem:read`/`filesystem:write`,
  row 3218), terminals (`terminal:read`/`terminal:operate`, row 3218), review diffs and git and
  pull-request actions (`source-control:write`, row 3218), scheduled tasks
  (`orchestration:operate`, row 3219), settings and diagnostics (`settings:write`,
  row 3220) and answers to agent questions (`orchestration:operate` plus the
  per-device **Answer agent questions** switch, row 3203: plain free-text answers and validated
  structured option forms with optional phone file attachments). A device without the grant sees
  today's phone page; revoking the device or its grant removes access at once. Secrets are never
  shown or submitted on any grant.
- High-risk approvals require the Mac. The phone shows "Approve on your Mac" and offers only Deny.
  High risk is: a sandbox escape, a request the permission service marks high or critical risk
  (`classifyHighRiskApproval`), a request whose presentation is marked high risk (Computer Use key
  combos), every Computer Use request, and reading a file that may contain secrets.

## Off by default

Settings → **Remote control** (desktop only, macOS is the supported platform):

- **Allow remote control** switch, off by default. Nothing listens while it is off.
- **Network**: a choice of the addresses this Mac has, grouped as **Local network** (private IPv4
  ranges 10/8, 172.16/12, 192.168/16, link-local 169.254/16, IPv6 unique-local fc00::/7 and link-local
  fe80::/10), **Tailscale** (100.64.0.0/10 and fd7a:115c:a1e0::/48) and **This Mac only** (loopback,
  for testing). Each of this Mac's usable addresses is listed on its own, so a specific address is
  chosen from the list; Main accepts only an address this Mac has right now. Nothing is preselected
  in the stored settings: the first local network address is only suggested in the list until the
  user turns the switch on. The wildcard addresses `0.0.0.0` and `::` are never accepted, and
  public addresses and IPv6 link-local addresses are refused.
- **Port**: default 47831, 1024–65535.
- When the chosen address disappears (network change), the listener stops and the page says
  "The selected address is no longer available on this Mac." It is not silently replaced by another
  address.
- **Pair a device** shows a QR code, the address to open, a short pairing code and its expiry.
- **Paired devices**: name, paired date, last seen, and **Revoke** for each.
- **New tasks from paired devices**: the projects in which a paired device may start a task. The
  default is none. See "Starting tasks from a paired device".
- **Recent remote activity**: the last actions taken from paired devices (device, action, task,
  outcome, time).
- Turning the switch off closes the listener, drops every open connection and pending request, and
  ends pairing. Paired devices stay paired (their tokens are kept) until revoked, so turning it back
  on does not require pairing again.

The settings are stored in `{home}/.orvlet/v2/remote-control.json` (the same folder as
`setting.json`, so an isolated `ORVLET_DESKTOP_HOME_DIR` isolates it too, and **Delete All Data…**
removes it).

## Always-on Mac

While the listener runs, Main holds the system's `prevent-app-suspension` power assertion, so an
always-on Mac does not go to sleep with remote control on and a paired device finds it listening.
The assertion follows the listener: it is released when remote control is turned off, when the
chosen address disappears, when the app quits, and when Main shuts the listener down for any other
reason. Settings → **Keep awake while tasks run** is separate and unchanged. Closing the lid or
choosing Sleep still sleeps the Mac; the row does not claim otherwise. Main's log records both the
listener state and the keep-awake transition.

## Ownership

```text
phone ── HTTPS ──> Main (listener, TLS, pairing, device tokens, rate limits, attribution log)
                    │  relays validated requests; owns no task state
                    ▼
       window renderer (RemoteControlHost) ── conversation lease ──> window's Local Host ──> agent
```

- **The shared controller and relay** (`@orvlet/services/remote-control/*`) own listener, TLS,
  pairing, device tokens, rate limits and attribution. Desktop Main composes them once per app;
  `orvlet service run` composes them with the GUI-less Local Host. Native capabilities are injected
  ports, and the unchanged phone assets are served by this shared listener.
- **Main** owns the desktop network listener lifecycle, because it is one per app (not per window), it owns native
  process lifecycle, and it already relays notification actions to windows
  (`specs/native-desktop-edges.md`, "Actionable notifications"). It owns the TLS key and
  certificate, the pairing session, the device registry, rate limits, and the activity log. It never
  reads the agent's state or sends agent commands itself.
- **Each main window's renderer** (`RemoteControlHost`, mounted once per window like
  `NotificationActionHost`) derives what the phone may see from what the window already holds:
  the task list from the Agents page model (`buildAgentManagerGroups` over the live sessions
  indexes and the task list cache), and a watched task's conversation from a conversation lease
  (`V4PaneConversationProvider`, routed by `workspaceIdentity?.trim() || workspacePath` and remote
  session id, exactly like the Agents page). It sends the same commands as the Agents page
  through that lease, with this window's client id, so owner/lease routing, stale-run defenses,
  tool permissions and CommandInbox admission ordering are unchanged.
- **GUI-less service.** `createRemoteControlLocalHost` uses the same `SessionDataLayer`,
  conversation transport, projection and `dispatchRemoteAction` as the desktop. A local service
  never adopts a remote identity based on its path; a remote attachment requires its own connected
  Host facade. Header loading does not start a saved listener before explicit startup binding is
  applied. The service keeps approvals pending until an authenticated phone decision.
- **Concurrent clients.** Any number of paired devices (at most 100) may use the listener at once;
  each request carries its own device identity, and each action or start is relayed to exactly one
  window. A task id is owned by the first window that reported it and stays with that window for as
  long as that window keeps reporting it: window order (frontmost first) never moves a task, so a
  second window that reports the same id (a remote host's session, a restored copy, a project with
  the same path under another workspace identity) can neither take over a device's reads and
  actions nor see them. When the owning window stops reporting the id or closes, the id moves to a
  window that still reports it, and a watch on it returns to "loading" until that window reports
  the detail. Details and answers from a window that does not own the task or did not receive the
  action are ignored. Starts are matched by workspace key and remote flag, never by path alone.
- **Owner shutdown and restart.** Turning remote control off or quitting closes the listener and
  every connection, fails every waiting action and start, and drops every projection, watch and
  pairing session. Only the sealed device registry, the allowlist, the activity history and the
  stored configuration persist. After a restart the listener returns only if it was on; it knows no
  task until a window reports one, holds no pairing session, and replays no earlier client command:
  a request for a task id from before the restart is "This task is not open on your Mac."
- Main keeps only the latest projection each window reported (like the Dock menu summary), in
  memory, and drops it when the window closes or remote control is turned off.
- The Local Host and the agent runtime are unchanged. No protocol field is added.

## Lazy OS credential admission

Main's existing remote-control controller remains the single serialized lifecycle owner. Reading
remote-control state, opening ordinary windows or opening Settings does not request Keychain
access. Native `safeStorage.isEncryptionAvailable()` is a credential operation on macOS: its
first call may create the application key and wait for real OS authorization. It is not an inert
capability query. No plaintext key, mock backend or fabricated availability may replace it.

- Startup reads and validates the existing file's public header first. Missing or disabled
  settings keep the listener off without probing, decrypting or encrypting OS credentials. A
  disabled encrypted payload stays opaque and unchanged; keys, devices, allowed projects and
  activity are retained. Invalid headers are reported without replacing their original bytes.
- Availability is `null` until checked, `true` only after a real successful native check, and
  `false` after refusal or unavailability. Protected settings have a separate loaded projection;
  an opaque payload is never presented as an empty device list, allowlist or activity history.
- A deliberate **Allow remote control** enable request validates the address first, then checks
  native availability and loads the existing protected payload before any protected mutation or
  listener start. macOS may request Keychain permission. Denial or unreadable protected data keeps
  the original file and secrets intact, reports the error and starts no listener. Retrying requires
  another explicit user action; nothing grants permission or retries invisibly.
- Changing address or port while disabled, or turning remote control off, writes only the validated
  public configuration and preserves the stored certificate and exact sealed payload. It does not
  perform a new native credential operation. Other deliberate protected mutations use the same
  controller and hydrate existing data before changing it.
- A previously enabled configuration may check native credentials and restore its listener at
  startup, because that behavior was already selected by the user. Failed access keeps the saved
  enabled setting and error visible; it does not silently disable encryption or remove paired data.
- On a cold disabled startup, protected details stay hidden with an explicit explanation until the
  user enables remote control. After loading, the same process can show and revoke devices while
  disabled. This bounded correction adds no separate load-without-enable command or storage owner.

The file format remains version 1. Existing encrypted records are not migrated or resealed merely
by opening the app. Generic state reads remain inert even when the window's RemoteControlHost
mounts. All existing TLS, address restrictions, pairing, token hashing, approvals, workspace
identity, revocation and task-routing rules remain in force.

## Transport and security

- **TLS.** Main serves HTTPS only, with a self-signed certificate generated on first enable
  (RSA 2048, SHA-256, one year, subject alternative names for the chosen address, `localhost` and
  `127.0.0.1`). A new certificate is generated when it expires or does not cover the chosen
  address. The SHA-256 fingerprint is shown in Settings. The private key is stored encrypted with
  the OS-backed credential encryption (macOS Keychain key through Electron `safeStorage`); when OS
  encryption is unavailable, remote control cannot be enabled (fail closed).
- **Tailscale HTTPS (row 3153).** In Settings → Remote control, when the user's own `tailscale`
  CLI reports a signed-in tailnet (`tailscale status --json`, backend running, a `.ts.net`
  name), **Use Tailscale HTTPS** runs `tailscale serve` to publish the loopback listener on
  that name; pairing then shows the `https://<machine>.<tailnet>.ts.net` address. The listener
  itself stays on 127.0.0.1 and Tailscale terminates TLS, so certificate fingerprint pinning is
  optional on this route. Turning it off removes exactly the mapping Orvlet created
  (`tailscale serve --https=443 off`). When the CLI is absent or signed out the option is
  refused with that reason; Orvlet runs no service and holds no Tailscale account. While published the listener also accepts that exact `.ts.net` Host (nothing else); turning it off, turning remote control off or quitting removes it again.
- **Pinning.** A browser cannot be told a fingerprint by a page, so a browser pins the certificate
  the usual way: the first visit shows a certificate warning, the user compares the fingerprint in
  the browser's certificate details with the one in Settings and accepts it; the browser then keeps
  that exception for this address and warns again if a different certificate is presented. The
  pairing QR code carries the fingerprint as `#fp=<sha256>` (not a secret) so a native or scripted
  client can pin it exactly; the page shows the value next to the pairing form so it can be
  compared.
- **macOS Local Network privacy.** Main only listens for and accepts incoming TCP connections on
  the chosen address. It makes no outgoing connection to a local network address, sends no
  multicast or broadcast and registers no Bonjour service, so it needs no Local Network privilege
  and macOS shows no Local Network prompt for it (Apple TN3179, "Local network operations":
  listening for and accepting incoming TCP connections does not require local network access).
  On the phone, traffic from Safari and from web views does not require local network access either
  (same note). The macOS application firewall, when the user turned it on, can still ask whether
  the app may accept incoming connections; that dialog is the firewall's, not Local Network
  privacy, and Orvlet does not change firewall settings.
- **Pairing.** **Pair a device** opens a pairing session for 5 minutes with a random 8-character
  code (alphabet without look-alike characters, about 40 bits). The QR code holds only the address
  and the certificate fingerprint; the code is typed on the device, so a photographed QR code alone
  cannot pair. The device posts the code and a device name (default derived from its user agent:
  "iPhone", "iPad", "Android phone", "Mac browser", …, at most 40 characters). A correct code ends
  the pairing session (single use) and returns a device token once. Wrong codes: after 5 wrong codes
  from one address that address is locked out for 10 minutes (per source, so another device on the
  network cannot lock out the real one); after 20 wrong codes in total the pairing session ends and
  Settings says so.
- **Device tokens.** `orv1.<deviceId>.<secret>` with 32 random bytes of secret. Main stores only
  the SHA-256 of the token, inside the encrypted part of `remote-control.json`, and compares in
  constant time. Revoking a device deletes its record; its next request is refused and its open
  requests are closed. The device keeps the token in its own local storage and sends it as
  `Authorization: Bearer …` on every API request. No credential ever appears in a URL (not in the
  path, the query or the QR code).
- **Request checks**, for every request:
  - `Host` must be exactly the listener's address and port (`192.168.1.20:47831`,
    `[fd7a:…]:47831`); anything else is 421. This stops DNS rebinding.
  - **Other names (row 3024).** Settings → Remote control → "Other names this Mac answers to" (up to 8 exact
    `host[:port]` values, stored as `allowedHosts` in the remote-control settings) are accepted next to the
    listener's own `Host`: a DNS name, an SSH forward on another port, a relay. Saving them on a running
    listener applies at once without ending connections or pairing. The pinned certificate, not the name,
    authenticates the Mac; every other `Host` is still 421, and `Origin` must match the `Host` the request used.
  - `Origin`, when present, must be `https://` plus that same host; `Sec-Fetch-Site`, when present,
    must be `same-origin` or `none`. Otherwise 403. There is no CORS: no
    `Access-Control-Allow-*` header is ever sent, and a preflight is refused.
  - One exception: a top-level navigation to a page path (`GET`, `Sec-Fetch-Mode: navigate`,
    `Sec-Fetch-Dest: document`, no `Origin`, a path outside `/api/`) is allowed from
    `cross-site` or `same-site`. Safari on iOS loads the page that way when the person accepts the
    certificate warning ("visit this website" → Visit Website: the navigation starts from Safari's
    own warning page and carries `Sec-Fetch-Site: cross-site`), so refusing it showed
    `{"error":"Forbidden."}` instead of the pairing page on a real phone. The page is static, has no
    effect and holds no credential; it cannot be framed (`X-Frame-Options: DENY`,
    `frame-ancestors 'none'`), and every API request still needs same-origin (or none) and its
    device token.
  - A request target that is not a valid URL (for example `http://[`) is 400.
  - API requests with a body must be `application/json` and at most 16 KiB.
  - Unauthenticated API requests (other than pairing) are 401. Per source address: at most 10
    failed authentications in 10 minutes, then 429 for 10 minutes; at most 40 requests per second
    (burst 80), then 429.
  - Responses carry `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`,
    `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and the page carries a strict content
    security policy (`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:;
    connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none';
    frame-ancestors 'none'`).
- **Authorization per action** is checked twice: Main checks the request shape, the device's
  scopes, the per-device answer grant for an `answer` (row 3203, "Answering agent questions") and
  that the task is one a window reported; the window re-validates against the live conversation snapshot before
  sending anything (the pending interaction still exists and is of the right kind, a one-time option
  exists, the approval is not high risk, the task can stop, the task can take a reply). A request
  answered elsewhere first is `stale`.
- **Attribution.** Every remote action is logged in Main's log with the device name, the action,
  the task id and the outcome (never message text), and recorded in the activity log shown in
  Settings (at most 200 entries, 30 days, stored encrypted). A follow-up message sent from a device
  shows "Sent from <device>" under the message in the conversation on the Mac (matched by the
  command id the window recorded; the caption is local to this Mac and is not part of the task
  history). Approvals, denials and stops appear in the activity log with the task and the request.

## HTTP API

All under `https://<address>:<port>/api/v1/`, JSON, bearer token unless noted.

| Method and path | Purpose |
| --- | --- |
| `POST pair` (no token) | `{ code, deviceName }` → `{ token, device }`; 401 wrong code, 410 no pairing session, 429 locked out |
| `GET session` | `{ device, host: { name, version }, hosts: [{ id, name }] }`: this Mac (`local`) plus the hosts this device may cycle to (see "Cycle host"); `?host=<id>` on the task routes below targets that host |
| `POST signout` | revokes the calling device |
| `GET tasks?after=<version>` | task list; waits up to 25 s for a version newer than `after` |
| `GET tasks/<taskId>?after=<version>` | the task's conversation projection; the first call starts watching it |
| `POST tasks/<taskId>/actions` | `{ action: "approve" \| "deny", interactionId }`, `{ action: "answer", interactionId, text?, answers?, uploads? }`, `{ action: "reply", text, uploads?, clientRequestId? }`, `{ action: "stop" }` → `{ outcome: "done" \| "stale" \| "refused" \| "failed", message? }` |
| `POST uploads` | `{ fileName, mime?, size }` → `201 { uploadId, fileName, mime, size, offset: 0, complete: false }`; one file at most 1 GiB |
| `GET uploads/<uploadId>` | `{ uploadId, fileName, mime, size, offset, complete }`: the committed offset to resume from |
| `PATCH uploads/<uploadId>` | `application/octet-stream`, `Upload-Offset: <offset>` → `{ offset, complete }`; `409` with the Mac's `offset` when the phone is behind |
| `DELETE uploads/<uploadId>` | drops a staged upload |
| `GET start-options` | `{ projects: [{ id, name, remote }], models: [{ provider, model, label }], mode: "ask" }`: the allowed projects open on the Mac now, and the configured models |
| `GET limits?after=<version>&refresh=1` | `{ version, providers: [{ provider, observedAt, windows: [{ name, limit?, remaining?, resetAt? }], retryAfterAt? }] }`: provider limits the Mac already holds; `refresh=1` asks the Mac's windows to re-read them and waits up to 6 s |
| `POST tasks` | `{ projectId, prompt, model?: { provider, model }, uploads?: [{ uploadId }] }` → `{ outcome: "done" \| "refused" \| "failed", taskId?, message? }`; 429 while rate limited |

Delivery is snapshot based (long polling with versions), so a phone that sleeps or changes networks
simply asks again with its last version and gets the current state; there is no event stream to
repair. A watch lasts 60 s after the last request for that task.

**Task list entry**: task id, title, project name, "Remote" marker, status (Needs approval, Needs
answer, Running, Failed, Stopped, Done), since, model label, current step or tool. At most 200
tasks, titles at most 200 characters.

**Conversation projection**: at most the last 80 rows: user text, assistant text (each at most
8000 characters, plain text), and one line per tool call (tool name and a short subject such as the
command or the file, at most 300 characters, and its status). Reasoning, tool output, attachments'
contents and file contents are not sent. Plus: phase, whether it can stop, whether it takes a
reply, and the pending request (approval: plain-English title and subject from
`permissionPresentation.ts`, and whether it can be approved remotely; question: prompt and whether a
plain text answer is possible).

## Attachments from a paired device (row 2683)

A paired device can attach images and files to a reply. The file never reaches a service: the phone
sends it to Main over the paired HTTPS connection, Main stages it in the app's data folder, and the
window that owns the task receives a local path with the reply.

- **Limit.** One file at most 1 GiB (`MAX_REMOTE_UPLOAD_BYTES`); at most ten files in one reply. A
  file name is reduced to its last path segment, control characters are refused, and the MIME type
  is kept only when it looks like `type/subtype` (otherwise `application/octet-stream`).
- **Chunks and resume.** `POST uploads` names the file and its exact size. The phone then sends
  `PATCH` bodies of at most 8 MiB at an explicit `Upload-Offset`; the Mac accepts a chunk only at
  its committed offset, writes it, syncs it, and records the new offset in `upload.json` beside the
  `data.part` file before answering. After a dropped connection the phone asks `GET uploads/<id>`
  for the offset and continues; a `409` carries the Mac's offset. Nothing is restarted or
  duplicated. State survives a listener restart because it is on disk.
- **Ownership and lifetime.** Each upload belongs to the paired device id that began it; another
  device gets 404 and cannot attach it. Staged files live under
  `<settings folder>/remote-control-uploads/<deviceId>/<uploadId>/` (mode 0600) and are removed
  after a day without activity, when the device is revoked, or when the phone sends `DELETE`.
  Starting an upload checks that device for expired files. A successful claim refreshes the
  timestamp. Expiry checks share the locks used by attachment claims and chunk writes.
  Uploads are never served for download.
- **Attach.** A reply may carry `uploads: [{ uploadId }]`. Main resolves each id to a complete,
  owned, still-on-disk file and sends `files: [{ uploadId, path, fileName, mime, bytes }]` to the
  window with the action. The window re-validates the reply as before and sends the normal
  `sendText` command with attachments (`ref` is the staged local path, as for a file the user
  attached on the Mac). An incomplete, missing or foreign upload refuses the reply; the message
  says to choose the file again.
- **Phone page.** The reply card has **Attach images or files (up to 1 GiB each)**, a progress line
  per file, and **Send** disabled until every chosen file is complete. A failed chunk retries from
  the Mac's committed offset up to eight times; the page says when it is resuming and when the
  connection dropped too often.

Verification: `tests/remote-control-uploads.row2683.test.ts` (store: offset resume, 1 GiB refusal,
device ownership, abort; listener: pair, upload, drop, resume, attach) and the real-app paired-phone
run `tests/fixtures/remote-control-upload-row2683.mjs` (loopback labelled; real phone-sized
Chromium, one aborted chunk resumed from the saved offset, then a reply with the file).

## Phone page

Served by Main at `/` (static HTML, CSS and script, no third-party code, no remote fonts). It uses
the Orvlet colors and follows the device's light or dark setting. Screens:

1. **Pair**: the address, the certificate fingerprint from the QR code, a code field and a device
   name field.
2. **Tasks**: grouped by project; "Needs you" first; status as text.
3. **Task**: the conversation (live), the pending request with **Approve once** and **Deny** (or
   "Approve on your Mac" and **Deny** for a high-risk request), an answer field for a plain
   question, **Stop** while it can stop, and a reply field when the task is settled.
4. **Notifications**: an **Enable notifications** button (only requests permission when pressed).
   While the page is open and the browser allows notifications, a task that starts needing the user
   raises a notification. Browsers only allow this on a secure page; a self-signed certificate the
   user accepted may still not qualify in some browsers, and then the page says notifications are
   not available.
5. **Sign out** revokes this device.
6. **New task** (from the Tasks screen): see "Starting tasks from a paired device".

### Installable page (row 3156)

The page is installable as a standalone app (its only service worker keeps the page itself, see "Offline pull requests"):

- `GET /manifest.webmanifest` (same-origin, no token) names the app, sets `display: standalone`, `start_url: "/"`,
  an SVG icon served at `/icon.svg`, two shortcuts (**New task** opens `/#/new`, **Tasks** opens `/#/tasks`; both only open a
  screen and need a tap to do anything) and a `share_target` (`GET /`, form-urlencoded, with `title`, `text`, `url`).
- A shared text or URL opens **New task** with the prompt prefilled and **never sends it**. The page reads the
  `title`/`text`/`url` query once, removes it from the address bar, and keeps it in memory only until a task is started
  or the page closes. An unpaired page asks to pair first and then opens New task with the same draft.
- Task links are stable: opening a task sets the address to `/#/tasks/<id>` and loading that address opens the task
  (a task that is not open on the Mac shows "This task is not open on your Mac."). The pairing `#fp=` value is
  still read and removed.
- Nothing about tasks is cached by the browser or the service worker: every API answer is `Cache-Control:
  no-store`, and the manifest, icon and page carry no task data. Nothing leaves the paired connection.

### Plan, subagents and queue on the task screen (row 3159)

The existing conversation snapshot remains the sole owner. Its renderer projection adds optional `proposedPlan`
(at most 12,000 characters), alongside `plan` (at most 30 checklist items, 300 characters each), `subagents`
(at most 20 names, 120 characters each, and running/waiting/blocked states) and `queuedMessages` (count capped at
1,000). The proposal comes only from a current `ExitPlanMode` user-input interaction's structured `input.plan`,
or the latest visible `ExitPlanMode` tool row's structured input (including complete JSON `inputText`). Partial,
malformed or empty input is omitted. No proposal is reconstructed from assistant reasoning, tool output, files,
or the Todo checklist; if the snapshot's bounded row window lacks a proposal, it stays absent. Private-shell
row and interaction filtering applies before proposal extraction. The existing runtime-validated detail report
bounds the optional text at the renderer/Main boundary. This adds no persistence, query or state owner.

The phone renders all overview text as plain text through the existing safe element helper, with no controls.
Queued-message text, tool output, reasoning, paths and plan approval options are never included in these fields.
Plan approval stays Mac-only. Existing owner/lease routing, snapshot sequence and stale-report admission remain
unchanged; polling/replay carries the same derived detail, and no new remote action exists.

### Attachments when starting a task (row 3161)

New task accepts the same resumable uploads as a reply (up to ten files, 1 GiB each). `POST tasks` may carry
`uploads: [{ uploadId }]`; Main resolves them to complete, device-owned local files exactly as for a reply (an
incomplete, missing or foreign upload refuses the start with "The uploaded file is missing or incomplete. Choose it
again.") and relays them as `files` with the start. The window re-validates the start as before (allowlist, Ask before
changes, no mode field) and puts the staged paths into the first message's attachments. No new permission is added.

### Provider limits (row 3163)

**Provider limits** on the Tasks screen opens a read-only screen listing, for each provider the Mac has heard from,
the windows the provider itself reported (remaining of limit, reset time) and the time the Mac observed them. The
data is what the windows already read for `/limits` (`specs/rate-limits-and-reset.md`: the provider's own rate-limit
headers, parsed locally, never estimated). **Refresh** sends `GET limits?refresh=1`; Main bumps a counter in the
window state, the windows re-read the limits from their agents and report them with the task list, and the phone gets
the new answer, or the unchanged one after 6 s. No request ever goes from the phone or from Main to a provider. The
answer carries no account reference, credential reference, e-mail or token, at most 20 providers and 16 windows each.
When no provider has reported anything (local models usually report none) the screen says so.

### Search, filters and two panes (rows 3158, 3164)

- After authenticated session startup, the phone restores its URL-selected task or explicit
  share-target draft and resumes pending reply delivery through the existing request IDs.
  These continuations belong to online session startup, not after the offline fallback's
  return. Reloading a task URL must not silently replace its detail with the task list.
- The Tasks screen has a search box over title and project and filter chips **All**, **Needs you**, **Running**,
  **Done** and a project select. Filtering is client-side on the served list (at most 200 tasks); no request is
  made when a filter changes. The filter survives a reload (page storage).
  The current list renderer also retains the existing pull-request and shared-artifact cards;
  a legacy early return must not bypass its search, filter or provider-limits controls.
- At widths of 900 px and above the task list and the open task show side by side (list left, task right); the
  selected task is the one in `#/tasks/<id>`, so it survives a reload. Below 900 px the page is the single column
  described above. Layout only; no new data.

### Drafts and offline reply retry (row 3160)

- Unsent reply, answer and New task text persist per task in the page's local storage (`orvlet-remote-control-drafts`)
  and survive a reload; nothing is sent to the Mac for drafting. A draft is removed once its message is sent.
- A reply sent while the connection is down (the request fails with no answer from the Mac) is kept as a pending
  reply with a visible "Waiting to send" state and a **Cancel** control. When the connection returns it is sent once
  with a stable `clientRequestId`; the Mac ignores a repeated id for the same task, so it is never delivered twice.
  If the task is no longer open on the Mac (404) or has stopped taking replies, the pending reply is discarded and
  the page says so. Uploads are not queued offline.

### Hardware keyboard and command palette (row 3221)

With a hardware keyboard, **Cmd/Ctrl+K** opens a command palette on the phone page. The palette
lists only commands the device's grant allows: **New task** (needs `orchestration:operate`),
**Focus search**, **Back**, **Copy task reference** (the `#/tasks/<id>` link), **Files**,
**Terminal** and **Review** (row 3218's opt-in Workspace page, opened on that tab), **Toggle
sidebar** (the wide two-pane list), **Next task** / **Previous task**, and **Cycle host** (only
when this device's session lists more than one reachable host; see "Cycle host"). Shortcuts work
outside text fields: `/` focuses search on the Tasks screen, `n` opens New task (with the operate
grant), `c` copies the open task's reference, `[` and `]` cycle tasks, `h` cycles to the next
host and `H` to the previous host (both only when more than one host is listed for this device),
and `Escape` goes back or closes the palette. Commands for files, terminal and review appear only
when the matching grant (`filesystem:read`, `terminal:read`, `source-control:write`) and the
Workspace page are on for the device; the palette never offers an action the Mac would refuse for
this device. Hiding a command is never the security boundary: the Mac re-checks the grant on every
request, palette or not.

### Cycle host (row 3221)

A **host** is one Orvlet the phone can look at: this Mac (`local`), plus each saved peer
environment (`specs/peer-environments.md`) that is connected on this Mac over the route in use.
The phone page is still served and paired by one Mac; cycle host changes which host that Mac
relays the page's task requests to. No second page, account or relay service is added, and
nothing is reachable that was not already saved and pinned on this Mac.

- **Listing.** `GET session` also returns `hosts: [{ id, name }]`: `local` first (this Mac, named
  by its host name), then each connected peer environment (its Settings name) — and a peer is
  listed for this device only when **both** grants allow reading its tasks: this device holds
  `orchestration:read` on this Mac, and this Mac's grant on that host (the grant that host gave
  this Mac when it paired, as its route probe last reported) includes `orchestration:read`. A
  device paired as a linked environment never gets peers listed or relayed: a linked Mac uses its
  own peer client. With no peer environment saved, or none connected, or either grant missing,
  the list is just this Mac: today's page, and no cycle-host command or `h` / `H` shortcut.
- **Switching.** The palette's **Cycle host** command (which names the next host) and `h` / `H`
  move through the session's host list in order and wrap. Switching is a real target change, not
  a relabelled task cycle: the page stops watching the old host's task, clears the old host's
  tasks, detail, start options and saved-copy cards, shows the new host's name on the Tasks
  screen, and from then on its task list, task detail, actions and **Start task** are read from
  and sent to the new host. The two task lists are never merged, and a task id is only ever sent
  to the host whose list it came from. Cycling back returns to this Mac's tasks.
- **How a request reaches the other host.** Task requests may carry `?host=<environment id>`
  (`GET tasks`, `GET tasks/<id>`, `POST tasks/<id>/actions`, `GET start-options`, `POST tasks`;
  no `host`, or `host=local`, means this Mac). Main then makes the same request to that
  environment over its existing pinned HTTPS route, with this Mac's own device token, exactly as
  delegation and routed source control already do (`callEnvironment`). This Mac's token is sealed
  in Main and is never sent to the phone; the phone sees only host ids and names. The
  long-polling `after` version is the target host's and is reset on every switch. Nothing about
  the target host is cached on this Mac as a second truth: each phone request is one fresh
  request to the host that owns the tasks, whose windows, owner/lease routing, stale-run
  defenses, tool permissions and CommandInbox handling are unchanged.
- **Grant re-check on every request.** The ordinary checks run first (listener Host/Origin
  checks, this device's token, and this device's `orchestration:read` for reads or
  `orchestration:operate` for actions and starts). Before relaying, Main checks again that the
  named host is connected right now and that this Mac's grant on it includes the scope the
  request needs; a host the owner removed, a route that stopped answering, or a grant narrowed
  on either side refuses the next request (403), whether it came from the palette, a shortcut or
  a typed request. The target host is the final authority: it verifies this Mac's device token
  and scopes itself, and its window re-validates every action and start as it does for its own
  paired devices. A refusal by the target host (403) is shown to the phone as that host refusing
  this Mac; it never signs the phone out of this Mac. A target that does not answer is "That host
  did not answer." A revoked phone device is answered 401 before anything is relayed, and again
  before a relayed answer is sent.
- **What stays on this Mac.** Pairing, sign-out, uploads, shared artifacts, offline pull
  requests, provider limits, dictation, the simulator stream, browser tabs and the opt-in phone
  pages are this Mac's only; they are cleared or left behind while another host is targeted. A
  reply or start carrying uploads is refused while targeting another host ("Attachments cannot
  be sent to a task on another host from this page."), because staged uploads are files on this
  Mac.
- **Attribution.** On the target host, a relayed action or start appears as from this Mac's
  paired device there, because that is the credential the target checked. On this Mac, Main's log
  records the phone device, the target host id and the outcome of a relayed action or start, and
  the activity log records the phone device, action and outcome as today; message and prompt
  text are never logged, as today.
- **Posture.** Off by default in the same ways as everything here: remote control off listens to
  nothing and relays nothing, and only peer environments the owner saved on this Mac (each off
  until paired there, each pinned to its certificate) can appear. Orvlet adds no discovery, no
  new listener and no network path beyond the saved route.

## Starting tasks from a paired device

A paired device may start a new task, but only in a project the user allowed for this on the Mac,
and only in **Ask before changes**.

### The allowlist

Settings → Remote control → **New tasks from paired devices**:

- A list of the projects open in this window (project tabs; the "no project" conversations folder
  is not offered), each with a switch **Allow new tasks**. Allowed projects that are not open now are
  listed too, marked "Not open in this window", with **Remove**. **The default is none**: nothing is
  allowed until the user turns a project on.
- An entry is `{ id, workspace, remote, name }`: `workspace` is the workspace key
  (`workspaceIdentity?.trim() || workspacePath`), `remote` whether the project is on a remote host
  (SSH, Docker, WSL), `name` the label shown on the phone, and `id` a random id Main assigns (the
  phone sees only `id`, `name` and `remote`, never a path or an identity).
- **Workspace identity.** A remote project is allowed only by its remote workspace identity
  (`remote:ssh:…`, `remote:docker:…`, `remote:wsl:…`, checked with `isRemoteWorkspaceIdentity`); a
  remote project without an identity cannot be allowed ("This remote project has no workspace
  identity, so it cannot be allowed."). A local entry must be an absolute path and never a remote
  identity. An entry matches an open project only when both the workspace key and `remote` are
  equal, so a remote project never matches a local entry (or the reverse) merely because the paths
  are equal.
- At most 50 entries. The list is stored in the sealed (encrypted) part of `remote-control.json`
  (`startProjects`; missing in older files and then read as empty). A paired device cannot change
  it. Turning remote control off keeps the list.
- Settings → Main: `setRemoteControlStartProjects([{ workspace, remote, name }])` replaces the list;
  Main validates it (the rules above; an invalid list changes nothing), keeps the `id` of an entry
  whose `workspace` and `remote` did not change, and assigns a new one otherwise.

### What the device sees

- Each window reports, with its task list, the allowed projects it has open
  (`startTargets: [{ workspace, remote }]`, only entries that match the allowlist the window last
  read) and the configured models (`models`: enabled providers' selectable models, the same list
  "Use Orvlet from other apps" offers, without endpoints or credentials; at most 200).
- `GET start-options` answers the allowlist entries that at least one window reports open, and the
  models of the frontmost window that reported any. `mode` is always `"ask"`.
- The Tasks screen shows **New task** only on devices with `orchestration:operate`. Opening it
  shows a picker for allowed, open projects (remote ones marked "Remote"), a prompt field
  (up to 4,000 characters) and a model picker with "Project default" first.
  The picker tracks the chosen provider and model by ID so reordering
  the list never changes the choice. If the chosen model disappears, the picker marks it unavailable
  and blocks **Start task** until the user picks another model or "Project default." It shows the
  line "Runs in Ask before changes: the task asks before editing files or running commands." If no
  project is available, the page says "No project on your Mac allows new tasks from this device. On
  your Mac, open Settings → Remote control to choose projects." After **Start task** succeeds the
  phone opens the new task.

### Order of checks

1. The listener: rate limit, Host/Origin checks, the device token (a revoked or unknown device is
   401), the body (`application/json`, at most 16 KiB, the strict schema
   `remoteControlStartRequestSchema`: `projectId`, `prompt` 1–4,000 characters after trimming, an
   optional `model`; any other field, such as a mode, is 400). The device is checked again after the
   body has arrived (revoked meanwhile: 401).
2. Main (controller): the device must still be paired (otherwise 401), then the start rate limit
   (below). Then the project must be in the allowlist (`refused`, "This project does not allow new
   tasks from paired devices.") and open in a window that reported it (`refused`, "Open this
   project on your Mac first."). A given model must be one the owning window reported (`refused`,
   "That model is not available on your Mac.").
3. Main relays `{ startId, workspace, remote, prompt, model?, device }` to the frontmost window that
   reported the project open (`RemoteControlStart`).
4. The window re-validates against what it holds now (`decideRemoteStart`, pure): the allowlist it
   last read has the entry, a project with the same workspace key and `remote` is open in this
   window (a remote project also needs the same remote identity), and a given model is still
   selectable. Any mismatch is `refused` with a message; nothing is sent.
5. The window sends `createSession` through a conversation provider scoped to the project
   (`workspacePath`, `workspaceIdentity`, the remote session id), with
   `firstInput: { text, mode: "build", planEnabled: false, modelSelection? }`: Ask before changes,
   exactly as the composer submits it, built on the same cap as a task started from a chat
   (`channelTaskInput`, `specs/messaging-channels.md`). The first input can never carry `edit` (Edit automatically)
   or `yolo` (Full access), and plan mode is off. Without a model the project's default model is
   used.
6. The window answers `{ startId, outcome, taskId?, commandId?, message? }`
   (`RemoteControlStartResult`). An accepted `createSession` is `done` with the new task id; a
   rejected one is `failed` ("Your Mac could not start the task. Check the project's default
   model."). No answer within 20 s is `failed` ("The Mac did not answer. Try again or use the
   Mac."). Nothing is retried automatically. Answers from another window than the one asked are
   ignored.

### Rate limit

Per device: one start at a time (another is 429, "A task start from this device is still in
progress.") and at most 5 starts in 10 minutes (then 429, "Too many tasks were started from this
device. Try again later."). Every start that passes step 1 counts. The limits live in Main's memory
and reset when the listener restarts.

### Approvals and running

The task runs like any task the user started in that project: every tool call follows the project's
rules and the task's mode (Ask before changes), approvals appear on the Mac as usual, and the phone
answers them with the ordinary remote-control rules (approve once or deny; high-risk approvals need
the Mac).

**Computer Use approvals expire (row 1936, extends row 794).** The window sends the new task's
`createSession` with `startedFromDispatch: true`, which the agent keeps in the session's runtime
configuration (`config.startedFromDispatch`, read by the tool executor). In such a task a Computer Use
prompt (an app-scoped `computer_use_*` tool) offers **Allow once**, **Allow <app> for 30 minutes** and
**Deny** (options policy `timed-session-allow`); it does not offer "Always allow in this project", so
no project rule outlives the task. Choosing the 30-minute option grants exactly the app rule the
core computed (whatever the answer carried) as an in-memory allow rule that stops applying 30
minutes later (`PermissionService.grantTimedSessionPermission`); every action on that app runs
without asking until then, another app still asks, and after the 30 minutes the app asks again with
the same options. The grant is lost with the task. The user's own Settings → Computer Use allowed
apps, and project rules saved in earlier tasks, are the user's standing choices and still apply. A
task started on the Mac is unchanged. An older agent drops the field and behaves as before.

### On the Mac

- The window that started the task shows a notice: "<device> started a task in <project>." (a
  toast, not a sheet: the user already allowed the project).
- The first message of the task shows **Started from <device>** under it (the "Sent from" caption,
  matched by the `createSession` command id the window reported; local to this Mac, not part of
  the task history).
- The activity log records `start` with the device, the project name (as the task title) and the
  outcome, and Main's log records the device, `start`, the project id and the outcome. The prompt
  text is never recorded or logged. Refused starts are recorded too; starts refused by the rate
  limit are only logged.

## Failure semantics

- The listener fails to start (address in use, address gone, encryption unavailable): the switch
  stays on, Settings shows the error and **Try again**; nothing listens.
- A window that does not answer an action within 20 s: `failed`, "The Mac did not answer. Try again
  or use the Mac." Nothing is retried automatically.
- Main restarts: the listener starts again only if it was on and the stored address still exists.
- A device whose token is unknown gets 401 and returns to the Pair screen.

## Verification

- Unit (`tests/remote-control.test.ts`): pairing codes (single use, expiry, per-source lockout,
  total limit), token issue/verify/revoke and hashing (no token in the stored file), host and origin
  checks (DNS rebinding, cross-site, `Sec-Fetch-Site`), interface classification (wildcards and
  public addresses refused), rate limits, the HTTPS server end to end with a pinned client
  (authorization per action, no CORS, body limits, no token in URLs), disconnect on disable.
- Unit (`packages/ui/test/remoteControl.test.ts`): the task list and conversation projections
  (bounds, no tool output), the action decision (never Full access or "always", high-risk refusal,
  stale requests, reply only when settled), device-name derivation.
- Unit (`tests/remote-control.test.ts`, starting tasks): the allowlist rules (default none, remote
  only by identity, local only by absolute path, ids kept), start options only for allowed and open
  projects, 400 for a mode field, `refused` for a project not allowed or not open, the model check,
  the per-device rate limits, a revoked device (401, nothing relayed), the activity entry without
  prompt text.
- Unit (`packages/ui/test/remoteControl.test.ts`, starting tasks): `decideRemoteStart` (allowlist
  and project match by workspace key and remote flag, never by path alone, the first input is
  always `build` with plan off, model re-validation) and the reported start targets.
- Unit (`tests/remote-control.test.ts`, "clients:"): two paired clients act and start
  concurrently through the real HTTPS listener and reach only their own windows with their own
  attribution, answers from other windows are ignored, a reused task id and a same-path remote
  project do not move between windows when window order changes, a closed window fails its
  action and nothing is relayed for the vanished task, a revoked client gets 401 while the other
  keeps working; owner shutdown refuses connections and fails the waiting action, and a restart
  from the same file restores configuration, devices and the allowlist with no task, pairing or
  replayed command. A same-id test holds one task id in two windows end to end: the first
  reporter's list entry, detail and watch stay authoritative (a foreign detail neither appears
  nor wakes a waiting read, only the owner is told the task is watched, and only the owner can
  answer its action) until the owner stops reporting the id, when the watch returns to
  "loading" and the surviving window takes over. A shutdown test holds a task-list long poll, a
  task-detail long poll and a reply in flight at once: shutdown ends all three promptly (well
  inside the 25 s poll), a window answer that arrives after shutdown is dropped, and after a
  restart from the same file the raced reply is neither recorded as sent nor relayed again and
  no task is known. Real Electron with two windows is not part of this unit; it is the fixture
  below.
- Real Electron, two windows and two clients (`tests/fixtures/remote-control-two-window-r951.mjs`,
  row 951): two main windows (the fixture project, and "No project") each hold a settled task;
  two scripted clients pair over the real HTTPS listener with the served certificate pinned to
  the fingerprint Settings shows, list both tasks, and read each task's detail only through its
  owner window. Concurrent replies land only in their own window with "Sent from Client A" /
  "Sent from Client B" captions. With window two brought to the front, a further reply to
  window one's task still answers through window one exactly once (window order never moves a
  task). The served phone page is then driven in a phone-sized page (its own pairing from
  Settings, the certificate pinned by SHA-1 fingerprint for that page's session only): it pairs
  as its own device, lists both tasks, opens window one's task, reads its conversation and
  sends a reply, which lands in window one captioned "Sent from Phone UI". Client B's sign-out
  gives 401 while client A stays 200; closing window two makes its task answer "This task is
  not open on your Mac.". A task-list long poll and a reply are left in flight across the quit:
  both end with the shutdown instead of hanging, quitting refuses the listener, and after a
  restart on the same home the listener returns with client A valid, client B still 401, no
  pairing session (the old code answers 410), the restored window re-reporting its task, and
  the raced reply never delivered a second time. The same task id reported by two windows at
  once (sticky ownership of reads, watches and actions) stays covered by the listener-level
  unit above; the two real windows here hold distinct ids, and starting a task from the phone
  page stays covered by the phone-start fixture.
- Real app (isolated profile, listener on `127.0.0.1`): enable, pair a scripted client, list tasks,
  read a conversation, reply, approve once, stop, revoke; allow a project, start a task from the
  scripted client, see the notice and the caption on the Mac; what was not exercised is reported
  as such.
- Real app and the served phone page (`scripts/verify-remote-control-phone-start.mjs`, fixture
  `tests/fixtures/remote-control-phone-start.mjs`): Settings turns remote control on for
  127.0.0.1, allows the fixture project and opens pairing; then either a person's phone browser
  (the fixture writes the address, fingerprint and code to `phone-session.json` and waits) or, with
  `ORVLET_PHONE_BROWSER_EXECUTABLE`, a separate Chromium emulating an iPhone
  (`tests/fixtures/remote-control-phone-browser.mjs`) uses only the page's controls: it checks the
  served certificate against the fingerprint in Settings and trusts exactly that key, types the
  code, opens New task, sees only the allowed project and the Ask before changes line, and starts
  the task. The scripted model's first answer is a `Write`, so the fixture checks on the Mac that the
  task's mode is Ask before changes, that it stops at the approval panel with nothing written until
  Allow once is chosen on the Mac, then the provider request, the notice, the "Started from"
  caption and the activity entries. A second project is open in the same window and never
  allowed; its switch must stay off.
- With `ORVLET_PHONE_SIMULATOR=1` the phone is Mobile Safari in a disposable iOS Simulator device
  created and deleted by the run (`tests/fixtures/remote-control-phone-simulator.mjs`), opening
  `ORVLET_REMOTE_CONTROL_TEST_ADDRESS` (for example this Mac's Wi-Fi address). In both input modes
  below, Safari must first refuse the page for its certificate: the refusal only counts when
  Safari's warning or error page (or WebDriver) names the certificate, because any other failure,
  such as a listener that is down, also shows "Can't Open Page". The phone must be offered exactly
  the allowed project and not the second one. The run pairs, starts the task, sees the pending
  approval on the phone before the Mac answers it, and sees the answer.
- Input `hid`, the default when `ORVLET_PHONE_SIMULATOR_IDB=<idb client>` is set: a person's path
  with real touches and the on-screen keyboard and no automation session. The address is opened as
  a link (`simctl openurl`); `idb_companion` injects HID touch events into the disposable device,
  and positions and text come from the device's accessibility tree (each web target is checked
  with a point lookup before it is tapped). Safari shows "This Connection Is Not Private"; the run
  opens Show Details → view the certificate → More Details, reads the SHA-256 that iOS shows and
  requires it to equal the fingerprint in Settings, then accepts the warning (visit this website →
  Visit Website; this navigation carries `Sec-Fetch-Site: cross-site`, see "Request checks"). It
  types the code and the prompt by tapping the on-screen keyboard's keys one by one (shift, numbers
  and symbols panes as needed; the Dictate and Emoji keys are never pressed) and requires each
  field to hold exactly what was typed; it taps Pair, New task and Start task, and opens the
  Project menu and reads its choices. The disposable device has autocorrection and predictive
  text turned off so the prompt arrives as typed. With no WebDriver session open, Safari takes
  only ordinary user input: nothing sets a field's value or clicks a control by script.
- Input `dom` (no idb): macOS's `safaridriver` opens and reads the page and operates its controls
  through DOM events from WebDriver scripts (a button's `click()`, a field's value with an `input`
  event), because on the iOS 27 simulator WebDriver typing does not reach the page and a WebDriver
  tap's touch-up is held until the next gesture; under a WebDriver session Safari also refuses user
  input. Touch and the on-screen keyboard are then not exercised, and the receipt says so. Safari
  shows its error page instead of the warning, so exactly the certificate whose fingerprint matches
  Settings is added to the device's trust store (the Mac's keychain is not used). This mode also
  calls the phone API from Safari with the device's token: it must list only the allowed project
  without paths, refuse a project id outside the allowlist ("This project does not allow new tasks
  from paired devices.", recorded on the Mac as "Started a task (refused)") and reject a start body
  naming a folder (400).
- With `ORVLET_REMOTE_CONTROL_LAN_PROBE_COLIMA=<profile>` a Linux VM on this Mac's virtual network
  (a separate host with its own network stack) also loads the page at that address with the key
  pinned, gets 421 for a wrong `Host`, 401 for an unpaired API call, and a wrong pin is refused. A
  physical phone on the local network (its radio, its own network stack and iOS Local Network
  privacy, which the simulator does not implement) is not part of it.
- A fresh offline install can leave `node_modules/electron` without its binary (electron's
  `install.js` exits 0 after its zip extraction stalls); `node scripts/ensure-electron-binary.mjs`
  restores it from the local Electron cache, checksum-verified and without downloading, before a
  real-app run.

## Offline pull requests (row 3051)

The phone page can read pull requests of the projects the owner allowed for the phone (the same allowlist as "Starting
tasks from a paired device"), and keeps what it has read so it stays readable without a connection to the Mac.

- **Source.** Main reads local allowed projects with the GitHub CLI and the sign-in the user already has on this Mac
  (`remoteControlPullRequests.ts`; `GH_PROMPT_DISABLED=1`, a 30-second limit, no write command is ever run). No token is
  stored or sent to the phone. A project without GitHub access adds nothing and does not hide the others. Remote
  projects are not served.
- **Routes** (authenticated like every other route, answered only for a paired device): `GET /api/v1/pull-requests`
  (up to 20 per project: key, repository, number, title, state, author, updated) and `GET /api/v1/pull-requests/<key>`
  (body, files with additions and deletions, and the diff cut into 6,000-character pages, at most 40, the last saying when
  it was cut short). A key names the allowed project and the number; any other key is a 404. The review guide is `null`
  until the Mac can supply one.
- **Offline copy.** The page keeps the last answer of each pull request route in this origin's local storage, per paired
  device (`orvlet-rc-offline:<device id>:<route>`), at most 60 entries and about 2 MB, oldest out first. A saved answer is
  used only when the Mac cannot be reached (a network failure); an answer from the Mac, including an error such as 404, is
  never replaced by a saved copy, and a page that was never read offline says it is not saved instead of showing
  anything. Saved pages show "Offline: saved <time> ago". The page refreshes the open view when the browser reports it is
  back online. Signing out or being unpaired deletes every saved page.
- **Actions need a connection.** The phone page has no review or merge action today; when one is added it must call
  `requireOnline()` first and say "Reconnect to do this."
- **Restart without a connection.** The page registers `/sw.js`, a service worker that keeps only the page itself (`/`,
  `/app.js`, `/app.css`, the manifest and the icon), network first so an update on the Mac arrives when reachable. It never
  handles `/api/`, so no answer, token or pull request text is kept by it. Offline pull requests still come only from the
  saved copy above. A browser registers a service worker only for an address it trusts: a phone that merely clicked through
  the certificate warning for this Mac may not register it, and then a restart without a connection cannot open the page.

Verification: `tests/remote-control-offline-pull-requests.row3051.test.ts` (the real page script in a DOM with a fake Mac),
`tests/remote-control-pull-requests-source.row3051.test.ts` (Main's source, including a fake `gh` as a real child process).

## Dictation from the phone (row 3157)

The phone page's reply, answer and New task fields get **Hold to dictate**. The microphone is open only while
the button is held (pointer, or Space/Enter), for at most 5 minutes, with a level meter. The page records PCM
in the browser, makes a 16 kHz mono WAV and sends it with `POST /api/v1/dictation` (`audio/wav`, at most
10 MB, at most 6 recordings a minute per device, `orvlet:operate` scope) over the paired HTTPS connection. The
Mac transcribes it with the speech model chosen in Settings → Voice (Orvlet Engine, a Whisper checkpoint or
SenseVoice) and answers `{ "text": ... }`. The page inserts the text at the cursor for editing and never sends
it. The recording exists only in memory for the request: it is never written to disk and is dropped when the
text returns or the request fails. `GET /api/v1/dictation` reports whether a local speech model is ready. It
is refused (409, with the Settings step) when the chosen engine is not a local one or no checkpoint is chosen;
a refusal happens before any audio is transcribed. `Permissions-Policy` for the page document is
`microphone=(self)` only when dictation exists on the Mac; API responses keep `microphone=()`.

## View-only simulator stream (row 3162)

`GET /api/v1/phone/devices` lists the iOS Simulators and Android emulators the Mac can capture (the same list
as the device pane). `POST /api/v1/phone/devices/streams` opens a view-only stream for one of them (at most 2
per device); `GET .../streams/<id>/frame` returns the latest frame and never more than 4 a second from the
Mac, whatever the page asks for; `DELETE .../streams/<id>` closes it. A stream with no frame request for 15
seconds closes itself; the page closes it when it is hidden, closed or left. There is no input route: taps and
typing never travel from the phone. A stream is the "screen contents" exception to the exclusion list above and
needs `orchestration:read`.

## Picture-in-picture on the phone (row 3056)

The page can pop a stream (a simulator stream, or a live browser tab) out as a system picture-in-picture
window: frames draw onto a canvas and `captureStream` feeds a hidden video that requests picture-in-picture. It
stays until the user closes it or the stream ends; a browser tab stream ends when the tab closes or moves to
another window or task, and the page then shows that it ended. Nothing else is shown in the window.

## Answering agent questions and phone cards (row 3203)

A paired device may answer an agent's pending question only when the owner turned on **Answer agent
questions** for that device (Settings → Remote control → **Phone pages**, with the switches below;
**off for every device by default**, including devices paired before this grant existed) **and**
the device holds `orchestration:operate`. Both are re-checked by Main on every `answer` request,
before anything reaches a window: a device without the switch is refused ("This device may not
answer questions. On your Mac, open Settings → Remote control → Phone pages to allow it."), whether
the request came from the form or was typed. Turning the switch off, or revoking the device, ends
answering with the next request. The switch changes nothing else: approvals, replies, stops and
starts keep their existing checks. Read-only phones show the pending request and its origin,
including child or environment labels, without controls to answer, upload, approve, deny, stop or
reply. The task list, new-task deep link, shared text entry and suggestion editor respect
read-only access. An artifact marked for suggestions remains view-only on these phones.
Enabling **Answer agent questions** on a read-only device does not grant those actions.
Secret requests keep their Mac-only message. The listener enforces scope even on a stale page.
Read-only cards and phones with **Answer agent questions** off retain structured question text
and option descriptions without form controls. Turning the switch off preserves these details.
The open task reflects answer-grant changes without reloading. A phone can send its last observed
`answerQuestions=0` or `answerQuestions=1` with the existing task detail long poll. The listener
returns the current answer switch for that authenticated device. A change wakes just that device's
pending task request and never advances the shared task version. No client flag grants permission.

The phone web UI renders dedicated, text-only (`textContent`) cards for every pending interaction
kind projected by the window:

- **Tool approval & child-thread approval cards.** Ordinary one-time approvals show **Approve once**
  and **Deny**; high-risk requests still require the Mac and offer only **Deny**. When the pending
  request originates from a subagent (`origin.kind === "subagent"`), the projection attaches bounded
  `childThread` metadata (`agentType`, `childSessionId`, optional `description`) so the phone card
  explicitly labels which child thread requested approval.
- **Link-another-environment cards.** Approvals or questions for linking another environment
  (`environment_link`, `link_environment`, `t3_environment_link`, `peer_environment_link`) carry
  `approvalCategory: "environment_link"` or `questionKind: "environment_link"` and render with a
  dedicated Link-another-environment card header and Mac-only notice when high risk or sensitive.
- **Plain free-text questions & attachments.** When `canAnswer` is true and the device holds the
  **Answer agent questions** grant, the phone shows a free-text answer box plus the resumable file
  upload picker (`uploads`, up to 10 staged files owned by that device, resolved by Main into local
  attachment refs). For a native `AskUserQuestion` request the agent must explicitly request
  one free-text question with no choices. Desktop and phone show the same prompt. Text and
  staged references go back to that interaction only. Keep written drafts separate by
  interaction and discard the previous attachment selection when the question changes.
  An upload claimed for an answer can be retried for that same task, interaction and
  answer access revision only.
  An upload used for a reply or a new task cannot become an answer. Resolve each ID once
  per request and serialize file removal with resolution. Recheck the answer grant after
  resolving attachments and before delivery. Leaving a question or the new task screen
  clears that form's files and stops pending uploads, including retries. Revoking permission
  to answer while the same question stays open does the same. Restoring permission brings
  back the unsent text for that question. The user must choose attachments again.
  Keep a monotonic per-device answer access revision owned by the controller and persisted
  under the device's staged upload folder (removed on device revocation, with no change to
  `remote-control.json`) so listener toggles and restarts never reset it. Return the
  revision with the grant on opted-in task polls. Starting an upload while the answer grant
  is enabled records that revision in the upload's private metadata (`upload.json`, never
  exposed by upload status); starting an upload while the grant is off records no answer
  revision. Resolving attachments for an `answer` requires the upload's recorded revision
  to match the device's current revision, refusing uploads started before a revoke and
  restore (or before the grant was turned on) even if submitted before the phone polls or
  after a restart, while preserving retries across restarts when the grant did not change.
  Plain reply and new-task uploads ignore answer revisions and are unaffected by answer
  grant toggles. Trusted task-owner routing and secret-question vetoes remain unchanged.
  On the phone page, task detail polls clear staged uploads only when the active question
  key changes or when a relevant answer-permission state change occurs for that question
  (effective answerability changed, or the answer access revision changed while the
  question was or became answerable on the phone), so polling while a question is pending
  without grant does not clear pending reply uploads. If the revision changed while the
  question was answerable, interrupt the upload even when permission was restored before
  the next poll. Refuse delivery when the grant changed during attachment resolution.
  A question with choices always remains
  a structured form. Plan approvals, secret entry and MCP or ACP forms remain on the Mac.
- **Structured user-input forms & attachments.** When a non-sensitive, non-plan question provides
  bounded selectable options (`questions` where every question has at least one option), the
  projection sets `questionKind: "structured"`, `structuredQuestions`, `canAnswerForm: true`, and
  `supportsAttachments: true` while keeping `canAnswer: false` (plain text alone cannot bypass a
  structured form). With the **Answer agent questions** grant enabled, the phone renders radio
  (single-select) or checkbox (multi-select) inputs per question, optional notes, and optional
  staged file attachments, submitting `{ action: "answer", interactionId, answers, text?, uploads? }`.
  The window re-validates every submitted question key and selected option value against the live
  snapshot before dispatching `resolveInteraction` with `{ action: "accept", content }`.
  For both question formats the agent keeps staged file references and the structured form’s
  optional note with the first answered question. Each reference names the file and its absolute
  local path and byte count. No bytes are inlined and ordinary file permissions still apply.
  Settings describes both text and option answers, attachment support, and the exclusions for
  secrets and plan approval next to the device switch.
- **Secret-request cards (strictly Mac-only).** Any `sensitive: true` question or secret-request
  tool (`questionKind: "secret"`) sets `canAnswer: false` and `canAnswerForm: false` and renders a
  read-only Secret-request card stating `"Secrets are never sent from a phone. Enter this secret on
  your Mac."`. **Secret entry and `secretReferences` stay strictly excluded on every grant**: no
  secret input field is rendered and no secret value or reference is accepted from a paired device.
  The relay refuses answers to a matching watched secret request before forwarding anything to its
  window. Only the current owner's projection can veto a request. A missing projection cannot grant
  access. The owning window still validates the live interaction, including unwatched questions.
- **Plan approval & MCP elicitation.** `ExitPlanMode` (`questionKind: "plan"`) and empty-option
  structured or MCP elicitation forms stay Mac-only. On another host (cycle host, row 3221), an
  answer needs the grant on both Macs: this device's here, and this Mac's device record there.

## Opt-in phone pages (rows 3218, 3219, 3220)

Three pages are **off for every device by default**. Settings → Remote control → **Phone pages** has, per
paired device, a switch for each: **Workspace** (terminal, files, review, git, pull requests), **Scheduled tasks**
and **Settings and diagnostics**, plus **Answer agent questions** (row 3203, above; an answer
switch, not a page, kept with the other per-device switches). A page works only when its switch is on AND the device holds the matching
scopes (`filesystem:read`/`filesystem:write`, `terminal:read`/`terminal:operate`, `source-control:write`;
`orchestration:operate`; `settings:write`). Both are checked on every request; switching a page off, or
revoking the device, ends access with the next request. A device without the switch sees today's phone page
and gets 403 from the routes. Secrets are never returned on any page. Routes live under `/api/v1/phone/`:
`ws/*` (workspace), `schedules`, `settings`, `diagnostics`.

**Workspace.** It lists only the projects the owner allowed for phone starts (the allowlist above) and resolves
every path inside that project (symbolic links are resolved and must stay inside). Files that may hold secrets
(`.env*`, private keys, credential and token files) are not listed with content: the phone shows "Open this on
your Mac". Previews: source and plain text and Markdown (up to 512 KB, shown as plain text), images, audio and
video (up to 25 MB), CSV as a table (first 200 rows), PDF as file details with a download, and zip as its
entry list (never extracted). Review shows `git diff` per file with word-level highlights on changed lines
and lets the user add inline comments, kept on the Mac beside the remote-control data. Git shows status, the
current branch and branches, commits the files the user ticks with a message the user typed, and switches
branches; each of those needs a confirm step on the phone. Terminal opens a shell in the project (read needs
`terminal:read`, typing needs `terminal:operate`), is capped at 5 terminals per device and closes with the
device, the grant or the listener. Pull requests use the Mac's `gh` login: list, discussion, files, reviewers,
labels, checks, title/body edit and merge (merge needs a confirm step).

**Scheduled tasks.** List, create, edit, pause and delete scheduled tasks with project, branch and model
pickers, using the same store and validation as the Mac's editor.

**Settings and diagnostics.** View and change the non-secret settings groups: environment, provider
selection, notifications, appearance, keyboard, microphone, follow-up and worktree. Anything the administrator
locks is shown as locked and refuses a change. A nested setting (for example the Dock-bounce switch inside
notification preferences) reads and writes the Mac's effective, default-filled parent object: on a profile
that never stored that object the phone shows the default value, and a change writes the complete object
the Mac's own settings validation requires, never a one-field fragment it would refuse. API keys and tokens are never sent. Diagnostics lists the last
seven days of startup diagnostics, copyable. "Client storage" lists and clears the keys the page keeps in
this browser (drafts, view, pending replies), not the token.
`tests/fixtures/phone-settings-managed.row3220.mjs` runs this in Chrome-for-Testing at an iPhone viewport with a
managed policy file: it pairs, turns the page on, proves the locked Work offline setting has no control and a write
returns 403, changes every editable unlocked field in every group and reads the values back on the Mac (custom
shortcuts stay view-only: a write is refused), copies the diagnostics to the clipboard, and clears client storage
while keeping the token.

## Remote MCP endpoint (row 3060)

The same listener serves `/.well-known/oauth-*`, `/oauth/*` and `/mcp` for approved outside MCP clients after the same rate, Host and Origin checks (`specs/remote-mcp-oauth.md`). Approving a client spends a pairing code through this pairing owner or needs a paired browser with `access:write`; it creates no device. Turning remote control off ends every MCP request.

## Scoped grants and peer environments

Pairing may carry a grant of the 16 scopes in `specs/peer-environments.md`; a device paired without
choosing scopes holds every permission, and a device paired before scopes existed holds read + operate.
`GET session` returns `grant` and the listener's own LAN/Tailscale `addresses` (route learning).

Every authenticated `/api/v1/*` route is gated by a **deny-by-default** route scope table before any
route handler executes:

- **Authenticated self-service (no extra scope):** `GET session` (inspect this device's own grant and
  routes) and `POST signout` (revoke this device). `POST pair` is the only unauthenticated `/api/v1/*` route.
- **`orchestration:read`:** `GET tasks`, `GET tasks/<taskId>`, `GET start-options`, `GET limits`,
  `GET pull-requests`, `GET pull-requests/<key>`, `GET artifacts`, `GET artifacts/<id>`,
  `GET resources`, `GET source-control/status`, `GET dictation`, view-only phone streams
  (`phone/devices*`, `phone/browser*`), and read-only host browser tab routes (`GET browser/tabs`,
  `GET browser/tabs/<id>/frame`).
- **`orchestration:operate`:** `POST tasks`, `POST tasks/<taskId>/actions`, `POST artifacts/<id>/suggestions`,
  resumable upload routes (`POST uploads`, `GET`/`PATCH`/`DELETE uploads/<id>`), browser channel routes
  (`GET browser/events`, `POST browser/pickers/<id>`, `GET`/`DELETE browser/downloads/<id>`),
  mutating host browser tab routes (`POST browser/tabs`, `DELETE browser/tabs/<id>`,
  `POST browser/tabs/<id>/control`, `POST browser/tabs/<id>/input`, also requiring `orchestration:read`),
  and `POST dictation` (also requiring `orchestration:read`).
- **`diagnostics:read`:** `GET usage`.
- **Routed source control (`POST source-control`):** requires `orchestration:read` at route entry, and
  `source-control:write` for every mutating operation (anything other than read-only `pr-view`, such as
  `pr-comment`). The controller additionally enforces server-side peer link policy (`linksEnabled()`,
  active `device.link`, stored scopes, and server-derived link ceiling; `specs/peer-environments.md`,
  "Source-control routing") and returns a typed `403` when denied.
- **Opt-in phone pages (`phone/ws*`, `phone/schedules*`, `phone/settings`, `phone/diagnostics`):**
  require their base scopes at the HTTP gate (`orchestration:read` plus `filesystem:read`,
  `orchestration:operate`, or `settings:write`) in addition to each page's per-device switch and
  fine-grained subroute scopes (`gateAdvanced`).
- **Unmapped `/api/v1/*` routes:** any `(method, path)` absent from the scope table is rejected
  immediately (`404`) without falling through to any handler.

Requests missing a required scope fail closed with `403` before optional backend handlers run.
Settings lists each device's permissions. Saved environments (this app as a client of another Orvlet's
listener) are described in `specs/peer-environments.md`.


## Project pin, archive and icon on the phone (row 3039)
`GET start-options` lists each allowed, open project with the Mac's per-project preferences from `setting.json`
(`projectPrefs`, keyed by the workspace key): pinned projects first with `pinned: true`; archived projects are left
out; an emoji or monogram icon is sent as `icon`, an image icon is not (the page draws the monogram letter). The page
prefixes the label with `Pinned ·` and the icon. No path or other preference is sent. Main reads the settings file
asynchronously on each request.

## GUI-less Local Host integration (row 3173)

The service uses the existing Local Host composition and agent stdio runtime. Task state,
interaction state and CommandInbox admission remain there. A reusable non-React adapter holds
only a conversation lease while projecting a task or submitting a phone action. Desktop and
headless callers use the same projection and decision policy through public package contracts.
The adapter must release its lease on success, refusal, timeout, disposal and transport failure.
Disposal prevents a late snapshot or acknowledgement from publishing a result. It never retries
an accepted command. Stop retains the foreground execution fence from the live snapshot.
Workspace identity and remote session identity stay attached to the caller's existing scoped
transport; no path-only lookup may choose a different owner.

The listener/controller remains the single owner of pairing, devices and the allowlist.
Optional native desktop facilities are injected capabilities; a headless host cannot emulate
them or start a BrowserWindow. Native credential admission must precede listening; unreadable
existing encrypted records stay untouched. CLI credential fixture seams are test-only.
The full retained criterion includes explicit chosen LAN/Tailscale binding with a warning,
loopback by default, unchanged phone-page operation and a person answering ordinary approvals.
High-risk approval remains refused. These are requirements, not claims of runtime acceptance.

## macOS Settings pairing

Creating a pairing code from desktop Settings on macOS requires fresh device-owner
verification before the controller creates a code. Main uses the same LocalAuthentication client
as high-risk approvals. A missing helper in development can use Electron Touch ID. Cancellation,
unavailable authentication, a destroyed window, or a locked app refuses code creation. The trusted
local CLI entrypoint retains its separate existing pairing contract. Pairing codes, scopes,
expiry and consumption continue to belong to the remote-control controller. Opt-in local
hardware proof is recorded as an outcome only, as described in [Provider credentials](provider-credentials.md).

### Request admission and delegated access (row 3290)

The standalone HTTP server admits API bodies of at most 1,048,576 bytes. It checks
the declared length and counts incoming bytes before dispatch, including on routes
that ignore their body. An overflow ends the read and returns HTTP 413 without
waiting for the rest of the request. Paired-device JSON (16 KiB), remote MCP
JSON (64 KiB), OAuth forms and registration (16 KiB), and documented file or
media transfer routes keep their own limits.

A paired browser or pairing code approving a remote MCP client must hold both
`access:write` and `orchestration:read` to delegate the initial read grant.
Environment-link credentials cannot approve a personal MCP client. A proof-of-possession
device token alone cannot serve as a browser bearer proof. Authorization,
code exchange and refresh accept only the offered OAuth scope (`mcp`). Settings
on the Mac owns subsequent changes to MCP access mode and workspace grants.

Paired-device answers accept plain text or snapshot-validated structured option selections (with
optional staged file attachments). Secret-reference fields and secret elicitation stay refused and
on the Mac. A validated form with the `secretRequest` presentation must show a Mac-only notice on the phone even if its tool name is generic. The task owner checks the same restriction when no phone is watching. Remote settings writes accept only catalog
fields. Project scripts and worktree layout are outside that catalog, and
automation mutations require `orchestration:operate` before relay.

On the standalone server, the web session cookie authorizes ordinary web API
and replayable WebSocket access. It cannot issue a trusted desktop Host ticket.
New web cookies carry a derived session credential. Existing cookies continue
to authorize web access. Host ticket issuance accepts a native request with
the configured server token, or a native request under explicit tokenless
operation. Browser requests are refused even on the same origin.

Remote MCP has its own bridge method allowlist. At dispatch, Main checks the
current OAuth mode again, including after asynchronous task lookup. Local-only
methods such as secret requests and pairing cannot pass this entrypoint at any
mode. Only full access may skip a confirmation or manage an automation.

The replayable web RPC connection carries neither provider-management nor
task-operation authority. Its service registration excludes credential and
secret-answer storage, and refuses structured secret-reference answers before
command admission. Saving project setup, workflow scripts, pipelines, and
automation definitions requires the trusted Host transport. Ordinary text
answers and read-only listings retain their existing routing.
