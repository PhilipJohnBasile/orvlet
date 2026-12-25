# Direct editable Google Docs and Slides export (ledger row 1577)

Creates a native, editable Google Docs document or Google Slides deck in a Google account the
user connected under `specs/account-connectors.md`. It is distinct from `specs/google-drive-export.md`
(files copied into a Drive-for-desktop folder), from opening a URL and from a screenshot.

## Scope of this slice

`@orvlet/shared/google-workspace-export` is pure, transport-injected and runtime-validated:

- `googleDocumentSchema` / `googleDeckSchema`: bounded structured content (headings, paragraphs
  with bold/italic/code/link runs, bulleted and numbered lists; slides with title, body bullets).
- `compileDocsRequests` / `compileSlidesRequests`: deterministic Docs / Slides `batchUpdate`
  requests. Text is inserted once, so UTF-16 style ranges are exact.
- `exportToGoogleWorkspace`: the orchestrator. Steps, in order:
  1. Account check: Drive `about.get` must return the connected account's identity, otherwise
     nothing is created (`accountMismatch`).
  2. The transfer scope (account, destination folder, title, kind, content hash, request id) is
     written to the journal as `creating` BEFORE any request.
  3. Native creation through Drive `files.create` with the Google Docs or Google Slides MIME
     type (never a file upload or conversion) and an optional destination folder.
  4. The remote id is journaled (`created`), then content is written with one `batchUpdate`.
  5. Readback (`documents.get` / `presentations.get`) compares text, paragraph styles, bullets
     and slide placeholders with the plan. Only a matching readback is `verified`.
- Duplicate safety: the journal key is account + request id. Two exports of the same key at the same
  time are never both allowed to create: an in-process in-flight claim answers the second call
  `inProgress` before any request, and the journal's atomic `begin` (create-if-absent) makes a second
  Host process lose the race the same way (it sees the `creating` record and answers `uncertain`). A repeated request with a
  `created`/`filled`/`verified` record reuses the remote id and never creates again. A create
  whose answer was lost (network error, timeout, 5xx, malformed body) is `uncertain`: no hidden
  retry; the result tells the caller to check Drive, and a new create requires the explicit
  `acknowledgeUncertain` flag. A definite 4xx failure is `failed` and safe to retry.
- Nothing is silently retried and nothing is uploaded elsewhere. Requests go only to the three
  Google API origins (overridable in tests by an explicit `endpoints` option).

## Host wiring (this change)

```text
Settings -> Connectors -> Google Docs and Slides  --IGoogleWorkspaceService-->  Local Host
agent tool ExportGoogleWorkspace --interaction/googleWorkspaceExport-->           (OAuth tokens, journal,
                                                                                   exporter, Google APIs)
```

- **Own OAuth client, no vendor app.** The user enters the client ID and client secret of their own
  Google Cloud OAuth client of type "Desktop app" (same rule as `specs/account-connectors.md`). The
  secret is stored in the Host credential file under `google-workspace:client-secret`, the refresh
  token under `google-workspace:refresh-token`; both namespaces are refused by the renderer's
  credential service. Orvlet ships only the public endpoint and scope names.
- **One scope.** `https://www.googleapis.com/auth/drive.file` only: Orvlet can see and edit just the
  files it creates (or the user opens with it). It cannot read the rest of Drive. With this scope a
  destination folder must be one the app created or was given; a folder Google hides answers 404 and
  the export fails with nothing created. No destination means My Drive.
- **Consent before contact.** **Sign in...** first shows, without contacting anything: the client ID,
  the authorization endpoint, the scope in plain English, the loopback redirect address and what the
  account will be allowed to do. Only **Continue in browser** starts the sign-in; **Cancel** makes no
  request. The flow is the authorization code with PKCE (S256) and a random `state` through the
  system browser and a one-time listener on `127.0.0.1` (ephemeral port, `/callback`, 10 minutes, one
  code). The signed-in identity is read from Drive `about.get` and stored with the refresh token. A
  `state` mismatch, an error answer, an answer without a refresh token or without the scope, or a
  timeout ends the sign-in and saves nothing.
- **Access tokens** live in Host memory, are refreshed when within a minute of expiry, and a refresh
  answered `invalid_grant` deletes the refresh token and shows "Sign in again" (fail closed).
- **Agent tool `ExportGoogleWorkspace`** (`kind` `document` or `deck`, the structured `content` of the
  model above, optional `folderId`, optional `requestId`, optional `acknowledgeUncertain`). It asks
  every time in every mode, Full access included, offers no "always" choice and is denied in Plan mode.
  The approval names the Google account (the signed-in identity), the kind, the title, the
  destination and the number of blocks or slides, and shows the content outline. A denied call
  sends nothing and contacts nothing. The default request id is derived from the session and the
  content, so an identical repeat in the same task reuses the earlier file instead of creating a
  second one; a new `requestId` asks for another copy on purpose.
- **Availability.** The tool is offered in the Full tool profile of main tasks only (not Compact or Minimal profiles, and not in subagent children, which cannot be asked for approval). On a Host without the connection it answers `unavailable`.
- **Host checks.** The Host refuses a workspace that is not this runtime's own, a remote workspace,
  Work offline, a missing sign-in, and an account whose Drive `about` identity differs from the stored
  one (nothing created).
- **Journal.** `{data root}/google-workspace/export-journal.json` (version 1, mode 0600, atomic write
  under a file lock, at most 1,000 newest records). It survives restart: a repeated request id reuses
  the created file or reports the uncertain create. An unreadable journal is kept aside as
  `export-journal.json.unreadable-<time>` and exports are refused until it is resolved (fail closed:
  without it Orvlet cannot know whether a file already exists). Delete All Data removes it.
- **Test-only base URL.** `ORVLET_GOOGLE_WORKSPACE_TEST_API_BASE_URL` is honoured only when it is an
  `http:` URL on `127.0.0.1`, `localhost` or `[::1]`; the Host then uses `<base>/auth`, `<base>/token`,
  `<base>/drive/v3`, `<base>/docs/v1` and `<base>/slides/v1`, and completes the browser step of the
  sign-in by requesting the authorization URL itself (no system browser opens). Any other value is
  ignored with a warning. No other behaviour differs.
- Nothing contacts Google at startup, on a timer, or after a failure; there is no retry.

## Content boundaries

Tables, images and speaker notes are not compiled. They are refused explicitly: the schema is strict,
so a block of an unknown type (`table`, `image`) or a slide field `notes` fails validation with the
unknown key named, and nothing is created or dropped silently.

## Not claimed

- Behaviour against real Google (editor-opened fidelity, a destination folder under `drive.file`,
  consent screens, quotas, two-account isolation) needs the owner's Google account and OAuth client.
  Local and real-app runs use a loopback stand-in written by Orvlet and prove only Orvlet's side of the
  protocol.
