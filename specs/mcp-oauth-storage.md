# MCP OAuth sign-in storage

MCP servers reached over HTTP or SSE may require an OAuth sign-in (discovery, dynamic client
registration, PKCE authorization, code exchange and refresh; `apps/orvlet-cli/packages/adapters/src/mcp/oauth*.ts`).
The sign-in records (the registered client, the tokens, the discovery state and a pending
authorization) are secrets. They are kept only in OS-backed storage or, when the user chose or allowed it (`credentialStore` setting, `specs/provider-credentials.md` 'Credential store backend'), in the passphrase-protected encrypted file; when neither is available a
sign-in fails before any client is registered, and nothing is written in plaintext.

## Records

- Every record key starts with `mcp:oauth:<hash>:`, where the hash covers the server name, URL,
  client id, scope and redirect path (`createCredentialKeyPrefix`), so a changed server needs a new
  sign-in.
- The records live in the shared credential file (`{dataBaseDir}/.orvlet/v2/credentials.json`)
  under its file lock, like other credentials (`specs/cli-credential-compatibility.md`). Lock files
  of the sign-in lease and the refresh lock sit next to it.

## Desktop: the Host's store

- An agent that runs under a Host (the desktop's Local Host) keeps its MCP OAuth records through
  the Host: the protocol server registers a requester (`setMcpOAuthHostRequester`) and the MCP
  adapter's default store sends every read and change as `interaction/mcpOAuthCredentials`
  (`@orvlet/shared/mcp-oauth-credentials`).
- The request is `loadMany { keys }` or `mutate { guard?, set?, delete?, deleteIfEqual? }`, at most
  16 keys, each starting with `mcp:oauth:`, values at most 64 KiB. The Host refuses any other key,
  validates the request at runtime and applies a `mutate` under the credential file lock: a guard
  that does not hold exactly its value changes nothing; otherwise `set`, `delete` and the
  compare-and-delete entries are applied in one write. This keeps the adapter's compare-and-delete
  semantics (a stale transaction never deletes a newer sign-in).
- The Host encrypts with its OS-backed cipher (`enc:os:v1:`, Electron `safeStorage` through Main;
  `specs/standalone-desktop.md`) before taking the lock. A Host without OS encryption answers
  `ok: false` and nothing is written.
- A record the Host cannot decrypt reads as absent (the user signs in again); it is never returned
  as a token.
- A remote workspace's agent is refused: its sign-ins stay on that host, never in this Mac's store.
- Values are never logged; failures report a fixed message.

## Standalone CLI: a Keychain-held key

- Without a Host (`orvlet mcp login`, the terminal UI, `orvlet -p`, `orvlet exec`) the adapter
  uses the shared credential file with a Keychain-keyed cipher
  (`apps/orvlet-cli/packages/adapters/src/auth/keychain-cipher.ts`): a random 256-bit key is stored
  once as the generic password `Orvlet CLI credentials` / `credential-key-v1` in the macOS login
  Keychain, and each record is AES-256-GCM encrypted with it (`enc:kc:v1:`). The key is created
  with `security -i` reading the command from stdin, so it never appears in a process list; an
  existing item is never replaced (a concurrent creator wins and both use its key).
- With backend `encrypted-file` (or `auto` when the Keychain is unavailable and a passphrase is supplied) the 256-bit key lives in the passphrase-wrapped key file instead of the Keychain; records keep the `enc:kc:v1:` format.
- Nothing is derived from machine data. On Linux, or when the Keychain cannot be read, new writes
  fail closed with "OS credential storage is unavailable".
- What this protects against: a copy of the credential file (a backup, a synced folder, another
  account or machine) is useless without the key in this user's login Keychain. It does not protect
  against other programs running as the same user: the Keychain item was created by
  `/usr/bin/security`, which its access list trusts, so any same-user process can run
  `security find-generic-password` and read the key without a prompt. The desktop's store
  (`safeStorage`) has the same same-user boundary, with the Orvlet app in the access list instead.
- Older records (`enc:v1:`, historical plaintext) stay readable through the legacy read-only
  cipher; a record in another store's format (`enc:os:v1:` from the desktop) reads as absent.
- Test seam: with `ORVLET_ENV=test` the Keychain is replaced by the folder named in
  `ORVLET_TEST_KEYCHAIN_DIR`; with `ORVLET_ENV=test` and no folder there is no store at all.
  Tests never reach the real Keychain.

## Reconnect and sign-in again

- Reconnect: an MCP server whose stored access token is near expiry is refreshed before use; a 401
  refreshes and retries once; a failed refresh (revoked grant) starts a new authorization, which
  the desktop shows as **Open authorization** and the CLI prints.
- `orvlet mcp logout <name>` removes every `mcp:oauth:` record of that server from the store in
  use (the Keychain-keyed file, or the Host's store under the desktop), so the next connection or
  `orvlet mcp login <name>` signs in again. Other servers' records and other credentials are kept.
  It reports how many records it removed ("Signed out of “x” (6 saved sign-in records removed)." or
  "“x” had no saved sign-in; nothing was removed.").
- The records are found by the key the agent derives when it connects (server name, URL, client id,
  scope, redirect path). `mcp/signOut` derives it from the server as Settings shows it and also from
  the agent's own configuration of that name (`createConfig` for the workspace), and removes both
  sets, so a difference between the two views never leaves the connected sign-in behind. The result
  is `{ signedOut, removed }`, and Settings says which.
- Settings → MCP shows **Sign out** on enabled URL servers that can sign in (no fixed
  Authorization header, no client credentials). It sends `mcp/signOut` (the server's name, URL,
  transport and non-secret OAuth settings) through `IMcpSyncService.signOutWorkspaceMcpServer` to
  the workspace's MCP status agent, which removes the records from its store (the Host's store,
  reached back through `interaction/mcpOAuthCredentials`). Connections keep their leases: the
  list's refresh pings the server, the request without a token gets 401, the connection reconnects
  and a new sign-in starts, which the list shows as **Open authorization**.

## Sign-in consent

- An `authorization_code` OAuth configuration may carry `signInConsent: "ask" | "allowed"`. Absent
  keeps the behavior above. MCP servers created from a user-owned preset are saved with `"ask"`
  (`specs/mcp-presets.md`); the user can also set it in the server's JSON.
- With `"ask"`, the adapter's single interactive-authorization entry point
  (`runInteractiveOAuthAuthorization`, used by connection and by tool-call recovery) returns before
  taking the sign-in lease: no discovery, no dynamic client registration, no PKCE verifier, no
  callback listener and no authorization URL. The connection fails with
  `failureKind: "oauth_consent_required"`. The adapter runs both in the desktop's agent and in the
  standalone CLI and does not know which, so its error message names the way to allow the sign-in in
  each: `orvlet mcp login <name>`, or **Allow sign-in** in Settings → MCP in the app (the desktop shows
  its own text for this failure kind and the message only as technical details; the CLI shows the
  message). Stored records for the same key are still used, and a
  refresh with a stored refresh token is still allowed (it registers nothing and opens nothing).
- `signInConsent` is not part of the record key, so allowing sign-in keeps any earlier sign-in.
- Settings → MCP shows **Allow sign-in** for that failure when the server's authorization-code
  settings carry any consent other than `"allowed"`, read the same way as the desktop's conversion
  (`readMcpOAuthSignInConsent`), so a hand-typed `"Ask"` is not a dead end. After confirmation it writes
  `signInConsent: "allowed"` through the acknowledged MCP settings write and refreshes the status; the
  sign-in then proceeds as above and shows **Open authorization**. `orvlet mcp login <name>` treats the
  command itself as consent for that run and leaves the configuration unchanged.
- The session protocol schema and the CLI configuration schema accept only these two values (the CLI
  refuses an entry with any other value). The desktop's conversion to the session protocol reads an
  unrecognized value as `"ask"`, so a mistyped value never turns into "no consent needed".
- **Plugin MCP servers.** Plugin OAuth resolution (`apps/orvlet-cli/packages/adapters/src/plugins/mcp-oauth.ts`
  and `mcp.ts`) preserves and validates `signInConsent` on `authorization_code` configurations (after
  resolving non-sensitive templates such as `${user_config.*}`). Only `"ask"` and `"allowed"` are
  accepted; any non-string or unrecognized value fails closed and disables that plugin MCP server with
  an error diagnostic rather than dropping the consent requirement. User-owned restrictions take
  precedence over permissive plugin defaults or declarations (user plugin `options` override manifest
  `userConfig` defaults, and user MCP server entries override plugin MCP server entries of the same
  name). In `McpAdapterAuthorization`, `runInteractiveOAuthAuthorization` reads consent through
  `readMcpOAuthSignInConsent`, so any unrecognized value that reaches the adapter fails closed as
  `"ask"` (`oauth_consent_required`) before lease acquisition, discovery, registration, callback
  listener startup, or authorization URL emission.
- Inline external-agent MCP OAuth sign-in actions surfaced on timeline warnings (`specs/composer-and-thread-ergonomics.md`) follow the same explicit-consent and no-credential-fabrication boundary: validated `https://` or loopback URLs open in the user's browser only on user click, and Orvlet-managed MCP sign-ins delegate to `mcpOAuthCredentialHost` without storing external-agent tokens.

## Verification

- `apps/orvlet-cli/packages/adapters/test/keychain-cipher.test.ts`: the Keychain-keyed cipher with
  a stand-in backend creates the key once, round-trips, never writes plaintext, keeps legacy records
  readable, reads other formats as absent, fails closed without a backend, and resolves no real
  Keychain under `ORVLET_ENV=test`.
- `packages/services/test/mcpOAuthCredentialHost.test.ts`: the Host store encrypts with the injected
  OS cipher, refuses non-MCP keys at the schema, applies guards and compare-and-delete atomically,
  and reads undecryptable records as absent.
- `tests/mcp-oauth-host-store.test.ts`: the full sign-in (discovery, registration, PKCE, exchange,
  refresh, 401 retry) against the local OAuth MCP fixture, with the adapter's store talking to the
  Host store through the validated request, and sign-out.
- `apps/orvlet-cli/packages/bootstrap/test/mcp-sign-out.test.ts`: `mcp/signOut` removes exactly that
  server's records and keeps the connection's lease.
- `apps/orvlet-cli/packages/cli/test/mcp-oauth-e2e.test.ts`: the shipped `orvlet mcp login` signs in
  with the stand-in Keychain, stores only `enc:kc:v1:` records, reconnects without a browser, and
  `orvlet mcp logout` removes the sign-in.
- `apps/orvlet-cli/packages/adapters/test/plugin-mcp-oauth-consent.test.ts`: full plugin-to-adapter
  OAuth path with `signInConsent: "ask"`, asserting zero discovery requests, zero dynamic client
  registration, zero localhost callback listener startup, and zero authorization-URL emissions prior
  to consent; user-owned restrictions taking precedence over permissive plugin defaults/overrides;
  invalid `signInConsent` failing closed; and `"allowed"` proceeding cleanly.

## Pre-registered client (row 1799)

For an MCP server that does not support dynamic client registration the user supplies a client id
and secret. The client id is part of the server's `oauth` settings (`type: "authorization_code"`,
`clientId`), the **secret is kept only in the OS-backed credential store** (the desktop Host's store
or the standalone CLI's Keychain-keyed file) under `<server key prefix>:client_secret`; it is never
written to a configuration file.

- `orvlet mcp login <name> --client-id <id> [--client-secret-stdin]` writes the id into the server's
  entry (an existing `oauth` block keeps its other keys), stores the secret read from standard input
  (or `ORVLET_MCP_CLIENT_SECRET`; never a command-line argument), then runs the normal browser
  sign-in. A server whose entry already holds a plaintext `clientSecret` is refused with a message to
  remove it. `--client-secret-stdin` needs `--client-id`.
- When the adapter connects a server with a `clientId` and no `clientSecret` in its entry it reads
  the stored secret and uses it in memory: no registration request is made, the authorization URL
  carries the client id, and the token endpoint authenticates with HTTP Basic (`client_secret_basic`).
  A secret written in the entry still wins (existing behavior).
- Sign-out removes tokens and discovery state but keeps the client secret, so the next login needs no
  flags. Without an OS credential store, storing the secret fails closed (nothing is written).
- Verification: `apps/orvlet-cli/packages/cli/test/mcp-oauth-preregistered.test.ts` (the shipped CLI
  bundle against an OAuth fixture with no registration endpoint and Basic client authentication;
  stand-in Keychain folder under `ORVLET_ENV=test`).
