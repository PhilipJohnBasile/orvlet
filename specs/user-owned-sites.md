# User-owned sites with per-viewer data (row 1508, re-scoped)

## Goal

A user builds a static web app or dashboard on this Mac, previews it, and deploys and updates it
to a destination they own: a local folder (for example a Git working copy that serves GitHub Pages,
or a synced folder) or their own server over SFTP. The data the page shows comes from the user's
own local sources and is rendered into the site at publish time, so the published files never hold
a live credential or a connection to the source. Viewers are authenticated without any identity
provider: each viewer gets their own passphrase, the page decrypts in the viewer's browser, and each
viewer receives only the data sections the user granted them. Revoking a viewer re-encrypts the
site with new keys; revoking the site deletes it.

Orvlet operates no hosting, no accounts and no viewer directory. Nothing is uploaded except by an
explicit `publish`, `viewer revoke` or `revoke` command.

## Surface and storage

- `orvlet site` (`apps/orvlet-cli/packages/cli/src/site-command.ts`, engine in `src/site/`).
- State: `<storage root>/sites/v1/` (`ORVLET_STORAGE_DIR` or `~/.orvlet`; 0700, files 0600, atomic):
  `destinations.json`, `sites.json` (site records, viewers, publications with every file's
  SHA-256) and `viewer-keys.json` (each viewer's wrapping key, encrypted with the Keychain-keyed
  credential cipher of `specs/mcp-oauth-storage.md`; without OS credential storage a passphrase
  viewer cannot be added and nothing is written). Passphrases are printed once and never stored.

## The site folder

A folder with `orvlet-site.json`:

```json
{ "name": "Regional sales", "entry": "index.html",
  "data": [
    { "id": "orders", "source": { "kind": "csv", "path": "data/orders.csv" } },
    { "id": "pipeline", "source": { "kind": "sqlite", "path": "/Users/me/crm.sqlite",
      "query": "SELECT region, stage, SUM(amount) AS amount FROM deals GROUP BY 1, 2" } },
    { "id": "notes", "source": { "kind": "json", "path": "notes.json" } } ] }
```

- `entry` and every asset are inside the folder (no `..`, no symbolic link leaving it).
- Data sources are `csv`/`tsv` (rows as objects keyed by the header), `json` (any JSON value) and
  `sqlite` (one read-only `SELECT` or `WITH` statement on a database opened read-only). A source
  path may be outside the folder: it is the user's own data on this Mac. Section ids match
  `^[A-Za-z][A-Za-z0-9_-]{0,63}$`; at most 32 sections and 20 MiB of rendered data.
- The page reads its data from `window.ORVLET_SITE_DATA[<id>]`; a section a viewer was not granted
  is absent (not empty).

## Build and preview

`orvlet site build <folder> [--json]` and `orvlet site preview <folder> [--open]` produce one
self-contained HTML file:

- local `<script src>`, `<link rel="stylesheet" href>` and `<img src>` references are inlined
  (images as data URLs; at most 200 assets and 20 MiB in all); a missing asset fails the build;
- references to other hosts are kept and listed as **external references** in the report (the
  viewer's browser will fetch them; nothing in the published data depends on them);
- every data section is rendered from its source now, and the report lists each section's source
  kind, row count and size, plus each source's SHA-256 (the source path and query are kept only in
  the local record, never in the output);
- the **secret scan** (`redactSecretText`) runs over the page and every rendered section; findings
  are counted per file or section. `publish` refuses while there are findings unless
  `--redact`, which publishes the values replaced by `[REDACTED]`; there is no way to publish them.
- `preview` writes the plaintext build to `<storage root>/sites/v1/previews/<site slug>/index.html`
  (this Mac only) and prints its path and the report; `--open` opens it in the default browser.

## Destinations

- `orvlet site destination add-folder <name> <folder> [--base-url URL]`: an existing absolute
  folder. Orvlet writes files and does nothing else (no commit, push or sync).
- `orvlet site destination add-sftp <name> --host H --user U --path /absolute/remote/base [--port P]
  [--identity-file F] [--known-hosts F] [--ssh-config F] [--base-url URL]`: the user's own server,
  reached with the system OpenSSH `sftp` client in batch mode (argument arrays, no shell,
  `BatchMode=yes`, `StrictHostKeyChecking=yes`: the server's host key must already be in the user's
  known hosts or the given file; Orvlet never accepts a new host key on its own). The SSH key or
  agent is the user's; no password is stored or typed through Orvlet.
- `destination list [--json]`, `destination remove <name>` (deletes nothing published).

## Access

`orvlet site create <folder> --destination <name> --access link|passphrase [--slug S]` records a
site. The site's remote folder is `<base>/<slug>-<link id>/` where the link id is 128 random bits
(base32), so the URL is unguessable; the link is `baseUrl + path` when the destination has a base
URL, otherwise the path.

- **link**: the plaintext page; anyone with the link can view it (like a secret gist).
- **passphrase**: the page is a static loader with the encrypted site inline:
  - every publish draws a new random AES-256-GCM key for the app (the built page without data) and
    one per data section;
  - each viewer has a random 16-byte salt and a wrapping key derived from their passphrase with
    PBKDF2-SHA-256 (600,000 iterations); the viewer's entry holds, encrypted under that key, the
    app key and only the keys of the sections granted to them;
  - in the browser, the loader derives the key with WebCrypto, tries the viewer entries, decrypts
    the app and the granted sections, injects `window.ORVLET_SITE_DATA` and renders the page. A
    wrong passphrase shows "That passphrase does not open this site." and nothing else.
- `site viewer add <site> --label L [--sections a,b]` generates a passphrase (24 random base32
  characters in groups of four), prints it once and takes effect at the next publish. Without
  `--sections` a viewer gets every section. `site viewer list <site>` shows labels, sections and
  state, never keys.

## Publish, update and revoke

- `orvlet site publish <site> [--redact] [--json]` builds, scans, encrypts (passphrase sites) and
  deploys. An update replaces the site in place: each file is uploaded to a partial name in the
  site folder and renamed over the old one (SFTP `posix-rename`; a local rename), `index.html`
  last, then files of the previous publication that are no longer part of the site are removed.
  Each publication is recorded with its files' SHA-256 and a passphrase site's viewers and
  sections. A passphrase site with no active viewer is refused.
- `orvlet site viewer revoke <site> <viewer>` marks the viewer revoked, forgets their wrapping key
  and republishes at once with new keys, so the revoked passphrase no longer opens the published
  files. When that was the last active viewer, the site is taken down instead (as `revoke`). A copy
  a viewer already saved cannot be recalled; the command says so.
- `orvlet site revoke <site>` deletes exactly the files of the last publication: for a folder, each
  only when it is still a regular file inside the site folder with the recorded SHA-256 (a changed
  file is kept and reported); for SFTP, each recorded name in the site folder (SFTP gives no cheap
  way to hash a remote file, so a remote file is removed by name). The folder is
  removed when empty. The record stays, marked revoked.
- `orvlet site list [--json]` and `orvlet site show <site> [--json]` print sites, links, viewers
  and publications.

## Failure semantics

Exit codes 0 / 1 (input, build or transfer error) / 3 (refused: secret findings without
`--redact`, no active viewer, unknown host key). A failed upload leaves the previous publication's
`index.html` in place (the new one is renamed last) and removes the partial files it can; there is
no background retry. Errors name the file, never data values.

## Non-goals

Server-side code, an identity provider, live data connections from the published page, analytics
of viewers, recall of copies already downloaded, and hosting provided by Orvlet.

## Acceptance

- Built-CLI test (`apps/orvlet-cli/packages/cli/test/site-command.row1508.test.ts`): a dashboard
  folder with a CSV, a JSON and a SQLite source; build report, inlined assets and external
  reference; secret findings refused and `--redact` published; folder destination link site;
  passphrase site to an unprivileged loopback `sshd` (`tests/support/unprivilegedSshd.ts`, enabled
  with `ORVLET_TEST_SSHD=1`) opened in headless Chromium through a loopback static server: viewer A
  sees both sections, viewer B only the granted one, a wrong passphrase is refused; the published
  bytes contain no source path, query or secret; an update shows changed data; revoking B makes B's
  passphrase fail while A's still works; revoking the site removes the files (HTTP 404).
