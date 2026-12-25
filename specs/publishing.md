# Publishing to destinations the user owns

A user can publish a conversation or an artifact to a place they own and control: a secret GitHub
gist under their own GitHub account, or a folder they chose (for example a Git working copy that
serves GitHub Pages, a Google Drive for desktop folder, or iCloud Drive). Orvlet runs no sharing
service, has no default destination, and never uploads without an explicit **Publish** click on a
preview of exactly what will be sent. Every publication can be revoked from Orvlet.

This covers `/share` (a conversation to a secret gist), conversation share links, artifact
publishing and export to a Google Drive for desktop folder. Local export
(`specs/conversation-export.md`) is unchanged.

## Destinations

The Publish dialog lists destinations and has **Add destination…** and a remove button, which asks
for confirmation (removing a destination deletes nothing already published). There are
none until the user adds one.

- **GitHub gist** (`kind: "gist"`, host `github.com` or a GitHub Enterprise host the user types).
  Authentication is the Host's GitHub authentication of `specs/github.md`, in the same order:
  GitHub CLI (`gh` with an argument array, no shell, the same non-interactive environment), else
  the token the user saved in Orvlet for that host. Orvlet never reads `gh`'s token file and never
  asks for a token for this feature separately. Gists are **secret** (unlisted); there is no public
  option.
- **Folder** (`kind: "folder"`): an absolute folder chosen with the native folder picker, an
  optional display name and an optional **base URL** (for example the GitHub Pages URL of a
  repository folder). Orvlet writes files into it and does nothing else: it does not commit,
  push or sync. If a base URL is set, the link of a publication is `baseUrl + relative path`;
  otherwise the link is the file path.
- **Suggested folders.** The add dialog lists Google Drive for desktop folders it finds locally
  (`~/Library/CloudStorage/GoogleDrive-*/My Drive`, directories only, no network request) as
  one-click folder destinations named "Google Drive (<account folder>)". Drive for desktop
  uploads what lands there; Orvlet does not talk to Google.
- Destinations are stored by the Local Host in `<orvlet data root>/publishing/v1/destinations.json`
  (runtime-validated, atomic writes, mode 0600). They hold no secrets. For a remote workspace the
  dialog still uses the Local Host's publishing service; only the files come from the workspace's
  own host (the artifact store or the conversation rows).

## What can be published

- **Conversation** (`/share` in the composer, the task menu's **Publish…**, the command palette
  **Publish conversation…**; like export they dispatch a window request that the session pane
  showing the task answers, `packages/ui/src/publishing/publishRequests.ts`): the redacted Markdown
  and HTML renderings of
  `specs/conversation-export.md` (the same rows, redaction and HTML policy), as `conversation.md`
  and `conversation.html`.
  Both files are **read-only snapshots** (`specs/conversation-export.md`, "Read-only snapshot"): they
  state when they were taken and that they do not update when the task continues.
- **Artifact** (artifact pane **Publish…**): the files of the version on screen (entry and
  captured assets from the artifact store), under their relative paths. Markdown and Mermaid
  artifacts are published as their source files.
- **Benchmark receipt** (Settings → Local models → Orvlet Engine card, **Publish receipt…** after a
  benchmark, `specs/orvlet-engine-runtime-parity.md`): subject `{ type: "benchmark", model,
  createdAt }`, files `benchmark.json` (the receipt: numbers, the model id and format, the load
  settings and this Mac's chip, memory and macOS version; the receipt's local file path is left
  out). Only the fields the receipt format defines are published (fields a newer engine adds are
  left out until reviewed). Engine model and draft ids are catalog ids (`orvlet/…`, Hugging Face
  repositories, `lmstudio/…`, `library/<folder>/<path inside it>`), never absolute paths; an id that
  nevertheless looks like a path (`/…`, a UNC `\\server\share` or `//server/share` path, `~`, a
  drive letter, a `file:` URL in any case, backslashes, or a relative path with `.` or `..`
  segments) is published as `local model <last component>` in the files, title and subject
  (`publishableModelId`) and `benchmark.md` (a one-page summary of the same numbers). A receipt never contains prompt
  or answer text. There is no community server and no default destination: it goes only to a gist
  or folder the user added, once per **Publish**, like any other publication
  (`packages/shared/src/benchmark-publication.ts`).

## Preview, secret scan and confirmation

- **Everything sent is scanned, not only file contents.** The title (a conversation's title is
  often its first prompt) is redacted before it becomes the gist description, the folder name or
  the base-URL link, and its replacements count like any other. File names are never rewritten: a
  name that contains a secret-like value or a home folder path is refused with "rename it first".
- The preview shows the title exactly as it is sent (for a gist, the description) and **every
  file** in its own section with its redacted text; a text longer than 20,000 characters says how
  many more characters are sent and has **show all**. Binary files say "binary, not scanned or
  shown".

- The Publish dialog shows the destination, every file name and size, the exact text of each text
  file (first 20,000 characters shown), and the result of the secret scan.
- **Token counts**: a JSON number (or null) under a key on an allow list of known usage counts,
  limits, rates and times (`promptTokens`/`prompt_tokens`, `outputTokens`, `cachedTokens`,
  `maxOutputTokens`, `timeToFirstTokenMs`, `generationTokensPerSecond`, `tokenCount`, …;
  `TOKEN_COUNT_KEYS` in `feedbackPrivacy.ts`) is a measurement and is not redacted. Every other key
  that mentions a token is redacted, whatever its value: a bare `token`, `verificationToken`,
  `deviceToken`, `pinToken` (a numeric one-time code is a secret), `accessToken`, `apiTokens`,
  `userTokens`, ….
- **Secret scan**: every text file passes `redactSecretText`
  (`packages/shared/src/secret-text-redaction.ts`). Conversations are always published redacted.
  For an artifact whose files contain findings, the dialog shows the count per file and Publish is
  disabled until the user chooses **Publish with N values replaced by [REDACTED]**; there is no
  option to publish the unredacted values. Binary files are not scanned and are listed as such.
- Limits: at most 100 files and 10 MiB per publication; a gist file is at most 1 MiB of text (an
  artifact with a binary file cannot go to a gist and says so).
- Nothing is sent until **Publish**. Cancel sends nothing. There is no background retry: a failure
  shows the error and the user may press Publish again.

## Publishing and revocation (Host)

`IPublishingService` (Host, `packages/services/src/publishing/`) owns destinations and the
publication records in `<orvlet data root>/publishing/v1/publications.json`
(`{ id, destinationId, kind, subject: { type: "conversation", taskId } | { type: "artifact",
taskId, artifactId, versionHash }, title, link, target, files: [{ path, sha256 }], createdAt,
revokedAt? }`).

- **Gist answer check**: the returned id must be a gist id and `html_url` must be an `https`
  link on `gist.github.com` (github.com) or on the Enterprise host itself; otherwise the new gist is
  deleted and the publish fails, so no other link is ever stored or opened.
- **Gist publish**: `gh api --method POST gists --input <file> --hostname <host>` with
  `{ description, public: false, files }` in a private temporary file that is removed afterwards
  (or `POST <api>/gists` with the saved token). When `gh` reports it is not signed in and a token is
  saved, the token is used once. The record keeps the gist id and
  `html_url`; the link is the `html_url`.
- **Gist revoke**: `gh api --method DELETE gists/<id>` (or `DELETE <api>/gists/<id>` with the
  token). A `404` means it is already gone and is recorded as revoked.
- **Folder publish**: files go to `<folder>/<slug>-<yyyy-mm-dd>[-n]/`, created with exclusive
  creation, never overwriting. The record keeps each file's SHA-256.
- **Folder revoke**: deletes exactly the files the record lists, only when each file is still a
  regular file (not a symbolic link) whose real parent folder is inside the published folder, and
  still has the recorded SHA-256; a subfolder replaced by a link is never followed and its files are
  reported as kept, then removes the directory if it is empty. A changed file is left in place and
  reported ("changed since it was published; not removed").
- The dialog's **Published** list shows the subject's records with **Copy link** and **Revoke**
  (with a confirmation naming what is deleted); a new publication shows its link with **Copy link**
  and **Open** (http(s) links only, in the default browser). Revoked records stay listed as
  revoked.
- Nothing is published or revoked by the agent: there is no agent tool for it. `/share` only opens
  the dialog.

## Failure semantics

- `gh` missing and no token: "Install GitHub CLI or add a GitHub token in Settings → Git" and
  nothing is sent.
- A publish that fails after a gist was created (for example while writing the record) deletes the
  new gist before reporting the error, so no unlisted gist is left without a record.
- A missing or unwritable folder fails before writing anything.

## Verification

- `tests/benchmark-receipt-publish.test.ts`: the receipt files (numbers and settings, no local
  path, no redaction of token counts), no request before **Publish** and exactly one gist request
  (fake `gh`) carrying the previewed text after it, a folder destination receiving the two files
  once, and credential-like token fields still redacted.

- `packages/services/test/publishing.test.ts`: destinations validation; Drive folder detection in a
  temporary home; conversation and artifact payloads; secret scan counts and forced redaction;
  gist publish and revoke through a fake `gh` on `PATH` (argument array and stdin recorded) and
  through a fake GitHub API server on `127.0.0.1` with a token; folder publish (no overwrite,
  hashes) and revoke (unchanged files removed, changed file kept); rollback of a created gist.
- `packages/services/test/publishingRealGhCli.test.ts` (skipped when `gh` is not installed): the
  installed GitHub CLI, not a script imitating it, driven by the publishing service against a
  scripted GitHub REST API. `gh` reaches it through `http_unix_socket` in an isolated
  `GH_CONFIG_DIR` for the host `github.localhost` (served by `gh` at `http://api.github.localhost/`)
  with a synthetic `GH_TOKEN`; the user's `gh` configuration and keyring are never read. It checks
  the secret gist body (`public: false`, redacted content, the description), the token header and
  host `gh` sends, revoke through `DELETE gists/<id>`, a 404 on revoke recorded as revoked, a
  rejected credential reported as sign-in guidance with nothing recorded, the saved-token fallback
  after `gh`'s own 401, and an unexpected link deleted and refused, all with `gh`'s real output and
  exit codes.
- `packages/ui/test/publishDialog.test.tsx`: nothing is sent before Publish; the redaction
  confirmation gates Publish; revoke asks first; the conversation payload is the redacted Markdown
  and HTML export.
- A real publish and revoke of a secret gist with the user's own GitHub account is a manual check;
  report the owner, secret/unlisted status and revocation evidence when it is run. A development run
  on 2026-09-30 published a synthetic two-file conversation, confirmed the authenticated owner and
  `public: false`, revoked the gist through Orvlet and confirmed GitHub returned 404. This does not
  qualify the packaged or released app.
