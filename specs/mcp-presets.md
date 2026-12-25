# User-owned MCP connection presets

## Goal

A user can keep MCP connection presets they chose themselves: import a preset file, review its
entries, save the ones they select, and later start a new MCP server from a saved preset. Every saved
preset shows where it came from. Orvlet ships no preset catalog, contacts no catalog, and saving or
listing presets never adds, enables or connects an MCP server. A server created from a preset asks for
explicit consent before Orvlet performs any OAuth dynamic client registration (DCR) or PKCE sign-in
for it.

## What a preset is

A preset is a saved, reviewable template for one MCP server: a suggested server name, an optional title
and description, the connection (`stdio` command, arguments and environment, or an `http`/`sse` URL with headers and non-secret OAuth settings), the names of values that were left out
because they looked secret, and its origin. A preset is not a server: it is never handed to an agent,
never appears in the MCP server list and has no enabled state, tool approvals or sign-in records.

## Ownership

- The Local Host owns the saved presets. They live in `{dataRoot}/mcp-presets/presets.json`
  (`~/.orvlet/mcp-presets/presets.json`; a private file written atomically under a file lock). There is
  no other copy: the renderer reads them through `IMcpSyncService` (`listMcpPresets`,
  `inspectMcpPresetFile`, `saveMcpPresets`, `deleteMcpPreset`) of the local Host, using the
  `useMcpPresets` hook, and re-reads the list after every change. A remote workspace's Host is not
  involved; presets belong to this Mac.
- Parsing, validation and the preset-to-draft mapping are pure functions in `@orvlet/shared`
  (`packages/shared/src/mcp-presets.ts`). File reading, hashing, staging and storage are in the Host
  service (`packages/services/src/mcp-sync/mcpPresetStore.ts`).
- The MCP server configuration remains owned by the existing MCP settings persistence
  (`specs/mcp-settings-persistence.md`). Presets only prefill its form.

## Import and review

- Entry point: Settings → MCP → **Add from** → **Presets** → **Import preset file…** (a file picker on this Mac).
  The Host reads the chosen file once (a regular file of at most 1 MiB), computes its SHA-256 and
  parses it. Nothing is saved yet; the review is staged in Host memory for 30 minutes (at most three
  reviews at a time) and identified by an inspection id.
- Accepted formats (runtime-validated with zod):
  - Orvlet preset file: `{ "orvletMcpPresets": 1, "source"?: { "name"?, "url"? }, "presets": [ {
    "name", "title"?, "description"?, "server": { ... } } ] }`.
  - The common `mcpServers` map used by other MCP clients: `{ "mcpServers": { "<name>": { ... } } }`.
- At most 100 entries. A server is `stdio` (non-empty `command`, string `args`, string `env`) or
  `http`/`sse` (`url`, string `headers`; `streamable-http` and `streamableHttp` mean `http`; the
  type is inferred from `command`/`url` when absent). A working folder (`cwd`) is ignored with a
  warning because the server form cannot keep it. A URL must be `https://`, or `http://` on a loopback
  host (`localhost`, `127.0.0.1`, `[::1]`), and must not contain a user name or password; any other URL
  rejects that entry. OAuth settings are kept only
  for `authorization_code` (`clientId`, `clientName`, `scope`, `redirectPath`); a `client_credentials`
  entry is rejected because it requires a stored secret.
- An entry that fails validation is listed with its reason and cannot be selected. Fields Orvlet does
  not use (for example another client's `disabled`, `autoApprove` or `alwaysAllow`) are ignored and
  named in the entry's warnings: a preset never carries tool approvals, enabled state or permissions.
- **Secrets are never stored in a preset.** The rules err on the side of removing a value; every
  removed value is named in the preset's `secretInputs`, for the user to enter when using the preset.
  Values that are already empty or a placeholder (`${NAME}`, `$NAME`, `<name>`, optionally after
  `Bearer `) are kept. Removed are:
  - the value of a header whose name contains `auth`, `token`, `secret`, `password`, `passwd`,
    `credential`, `cookie`, `signature` or `key` (for example `Authorization`, `Proxy-Authorization`,
    `Cookie`, `X-Auth`, `X-Api-Key`, `Ocp-Apim-Subscription-Key`); the value becomes empty;
  - the value of an environment variable whose name contains `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`,
    `KEY`, `CREDENTIAL`, `AUTH`, `COOKIE`, `SESSION` or `SIGNATURE`; the value becomes empty;
  - the value of a `--flag=value` or `--flag value` argument whose flag contains `token`, `secret`,
    `password`, `passwd`, `credential`, `auth`, `cookie`, `signature` or `key`; it becomes `<flag>`;
  - in any other argument: a header `Name: value` with a credential header name, which becomes
    `Name: <Name>` (an `Authorization` scheme such as `Bearer` is kept). An argument counts as a
    header after a header flag (`-H`, `--header`, `--headers`, `--…-header`, or inline as
    `--header=Name:value`, as `mcp-remote` takes it) or when written with a space after the colon;
    `keycloak:26` or `localhost:8080` alone is not a header. An assignment `NAME=value` (as
    `docker run -e` takes it) with a credential variable name becomes `NAME=<NAME>`;
  - in the server URL and in any URL inside an argument, environment value or header value: query
    and fragment parameters whose name contains `auth`, `token`, `secret`, `password`, `pwd`,
    `credential`, `cookie`, `signature`, `key` or `session`, or is `sig` or `code` (the value becomes
    empty); a URL password, such as a database connection string's (it becomes `<password>`); and the
    user name of an `http`, `https`, `ws` or `wss` URL without a password, which is how tokens are
    commonly embedded (it becomes `<user>`). A server URL with a user name or password is rejected;
  - anywhere in an argument, environment value, header value or the server URL, text shaped like a
    well-known access token (`ghp_…`, `gho_…`, `ghu_…`, `ghs_…`, `ghr_…`, `github_pat_…`, `glpat-…`,
    `xoxb-…` and the other Slack prefixes, `sk-…` with upper case and digits, `sk_live_…`/`rk_live_…`
    and their test forms, `AKIA…`, `AIza…`, `ya29.…`, and JSON Web Tokens); it becomes
    `<access token>`;
  - an OAuth `clientSecret` (`secretInputs` entry `OAuth client secret`).

  A declared `signInConsent` is ignored: consent comes from the user, never from a file. The review
  and the saved-preset list show only these scrubbed values.
- The suggested server name is normalized to lowercase `a-z`, `0-9`, `_` and `-` (like MCP Registry
  drafts); the original name is kept as the title when it differs.
- The review lists each entry with a checkbox, unselected by default. Only the selected, valid entries
  are saved, and only from the staged review: the file is not read again, so what was reviewed is what is
  saved. An expired or unknown review is refused ("The preset file review expired. Import the file
  again."), and nothing is written.

## Provenance

Each saved preset records `origin`: `kind: "file"`, the file name (not its folder), the SHA-256 of the
file bytes, the entry's name in the file, the import time and, when the file declares one, its
`source` name and `https://` URL, labelled **declared by the file, not verified**. The preset list shows
this on every preset (for example "From team-mcp.json · SHA-256 1a2b3c4d5e6f · imported 2026-10-08 ·
entry “docs”"); the server form opened from a preset shows the same origin above the form.

The preset id is derived from the file hash and the entry name, so saving the same entry from the same
file again replaces that preset instead of duplicating it; a changed file is a different origin and
saves as a separate preset.

## Using and deleting a preset

- **Use** opens the existing new-server form prefilled from the preset (the same path as an MCP
  Registry or Bonjour draft). It lists the values the user still has to enter (`secretInputs`). Nothing
  is saved, started or connected until the user reviews the form and presses **Save**; the saved server
  is an ordinary user or project MCP server.
- A URL server created from a preset that has no fixed `Authorization` header, or that has OAuth
  settings, is saved with `oauth: { "type": "authorization_code", …, "signInConsent": "ask" }` (see
  below). The form keeps this in its OAuth field (visible in JSON mode), and the note above the form says
  that Orvlet will ask before any sign-in.
- The rule is applied again to the configuration that **Save** actually writes
  (`withMcpPresetSignInConsent` in `packages/shared/src/mcp-presets.ts`, called by Settings → MCP for a
  new server opened from a preset), because the user may have changed the form: a URL server without a
  fixed `Authorization` header and without OAuth settings (for example after removing the header that
  was left out as a secret, to sign in with OAuth instead), with authorization-code settings whose
  `signInConsent` is missing or unrecognized, or with OAuth settings the agent cannot use (which it
  drops, so its default sign-in would run) is saved with `signInConsent: "ask"`. A `"allowed"` the user
  typed in JSON mode, client-credentials settings, a kept `Authorization` header and command servers
  are saved as entered.
- The form has no OAuth field. When a preset's OAuth `clientSecret` was left out, the note above the
  form says to switch to JSON and add `"clientSecret"` inside `"oauth"`.
- **Delete** removes only the preset after confirmation. Servers created from it are not affected.

## OAuth sign-in consent

`signInConsent` is an optional field of an `authorization_code` OAuth configuration
(`specs/mcp-oauth-storage.md`, "Sign-in consent"):

- Absent: unchanged behavior.
- `"ask"`: before OAuth discovery, dynamic client registration, the PKCE authorization request or any
  browser sign-in, the agent stops. The connection reports `failureKind: "oauth_consent_required"`,
  Orvlet has registered no client and created no authorization URL. A sign-in already stored for the
  same server is still used and refreshed; refreshing registers nothing.
- `"allowed"`: the user consented; the sign-in proceeds as before, and the authorization page still
  opens only when the user presses **Open authorization**.

Settings → MCP shows **Allow sign-in** on a server reporting `oauth_consent_required` whose
authorization-code settings carry a consent other than `"allowed"` (read like the agent reads it, so a
hand-typed `"Ask"` also offers it). It asks for
confirmation (naming the server URL and what will happen), saves `signInConsent: "allowed"` through the
acknowledged MCP settings write, and refreshes that server's status, which then shows **Open
authorization**. A failed write changes nothing and is shown as an error. `orvlet mcp login <name>` is an
explicit sign-in command: it counts as consent for that run only and does not change the file.

## Restart, network and catalog boundaries

- Orvlet ships no presets and no preset catalog; a new profile has an empty preset list.
- Listing presets reads only the local file. Starting the app, opening Settings or the Presets dialog,
  importing, saving or deleting presets makes no network request and starts no MCP server. After a cold
  restart the saved presets and their origins are listed exactly as saved.
- A preset file that cannot be read or parsed is reported, never overwritten: saving and deleting refuse
  with "The saved MCP presets could not be read; nothing was changed." until the user repairs or removes
  the file.

## Verification

- `tests/mcp-presets.test.ts`: parsing both formats, rejection reasons, secret removal (including the
  probe of header arguments, URLs in arguments, `docker -e NAME=value`, database connection strings,
  URL fragments, credential headers without a well-known name and bare access tokens, both in the
  parse result and in the Host store's file), ignored fields, consent never imported, loopback-only
  `http`, name normalization, draft mapping with `signInConsent: "ask"`, the consent rule applied to
  the saved configuration (`withMcpPresetSignInConsent`); the Host store's staged review,
  selected-only save, idempotent ids, expired-review refusal, delete, unreadable-file preservation,
  and a cold restart through the default `{dataRoot}/mcp-presets/presets.json` (no path passed) with a
  new service instance that lists the same presets and origins with no fetch and no MCP server
  configuration written.
- `tests/mcp-oauth-sign-in-consent.test.ts`: against the local OAuth MCP fixture, `signInConsent: "ask"`
  stops before discovery, registration and authorization (`oauth_consent_required`, no
  `/.well-known`, `/register`, `/authorize` or `/token` request, nothing written to the sign-in store,
  and a message that names both `orvlet mcp login <name>` and Settings → MCP);
  `"allowed"` signs in; a stored sign-in still works under `"ask"` and a revoked one asks again; the
  protocol and CLI schemas accept only `"ask"` and `"allowed"`, and the desktop conversion reads any
  other value as `"ask"`; `orvlet mcp login` and **Allow sign-in** record consent without changing
  other settings, and **Allow sign-in** is offered for a hand-typed value the agent reads as `"ask"`.
- `packages/ui/test/mcpPresetsDialog.test.tsx`: opening the dialog only lists saved presets; import
  shows the review with origin and rejected entries, nothing is selected by default, only the selected
  entry is saved, the saved row shows its origin, **Use** hands over a draft whose OAuth settings ask for
  consent; the draft note shows origin and the consent rule; **Allow sign-in** appears only for a server
  reporting `oauth_consent_required`.
- `packages/ui/test/mcpPresetsSettingsFlow.test.tsx`: a rendered Settings → MCP with the real Host preset
  store, the real MCP settings store and Main's real MCP configuration writer (in a temporary home):
  **Presets** → **Import preset file…** → review → **Save selected** → **Use** → the prefilled form;
  removing the header that was left out and pressing **Save** writes `signInConsent: "ask"` to
  `~/.orvlet/cli/config.json`; the agent (a stand-in that applies the session protocol schema and the
  consent rule) receives `"ask"` and reports `oauth_consent_required`; **Allow sign-in** → confirm writes
  `"allowed"` and the refresh shows **Open authorization**. A preset whose OAuth client secret was left
  out shows the JSON-mode instruction, and the secret entered in JSON mode is saved with `"ask"`.
- The full Settings flow in the app (Presets button, system file picker, review, **Use** → form →
  **Save**, **Allow sign-in** → **Open authorization** against a real OAuth server, and an app restart)
  needs a source Electron run with a freshly built agent bundle; it is not claimed by these tests.

## Adding a preset from chat (row 2618)

The agent can add one of the user's **saved** presets by name with `app_install_mcp_preset`
(`specs/app-control-tools.md`; group `settings`, so every call asks the user first). The input is only
`{ name }`, matched case-insensitively against a saved preset's name or title; there is no field for a
secret, a command or a URL, so the model can neither choose nor see connection details or secrets.

- The window looks the name up in the local Host's saved presets (`listMcpPresets`). An unknown name
  fails with the list of saved names; a remote workspace fails because presets belong to this Mac.
- On a match it opens Settings → MCP with the same prefilled new-server form as **Use** in the
  presets dialog (`mcpPresetToServerDraft`, sign-in consent rule unchanged). Saving that form is the
  one confirmed step that adds the server (enabled, like any new server); the user enters any secret in
  the form, where it is stored through the credential store like every MCP secret.
- The tool result says the form was opened and that nothing is installed until the user confirms.
- Verified by `tests/app-control-contract.test.ts`, `packages/ui/test/appControlCommands.test.ts`,
  `packages/services/test/appControlHost.test.ts`, `apps/orvlet-cli/packages/core/test/app-control-tools.test.ts`.
