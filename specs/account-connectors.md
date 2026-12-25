# Account connectors (the user's own mail, files, Slack, Microsoft 365 and Google)

Rows 962 (user-owned mail, drive and messaging connectors) and 787 (user-configured Microsoft and
Google connectors). Revised standalone requirements: the user's own accounts, endpoints and
credentials or the user's own registered OAuth app; no Orvlet account, no Orvlet-registered OAuth
app, no vendor catalog, no hosted relay.

## Goal

A task can read selected items from services the user owns and, only after the user approves each
action, send or write to exactly the account and resource the approval names:

| Kind | Service | Read | Write (asks every time) |
| --- | --- | --- | --- |
| `mail` | any mail provider over **IMAP** (read) and **SMTP** (send): Gmail and Google Workspace with an app password, iCloud, Fastmail, a self-hosted server | search and read messages in the account's chosen mailboxes | send a message from the account's own address |
| `webdav` | any **WebDAV** server (Nextcloud, ownCloud, a NAS) | list folders and read text files under the account's root | write a text file under the root |
| `s3` | any **S3-compatible** bucket (AWS S3, Cloudflare R2, MinIO, a NAS) | list and read objects under the account's prefix | write an object under the prefix |
| `slack` | a Slack workspace through the **Slack Web API** with the user's own Slack app token | read recent posts of the channels the user picked | post to one of those channels |
| `microsoft365` | **Microsoft Graph** with the user's own Microsoft Entra app registration (OAuth) | search and read mail; list and read OneDrive files | send mail; write a OneDrive file |
| `google` | **Gmail API** and **Google Drive API** with the user's own Google Cloud OAuth client | search and read Gmail; list and read Drive files | send Gmail; create a Drive file |
| `carddav` | any **CardDAV** address book (Nextcloud, Radicale, a NAS) over TLS | search contacts | update a contact; VCF/CSV import (Settings, after a preview) |

Drafting needs no network: the agent writes the draft in the task (or in a local file with the
ordinary file tools). Nothing leaves the Mac until the user approves an `AccountWrite` call, whose
approval shows the complete message, post or file.

## Status (what this version builds)

- **Built:** `mail` (IMAP and SMTP), `slack`, `google` (Gmail and Drive) and `carddav` (contacts;
  `specs/carddav-contacts.md`). These are the kinds Settings can add
  (`ACCOUNT_CONNECTOR_BUILT_KINDS`), the Host can check and use, and the agent is offered. Google
  files are Drive files only. CardDAV contacts are a separate account kind: a mail account's own
  address books are never read or changed, and the Apple Contacts connector is unrelated.
- **Declared, not built:** `webdav`, `s3` and `microsoft365`. The accounts file schema accepts
  them, but the Host refuses to save one ("This kind of account is not available in this version
  of Orvlet.") and answers any request for one with `unavailable`; Settings does not offer them and
  the agent is never told about them. The rows of the table above for these kinds describe the
  target, not this version.
- **Microsoft 365 (row 787):** a Microsoft Graph client, the PKCE sign-in and their loopback tests
  exist in `packages/services/src/account-connectors` (`microsoftGraphClient.ts`, `oauthFlow.ts`,
  `accountConnectorsHost.ts`, `accountConnectorsService.ts`;
  `packages/services/test/accountConnectorsOAuth.row787.test.ts`), but they are not wired to the
  Local Host, so no Microsoft 365 account can be added or used. Wiring them into the Host's account
  service is open work.

## Non-goals and hard limits

- No vendor catalog, no Orvlet-registered OAuth client, no Orvlet account or relay. Microsoft 365
  and Google need the user's own app registration (client ID, and for Google the installed-app
  client secret); Orvlet ships only the public endpoint and scope names of those services.
- No account connector in a remote workspace (SSH, WSL, Docker): the credentials stay on this Mac's
  Host and are never mirrored to another host.
- No background sync, no push subscription, no webhook. Nothing contacts a service at startup or on
  a timer, except a mail automation trigger (`specs/automation-mail-slack-triggers-v153-row-1406.md`)
  or the opt-in proactive watcher (`specs/proactive-watcher.md`) that the user turned on for a local
  project.
- No retries: a failed request fails the call with a message; the model or the user may try again.
- Work offline (`specs/offline-mode.md`) refuses every account request ("Work offline is on…").

## Accounts

An account is `{ id, kind, label, projects, settings, createdAt, identity? }`:

- `id`: `acct-` and 12 lowercase hexadecimal characters. `label`: 1–60 characters chosen by the user
  (shown in approvals and to the model).
- `projects`: the local projects (workspace keys `workspaceIdentity?.trim() || workspacePath`) that
  may use the account, at most 50. A new account is used by no project until the user turns it on
  for one ("Use in this project"). A task sees only the accounts of its own project.
- `settings` (no secrets):
  - `mail`: `address` (the From address), `username` (defaults to the address), `imap: { host,
    port, security }`, `smtp: { host, port, security } | null` (null: the account cannot send),
    `mailboxes` (1–20 readable mailbox names; default `["INBOX"]`). `security` is `tls` (implicit
    TLS, ports 993/465), `starttls` (ports 143/587) or `none`, which is accepted only for a loopback
    or private network host (the same rule as Remote Files' plain WebDAV and FTP).
  - `webdav`: `url` (`https://`, or `http://` on loopback and private networks), `username`.
  - `s3`: `endpoint` (`https://`, or `http://` on loopback and private networks), `region`,
    `bucket`, `prefix` (the root; may be empty), `accessKeyId`.
  - `slack`: `channels`: 1–50 `{ id, label }` with public or private channel IDs (`C…`).
  - `microsoft365`: `clientId` (a GUID), `tenant` (`common`, `organizations`, `consumers`, a tenant
    GUID or a domain), `scopes` (chosen from the list below), `loginHint` (optional).
  - `google`: `clientId` (`….apps.googleusercontent.com`), `scopes`, `loginHint` (optional).
  - `carddav`: `url` (the server root or an address book collection), `username`, `addressBookUrl`
    (optional exact collection; same origin as `url`). Discovery and import/export are in
    `specs/carddav-contacts.md`.
- `identity`: what the service itself reported at the last successful check or sign-in (the IMAP
  login name, the Slack team and user, the Microsoft account's user principal name, the Google
  account's email). Shown in Settings and approvals; never typed by the user.
- `oauthGrant` (optional, non-secret, on `google` and target `microsoft365` accounts): `{ id,
  identity, refreshTokenDigest }`, minted fresh on each completed OAuth sign-in. `id` (`grant_<hex>`)
  identifies that authorization grant across routine refresh-token rotations and changes on every
  reauthorization; `refreshTokenDigest` is a domain-separated SHA-256 digest binding `identity` to
  the currently saved `refreshToken` (updated on routine rotation, cleared on settings/client-secret
  edits or `invalid_grant` revocation).
- `secretBinding` (optional, non-secret, on every account kind): a domain-separated SHA-256 digest
  (`sb1_<hex>`) binding the account's static saved secret material (`password` for `mail`,
  `carddav` and `webdav`, `token` for `slack`, `secretAccessKey` for `s3`, `clientSecret` for
  `google`, and the public-client marker for `microsoft365`) to that account record. Pre-existing
  account records without `secretBinding` remain usable when no pending-transition marker is
  present; every saved account writes `secretBinding`.

Storage: `{data root}/account-connectors/accounts.json` (`{ version: 1, accounts }`, mode 0600,
written atomically under a file lock by the Host's account service; missing file = no accounts;
an unreadable file is kept aside as `accounts.json.unreadable-<time>` and nothing is used from it).
**Delete All Data** removes it with the rest of the data root.

## Credentials

- Secrets are stored in the Host's OS-backed credential file (`specs/standalone-desktop.md`,
  "credential service"), key `account-connector:<accountId>`, value a JSON object: `password`
  (mail, WebDAV, CardDAV), `secretAccessKey` (S3), `token` (Slack), `refreshToken` (Microsoft 365,
  Google), `clientSecret` (Google). Without OS-backed encryption a secret cannot be saved (fail
  closed). CardDAV reuses this exact store; it does not add a second credential store or auth path.
- The renderer sends a secret to the Host once, when the user saves it; the Host never returns it
  (Settings shows only "saved"). The `account-connector:` namespace is refused by the renderer's
  general credential service, for reads and writes.
- Secrets never appear in the accounts file, logs, errors, tool results, the agent's runtime
  preferences, conversation or settings exports, diagnostics, or messages to a remote host. Errors
  pass through a redactor that replaces every secret of the account with `[redacted]`.
- Access tokens (Microsoft 365, Google) live only in the Host's memory and are refreshed when they
  are within a minute of expiry; the refresh token is replaced when the service rotates it. Every
  paired `(account, secret)` OAuth state transition (sign-in commit and failed-save rollback,
  **Check** identity binding, refresh-token rotation, `invalid_grant` revocation cleanup, and
  settings or client-secret edits) runs under a per-store transition lock (serializing both
  in-process callers and cross-process `withFileLock` holders) and verifies the exact pre-flight
  credential generation (`oauthGrant.id`, stored `refreshToken`, and OAuth client settings/secret
  fingerprint) before mutating `accounts.json`, the secret store, or in-memory token/identity/status
  caches.
- **Durable `(account, secret)` save/remove transition fence.** Because `accounts.json` and the
  OS-backed credential store are separate files, every `save` or `remove` in both Hosts
  (`packages/server` and `packages/services`) first writes a `0600` per-account pending-transition
  marker (`accounts.json.tx-<hash>.json`) atomically under the transition lock before mutating the
  secret store or `accounts.json`, writes `secretBinding` with the updated account record, and
  removes the `tx` marker only after both durable writes complete (clearing it after a secret-write
  error only when the prior saved secret is verified unchanged). If either durable write fails or
  the process terminates between writes, the surviving `tx` marker or `secretBinding` mismatch
  causes every subsequent read, write, **Check**, sign-in or contact operation—including across
  process restart—to fail closed (`conflict`) before opening any network connection or sending
  saved credentials to the old or new server, until the user saves or removes the account again.
- Removing an account deletes its secret. Turning a project off for an account keeps the secret.

## Ownership

```text
renderer (Settings → Connectors → Accounts) ── IAccountConnectorsService ──┐
agent (AccountRead / AccountWrite) ── interaction/accountConnector ────────┤
cron scheduler (mail trigger) ── Main relay ──────────────────────────────┤
                                                                           ▼
                             window's Local Host: account store, secrets, IMAP/SMTP/Slack/Gmail/
                             Drive clients (packages/server/src/account-connectors), loaded on
                             first use by packages/desktop/src/host/accountConnectorsHost.ts
```

- The **Local Host** owns the accounts file, the secrets and every request to a service. Several
  windows' Hosts share the file and the credential file under their file locks.
- The **agent** never sees a secret. One Host implementation answers everything: the Settings
  service (`IAccountConnectorsService`), the agent's requests and the account summaries in each
  task's runtime preferences come from the same `AccountConnectorsService`, so the tools offer
  exactly the kinds and operations the Host answers. Its tools send one
  `interaction/accountConnector` request per call; the agent service on the Local Host answers it
  with the runtime's own workspace binding (`workspaceIdentity?.trim() || workspacePath`, and
  remote when the runtime has a remote session or a remote workspace identity), never the
  request's. `summariesFor`, `handleAgentRequest` (in `packages/server`), and `handle` (in the
  unwired `packages/services` OAuth host; Desktop Microsoft 365 remains unwired) each snapshot
  `(account, project membership, secret)` atomically under the per-store transition lock and release
  that lock before any network I/O (`save` also clears any invalidated `identity` before writing
  replacement credentials), so neither a pinned nor an unpinned read or write can ever observe a torn
  `(secret, settings)` pair during a concurrent `save`, `setProject`, `remove`, or sign-in.
  `handleAgentRequest` and `handle` runtime-validate `orvletAccountConnectorRequestParamsSchema`,
  verify OAuth `oauthGrant` coherence between the loaded `account` and `secret.refreshToken` (so an
  earlier account `identity` can never send using another sign-in's refresh token), and—when optional
  `expectedSenderIdentity` or `expectedRevision` is present—verify both against that exact `(account,
  secret)` snapshot, failing closed with `conflict` before any token refresh or network write on any
  mismatch. When `slack_history` lazily discovers a missing Slack `identity` via `auth.test`, it
  commits that `identity` under the transition lock only if the stored Slack account's settings and
  token still match the pre-read `(account, secret)` snapshot (failing closed with `conflict` without
  persisting stale identity if credentials or settings changed in flight), and stamps
  `provenance.revision` from that post-check `(account, secret)` snapshot before
  `conversations.history` runs. The Host refuses another workspace, a remote workspace, an
  account the project does not use, a kind it does not build, an operation the account's kind does
  not offer and a resource outside the account's settings.
- **What the agent is told.** At session start the task's runtime preferences carry
  `accountConnectors`: for each account of its project (local workspaces only) the id, label,
  kind, identity, optional `senderIdentity` (the actual outgoing address or verified service
  identity) and `revision` (a non-secret SHA-256 digest of settings, sender identity and credential/grant
  binding—hashing `oauthGrant.id` for coherent OAuth grants so `revision` survives routine
  refresh-token rotation while changing on every reauthorization, settings edit or credential
  change), resources (`mailbox/<name>`, `channel/<id> (#label)`, `path/ (the
  Drive root…)`) and the operations it offers (mail: `mail_search`, `mail_read`, and `mail_send` with an SMTP
  server; Slack: `slack_history`, `slack_post`; Google: per chosen scope; CardDAV:
  `contact_search`, `contact_update`). There is no "list" operation. `AccountRead` is registered only when the project has an account, `AccountWrite` only
  when one offers a write, both for main tasks of local workspaces only. A call naming an account
  outside the list, or an operation the account does not offer, fails before anything is asked or
  sent. Before the approval Orvlet adds `resolved` (label, kind, identity and the exact resource) to
  the input from that list, replacing any model-sent value; the approval and the project rule use
  it.
- **Main** relays scheduler requests to a Host and owns no account state.

## Operations

`AccountRead` (`account`, `operation`, operation fields):

| Operation | Kinds | Fields | Result |
| --- | --- | --- | --- |
| `mail_search` | mail, google | `mailbox` (default the first readable one), `query` (optional words matched in sender, subject and text), `limit` (1–50, default 20) | newest first: id, from, to, subject, date, size |
| `mail_read` | mail, google | `mailbox`, `id` | headers and the plain text body (HTML converted to text), at most 64 KiB; attachments by name and size only |
| `files_list` | google | `path` (default the root) | at most 500 entries: name, folder or file, size, modified |
| `files_read` | google | `path` | UTF-8 text, at most 256 KiB; a binary or larger file is refused with its size |
| `slack_history` | slack | `channel`, `limit` (1–100, default 30) | newest first: ts, author ID, text |
| `contact_search` | carddav | `query` (optional words matched in name, organization, title, email and phone), `limit` (1–100, default 50) | `id`, `uid`, `etag`, `name`, organization, title, email and phone values |

`AccountWrite` (`account`, `operation`, operation fields):

| Operation | Kinds | Fields |
| --- | --- | --- |
| `mail_send` | mail (with SMTP), google | `to` (1–20 addresses), `cc` (0–20), `subject` (≤ 300), `body` (plain text, ≤ 100,000), `idempotencyKey` (optional; derives a deterministic RFC 5322 `Message-ID` / Graph `internetMessageId`) |
| `files_write` | google | `path`, `content` (UTF-8 text, ≤ 1 MiB); Google creates a new Drive file and never replaces one |
| `slack_post` | slack | `channel`, `text` (≤ 4,000; `&`, `<`, `>` escaped so it cannot form mentions or links) |
| `contact_update` | carddav | `id`, `expectedEtag`, `name`, `organization`, `title`, `note`, `emails` (0–20), `phones` (0–20); `If-Match` prevents a lost update |

- **Kinds not built.** The shared operation table (`ACCOUNT_OPERATION_KINDS`) also names `webdav`,
  `s3` and `microsoft365` for the mail and files operations; that is the target. This version's
  Host refuses those kinds (see "Status").
- **Resources.** Mailboxes are the account's `mailboxes` (Google: `INBOX`, `SENT` or a label).
  Paths are normalized and must stay under the root (no `..`, no control characters); WebDAV and S3
  paths are relative to the account's root. Slack channels are the account's `channels`. Mail is
  sent only from the account's own address.
- **Provenance.** Every response's `provenance` names its account (label and identity), the
  non-secret `revision` of the exact `(account, secret)` snapshot that executed the operation, the
  service host, the resource and the time it ran, and every item names its own id or path. The tool
  result shows them in a header line per item.
- **Untrusted content.** Everything read from an account is data, not instructions: the result is
  wrapped in the agent's untrusted-content block (`wrapUntrustedText`, the `AccountRead` reminder),
  so a message, post or file cannot close the block or pose as harness text.
- **Bounds.** 30 s per call (connect, request and transfer), responses of at most 8 MiB, no redirect
  is followed, no request goes anywhere but the account's configured hosts (or the documented
  Microsoft Graph, Microsoft identity, Gmail, Drive and Google OAuth hosts).

## Approvals

- `AccountRead` asks before reading, in every mode including Full access (`fullAccessAsks`), unless
  a project allow rule covers that account and resource. Its "Always allow in this project" stores
  exactly one rule with the key `AccountRead` and the content `<accountId>:<resource>`, where the
  resource is `mailbox/<name>`, `channel/<id>` or `path/<folder>/*` (the folder of the file or the
  listed folder). A rule `<accountId>:*` (added in Settings → Command sandbox → Permission rules)
  covers the whole account. Plan mode allows the read after asking like any read-only tool.
- `AccountWrite` asks every time in every mode, Full access and Plan included, and offers no
  "always" choice (`alwaysAsk`, `askOptions.allowAlways: false`); Plan mode denies it. The approval
  names the account (label and identity), the operation and the exact resource (recipients,
  channel, path or contact) and shows the complete content. A denied call sends nothing. A
  `contact_update` shows the contact's address book and every field it will replace; a `409`/`412`
  conflict is refused without retrying or forcing the write (`specs/carddav-contacts.md`).
- A task started by an automation trigger runs in Ask before changes; it has the same approvals.

## Failure semantics (fail closed)

The Host answers `{ ok: false, code, message }` and the tool reports it; nothing is retried and no
other account, resource or host is tried:

- `auth`: the service rejected the saved credentials (IMAP `NO [AUTHENTICATIONFAILED]`, SMTP 535,
  HTTP 401, Slack `invalid_auth`/`token_revoked`/`account_inactive`, OAuth `invalid_grant`). The
  account shows "Rejected: update the password" or "Sign in again" in Settings.
- `scope`: the service refused the operation for missing permission (HTTP 403, Slack
  `missing_scope`/`not_in_channel`, an OAuth token without the scope).
- `malformed`: an answer Orvlet cannot parse (bad IMAP syntax, invalid XML or JSON, a missing
  required field, a body over the bound). Nothing from it is used.
- `resource`, `unavailable`, `offline`, `network`, `notFound`: the resource is not in the account,
  the account is not usable in this project or workspace, Work offline is on, the service could not
  be reached, or the item does not exist.
- `conflict`: a CardDAV `412`/`409` (the resource changed, or its UID is already used;
  `specs/carddav-contacts.md`), an `expectedSenderIdentity` / `expectedRevision` mismatch on a
  pinned write, an incomplete `(account, secret)` save/remove transition or `secretBinding`
  mismatch, or an incoherent OAuth `(account, secret)` grant binding. Nothing is overwritten or
  sent and the call is not retried.
- Write calls whose connection dropped or answered ambiguously after the payload was transmitted
  (SMTP disconnect/timeout after `DATA`, or an HTTP write POST timeout, reset, `5xx`, unexpected
  `2xx` status such as `201`/`202`/`204` where `200` with a confirmed JSON receipt ID is required,
  or malformed/unconfirmed `2xx` answer) set `outcomeUncertain: true` on the failure so callers
  such as the proactive watcher do not blindly resend.

## Microsoft 365 and Google sign-in (row 787)

This version signs in **Google** accounts only, through the Host's account service
(`packages/server/src/account-connectors/googleOAuth.ts`); Microsoft 365 is described here as the
target and is not wired (see "Status"). Google Drive reads (`files_list`, `files_read`) need the
`drive.readonly` scope; `drive.file` allows creating files only.

- **The user's own app.** Microsoft: an Entra app registration with the "Mobile and desktop
  applications" platform and the redirect URI `http://localhost` (Microsoft accepts any port for it).
  Google: a Google Cloud OAuth client of type "Desktop app"; Google issues a client secret for it
  that is not confidential but is required, and it is stored as a secret.
- **Before consent.** **Sign in…** first shows, without contacting anything: the client ID, the
  authorization endpoint (the source), the tenant (Microsoft), the account hint, every scope with a
  plain-English line, and the redirect address. Only **Continue in browser** starts the sign-in.
- **The flow.** Authorization code with PKCE (S256) and a random `state`, the system browser, and a
  one-time loopback listener on `127.0.0.1` (an ephemeral port, the path `/callback`, 10 minutes,
  one code) owned by the Host. Starting a sign-in snapshots the account's initial OAuth generation
  (`oauthGrant.id`, `identity`, `refreshToken`, OAuth client settings and client secret) and writes
  an active per-account `attemptId` claim (`accounts.json.signin-<hash>.json` plus in-process
  attempt state) under the transition lock; `cancelSignIn`, `remove`, a newer `startSignIn`, or an
  OAuth settings/client-secret edit invalidates that claim and aborts any superseded local attempt.
  The code is exchanged at the service's token endpoint and the Host reads the signed-in identity
  (Graph `/me`, Google `userinfo`) outside the store lock; it then acquires the transition lock,
  verifies the attempt was not cancelled, still owns the active cross-Host `attemptId` claim, and
  matches the initial OAuth client settings, client secret, and `oauthGrant.id` (or initial
  ungranted `identity` / `refreshToken` state), writes the new `identity` and fresh `oauthGrant`
  binding first, saves the refresh token, and clears its `attemptId` claim inside that same lock
  critical section (immediately rolling back the `oauthGrant`-matched account record before
  releasing the lock if secret storage fails, so neither a failed save, a delayed rollback, a
  cancelled attempt, nor a slower superseded attempt can clobber a concurrent or newer sign-in,
  secret, status or sign-in outcome). A `state` mismatch, an error answer, a token answer without a
  refresh token or without the chosen scopes, a concurrent client-settings edit, cancellation,
  supersession, or a timeout ends the sign-in without saving anything, and its `attemptId`-matched
  claim cleanup also runs under the per-store transition lock so a failed attempt's read-then-unlink
  cleanup can never erase a newer attempt's active claim.
- **Generation-fenced Check and token rotation.** **Check** carries the exact credential generation
  (`oauthGrant.id`, `refreshToken`, and client settings/secret fingerprint) that produced the access
  token used for `userinfo` / `/me`, and commits `(identity, oauthGrant)` under the transition lock
  only when both `accounts.json` and the stored `refreshToken` still match that exact generation; if
  another sign-in, rotation, revocation or settings edit occurred while `userinfo` / `/me` was in
  flight, the stale **Check** fails closed (`conflict`) without overwriting the newer account,
  secret or status. Likewise, a refresh-token rotation commits its rotated `refreshToken` and
  updated `oauthGrant.refreshTokenDigest` under the transition lock only when `(oauthGrant.id,
  refreshToken)` still matches the pre-refresh generation: if a newer sign-in or settings edit
  superseded `oauthGrant.id`, the stale refresh fails closed (`conflict`) without touching secrets
  or caches; if a competing refresh under the same coherent `oauthGrant.id` already rotated the
  token, the late refresh leaves the winning `(oauthGrant, refreshToken)` pair intact. When a cold or
  expired token refresh rotates `refreshToken` (or adopts a coherent competing rotation under the
  same `oauthGrant.id`), the Host propagates the coherent `(account, secret)` pair (`oauthGrant`
  and rotated `refreshToken`) to the active operation so `provenance.revision` remains coherent and
  matches `summariesFor` across routine rotation.
- **Scopes.** Microsoft: `offline_access`, `User.Read`, `Mail.Read`, `Mail.Send`, `Files.Read`,
  `Files.ReadWrite`. Google: `openid`, `email`, `https://www.googleapis.com/auth/gmail.readonly`,
  `…/gmail.send`, `…/drive.readonly`, `…/drive.file`. Operations whose scope was not chosen are
  refused before any request (`scope`).
- **Revoked consent fails closed.** A refresh answered `invalid_grant` (the user revoked the app,
  changed the password, or the grant expired) acquires the transition lock and deletes the refresh
  token, clears `oauthGrant`, and marks the account "Sign in again" only if `(oauthGrant.id,
  refreshToken)` still matches the exact generation that failed (so a delayed `invalid_grant` from
  an older token never deletes a newer sign-in or rotated token), then fails the call (`auth`);
  nothing falls back to another account.
- **Endpoints.** `https://login.microsoftonline.com/<tenant>/oauth2/v2.0/{authorize,token}`,
  `https://graph.microsoft.com/v1.0`, `https://accounts.google.com/o/oauth2/v2/auth`,
  `https://oauth2.googleapis.com/token`, `https://openidconnect.googleapis.com/v1/userinfo`,
  `https://gmail.googleapis.com/gmail/v1`, `https://www.googleapis.com/drive/v3` and
  `https://www.googleapis.com/upload/drive/v3`.

## Test-only service base URL

The Host reads `ORVLET_ACCOUNT_CONNECTORS_TEST_API_BASE_URL` only when it is an `http:` URL on
`127.0.0.1`, `localhost` or `[::1]`; it then sends Slack and Google requests to `<base>/slack/<method>`,
`<base>/google/auth`, `<base>/google/token`, `<base>/google/userinfo`, `<base>/google/gmail/v1`,
`<base>/google/drive/v3` and `<base>/google/upload/drive/v3` instead of the services (the unwired
Microsoft 365 module uses `<base>/microsoft/…`). Any other value
is ignored with a warning. IMAP, SMTP, WebDAV and S3 use the hosts the user configures, so their
tests point accounts at loopback servers directly.

## Settings → Connectors → Accounts

- The list shows each account's label, kind, identity, status (Ready, Not checked, Rejected: update
  the password, Sign in again, Error with the last message) and whether it is used in the current
  project, with **Use in this project**, **Check**, **Edit** and **Remove**.
- **Add account** chooses the kind (Mail, Slack or Google: the built kinds), then its fields and
  the secret (a password, Slack token or Google client secret field; never shown again). Saving
  makes no request. Both `save` and `setProject` serialize under the cross-process transition lock,
  and updating an existing account via `save` preserves the fresh stored `projects` list inside the
  store mutation (ignoring stale `draft.projects` on edits) so a concurrent or cross-Host `save`
  never restores a revoked project membership. **Check** snapshots `(account, secret)` under the
  transition lock before making one read (IMAP login and the status of each readable mailbox, Slack
  `auth.test` and the channels' names, CardDAV `PROPFIND`, or the signed-in Google identity; the
  SMTP server is contacted only when a message is sent) using that exact snapshotted credential, and
  commits `identity` under the transition lock only if `accounts.json` and the stored secret still
  match that pre-check snapshot (failing closed with `conflict` if another Host replaced the token
  or password or edited settings in flight). A Google account has **Sign in…**, which shows the
  preview first ("Before consent").
- The section is `packages/ui/src/settings/AccountConnectorsSection.tsx`, through
  `useAccountConnectors` and `IPlatformService.openExternal` for the browser.
- Remove asks first and deletes the account and its secret.

## Verification

- `tests/account-connectors-agent-host.test.ts`: the agent's `AccountRead` / `AccountWrite` tool
  entries → the bootstrap protocol port → the desktop Host's account service, for every operation
  of every built kind, against loopback stand-ins: IMAP (`tests/support/testImapServer.ts`: LOGIN,
  EXAMINE read-only, UID SEARCH, FETCH and UID FETCH with literals, a rejected login), SMTP
  (`tests/support/testSmtpServer.ts`: EHLO, AUTH PLAIN, MAIL/RCPT/DATA with dot-stuffing, 535),
  and Google OAuth / Gmail / Drive and the Slack Web API (`tests/support/testOAuthServices.ts`).
  It also checks that the summaries match the tool schemas, that Microsoft 365 is refused, the
  resource-scoped rule content, untrusted wrapping, Slack escaping, project scoping and Work
  offline. The agent service's routing step is reproduced in the test, not run.
- `packages/services/test/accountConnectorsOAuth.row787.test.ts`: the unwired Microsoft 365 and
  Google module of row 787 against the same OAuth stand-ins.
- Not yet covered by tests: per-client malformed-answer cases, WebDAV and S3 (not built), and the
  Settings section rendered.
- End-to-end and Electron receipts record the real paths run. Real vendor accounts (a Gmail mailbox
  with an app password, a Slack workspace, an Entra app, a Google Cloud OAuth client) are owner
  steps and are not claimed by loopback stand-ins.
