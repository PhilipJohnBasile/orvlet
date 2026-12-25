# Local secret vault: Bitwarden CLI unlock and named retrieval (row 3241)

Row 3241 of the 2026-11-05 audit: keep a local secret vault, unlock it with the user's own
Bitwarden CLI session, retrieve named secrets for approved tool calls, and never expose the stored
values in logs or model context. Related prior work: rows 2619 (pasted secrets), 3127 (agent secret
requests), 3128/3201 (1Password references), and `specs/encrypted-storage.md`.

The vault is the user's **own Bitwarden vault**, already encrypted on this Mac by the Bitwarden
CLI. Orvlet does not copy secret values into a second vault and does not keep a copy of the CLI
session. Orvlet keeps a small **index of names and field selectors** in the existing OS-backed
credential store (the same encrypted store used by the credential service), and a single Host
owner resolves one of those names through the user's `bw` executable only when an approved tool
call needs it.

## Ownership

```text
Settings → Secrets → Bitwarden vault
    └─ IBitwardenVaultService (renderer-safe: status, unlock, lock, refresh, list/add/remove, CLI path)
agent process
    └─ fillToolInputSecrets / maskToolOutputSecrets (existing approved-call route, row 2619)
          └─ interaction/requestPastedSecret (existing private stdio method)
                └─ Local Host resolvePastedSecret
                      ├─ pasted:<id> in the credential store (existing, first)
                      └─ BitwardenVaultOwner.resolveApprovedPlaceholder(id)   ← row 3241
                            └─ BitwardenCli → the user's own `bw get item <name>`
```

- **One owner per Host.** `createBitwardenVaultOwner` is created once by the Local Host assembly;
  it owns the index, the memory-only session, the value cache and the in-flight lookups. No other
  layer keeps a second accepted session, cache or index.
- **The renderer never resolves a value.** The renderer service exposes status and reference
  management only; `resolveApprovedPlaceholder` exists only on the Host owner. The `bitwarden-vault:`
  credential namespace is refused by the general renderer credential service.
- **Main owns no vault state.** Main relays native windows and does not read, hold or resolve the
  vault.

## Local index

- The index is one credential-store value, `bitwarden-vault:index` (JSON, schema version 2), holding
  at most 100 entries `{ id, name, field }` and an optional CLI path. It is encrypted at rest by the
  existing credential service exactly like every other credential value; Orvlet adds no second
  cryptographic format. Saving fails closed when OS-backed credential encryption is unavailable.
- `name` is the Bitwarden item name searched by `bw get item <name>` (1–200 printable characters,
  no leading `-`, no control characters, no surrounding whitespace).
- `field` is `password` (default), `username`, `notes`, or `custom:<field name>`.
- `id` is 16 cryptographically random hex characters allocated by the Host and saved in the encrypted index. Exact name/field lookup reuses an existing alias. The index stores references and names, never values, sessions or master passwords. Version 1 development indexes are refused without overwriting; this unreleased candidate does not migrate or silently reuse predictable aliases.
- An unreadable index is never overwritten and resolves nothing; Add and Remove fail closed until
  the user fixes or removes the credential by other means.
- Removing an entry removes the reference; it never changes anything in Bitwarden.

## Unlock (memory only)

- The user unlocks their own CLI in a terminal (`bw unlock --raw`) and pastes the returned session
  into Settings → Secrets → Bitwarden vault. Orvlet never runs `bw login`, `bw unlock`, `bw sync`,
  never asks for the master password and never handles a master password or API key.
- `unlock(session)` validates the session shape (1–4096 printable characters, no whitespace or
  control characters), runs one bounded `bw status` with `BW_SESSION` in the child environment and
  keeps the session **only in Host memory** when the CLI reports `unlocked`. `bw status` is the
  CLI's local check; a session that has gone stale since then fails closed at the first retrieval,
  which drops it. The session is never written to a file, settings, the credential store, logs,
  events, errors or the model context.
- The session expires after 30 minutes without a successful use (sliding). `lock()` clears the
  session, the value cache and in-flight lookups. Quitting the Host clears them. Turning the vault
  off is the same as Lock.
- A locked, expired, revoked or refused session fails closed: retrieval becomes unset, the owner
  drops the session and the UI says "Locked". There is no retry, no auto-login, no prompt from
  inside a tool call and no fallback to another provider.

## CLI adapter

`createBitwardenCli` (`packages/shared/src/bitwarden-cli-node.ts`) runs only:

- `bw status --nointeraction` — one bounded check of the pasted session;
- `bw get item <name> --nointeraction` — one read of the named item.

The executable defaults to `bw` on the Host's `PATH`; Settings may name an absolute or relative
path (for a Homebrew or npm install). Rules:

- Arguments are passed as an array to `execFile`, never through a shell. The session is passed only
  as `BW_SESSION` in the child environment, never in arguments (process arguments are visible to
  other local users through `ps`). Ambient `BW_*` variables are removed before the session is set.
- Reads are bounded to 10 seconds, status checks to 5 seconds, stdout to 1 MiB; on timeout or abort
  the child is killed with `SIGKILL` and reaped. No child outlives the owner. No retry and no
  parallel fallback.
- `bw get item` stdout must parse as one item matching the validated schema. Only the requested
  field (`login.password`, `login.username`, `notes`, or exactly one matching custom field) is
  returned; the item object is discarded. An empty value, a missing field, several matching custom
  fields, malformed JSON, extra output or a value over 16,384 characters is unset.
- A non-zero exit or stderr is classified only by fixed phrases (`vault is locked`, `invalid
  session`, `not found`, `more than one result`) into locked, expired, not found or unavailable.
  Raw stdout/stderr, the session and the item are never logged, returned in an error or shown in
  the UI.
- The adapter never reads the user's environment or files for a session, never dumps the vault
  (`bw list`, `bw export`, `bw sync`), and never launches `bw` without a user action or an approved
  tool call.

## Approved-call route

The existing pasted-secret route is reused exactly; there is no second placeholder syntax and no
new tool:

1. The user copies the entry's placeholder from Settings (for example
   `{{secret:0123456789abcdef}}`) into a message or asks the assistant to use that reference. The
   model, transcript, hooks and approval prompt see only the placeholder.
2. The model emits a tool call containing the placeholder. Permission checks and the approval run
   on the input with the placeholder as written
   (`specs/tool-approvals.md`, `specs/pasted-secret-vault.md`).
3. Only after the call is approved, `fillToolInputSecrets` asks the Host for each placeholder id over
   `interaction/requestPastedSecret`. The Host answers from `pasted:<id>` first, then from
   `BitwardenVaultOwner.resolveApprovedPlaceholder(id)`.
4. A vault id resolves only when the index has that opaque id, the session is unlocked and the
   bounded `bw get item` succeeds. The value is filled into the approved tool input and the tool
   output is masked back to the placeholder by `maskToolOutputSecrets`.
5. The existing egress rule still applies: a non-Bash tool that sends its input off this Mac keeps
   the placeholder; the value is never resolved for it. An unknown id, a wrong id, an unapproved
   call, a denied call, a plan-mode refusal and a call of a tool not offered to the model never
   reach the resolver.

Nothing resolves a vault value for the model prompt, a tool result before masking, an event, a log,
a persisted transcript, an error or a remote workspace.

## Mid-call Bash approval boundary

The approved Bash handler receives the filled command, but a mid-call sub-approval does not publish
it. The executor creates one call-private display projection (an exact-value replacement function,
not a resolvable map) after `fillToolInputSecrets` and before the handler runs. The network-allowlist
ask and the retry-outside-sandbox ask each build **one projected action** (input, reason and
suggested permission updates) before `PermissionRequested`; that same action feeds the broker and
therefore the event stream, its `actionDigest`, the approval UI, logs and resolution reasons.

The projection is display-only:

- The real execution request, command parser, sandbox policy, working directory and network proxy
  destination keep the filled command bytes.
- Network host matching, deny precedence, session/project grants and the persisted
  `NetworkAccess(<host>)` rule keep the exact asked host from the proxy request, never a placeholder.
  Broker-supplied edits remain ignored in favor of that exact host.
- Request ID, tool-call/session/turn identity, risk level, options policy, approval ordering,
  stale/owner checks and the one-ask-per-host queue are unchanged.
- Bash performance telemetry and its command hash use the approved placeholder command; execution
  identity and sandbox binding still use the real command bytes.

A dynamic command that prints its own arguments therefore shows the placeholder in the sub-approval,
the event stream and the digest, while the child process still receives the value.

## Bash output writer boundary

Bash output does not pass through the generic `OutputCollector`; the child writes its merged
stdout/stderr through the adapter's existing `BashFileOutput` owner. For a Bash call that filled at
least one secret, the approved handler passes a call-private output-mask capability through
`ExecutionRunOptions` (never through `ExecutionRequest`, argv, environment, events or disk). It holds
an immutable snapshot of that call's resolved entries and creates a fresh streaming masker for each
execution attempt.

- The adapter keeps the two child pipes, adds an internal shell prelude `exec 2>&1` at spawn
  construction so the command's own stderr is one byte sequence with stdout, and reads both pipes
  through one serialized writer. Shell startup and sandbox stderr arrive on the separate pipe and
  enter the same masker. Raw bytes never reach an event, progress tail or file.
- The streaming masker replaces only this call's exact values, leftmost-longest and deterministically,
  including values split across arbitrary chunks and UTF-8 sequences. A suffix that could still
  become a value is carried, not written; at EOF an unresolved suffix is discarded rather than
  leaking a partial value. An empty map is an exact passthrough and keeps the old direct-file path
  and bytes.
  An earlier unresolved prefix also defers a completed shorter match inside it, or at its start;
  chunk boundaries never select an interior or shorter value prematurely. At EOF, complete values
  beginning at the carry boundary become placeholders; any remaining ambiguous prefix is discarded.
- New masked output lives under `bash-sanitized-v1/<session>/<toolCall>-stdout.log`. Before the child
  starts, the writer writes a versioned receipt naming the exact file and a random generation; the
  receipt contains no values. Only sanitized bytes are appended. A receipt or writer failure stops
  the command through the existing failure path and discards the partial file; there is no raw
  fallback.
- The writer owns the file until the merged pipe reaches EOF, so explicit background,
  auto-background, Send now, cancellation, owner shutdown and descendants that inherit the
  descriptor keep the same lifecycle. The adapter's `close()` must not cut off a still-running
  writer. Limit enforcement counts raw bytes separately from the sanitized file, so expanding
  placeholders cannot evade the output budget.
- `TaskOutput`, background snapshots/tails/results, whole-output reduction, `ReadToolOutput` by hash,
  image output, V4 `backgroundBashOutput`, the UI background output pane and completion
  notifications read only the sanitized bytes. A marked sanitized task whose receipt cannot be
  verified returns the neutral "Historical command output is unavailable because its secret masking
  cannot be verified." and never a snapshot tail, path download or raw file. Vault lock, removal or
  refresh does not erase the active writer's already-authorized snapshot, and no reader re-resolves
  a credential.

## Migration and historical output

- `bash-sanitized-v1` is a new namespace. Historical files under the old output names are not
  relabeled, scanned, deleted or retroactively repaired; exact old values cannot be recovered after
  the call and the vault map are gone.
- Old unmarked Bash output keeps its existing behavior and bytes. Only a task marked as new
  sanitized output, or a file inside the new namespace, requires the retained receipt; a missing or
  mismatched generation fails closed for that file.
  The live content-hash index retains the sanitization marker and expected writer generation.
  Every lookup, including a restored record that has already been cached, verifies the receipt
  again before returning a path. A content hash never replaces that provenance check.
- The session transcript itself remains historical text. This repair makes no claim that old
  transcripts or old output files were sanitized.

## Failure semantics

Every failure is unset and fail-closed; nothing is retried:

| Condition | Result |
| --- | --- |
| No session, expired session, `bw lock`, revoked session, locked vault | unset; the owner drops the session and the UI shows Locked |
| `bw` missing, spawn failure, non-zero refusal, unclassified stderr | unset; no auto-install and no retry |
| Timeout, abort, output over the bound | child killed; unset |
| Item not found, search matched more than one item, missing/empty field | unset |
| Malformed item JSON, extra fields of the wrong type, value over 64 KiB | unset |
| Unknown placeholder id, entry removed, index unreadable | unset; no `bw` process starts |
| Call denied or never approved | no Host request; no `bw` process starts |

## Settings → Secrets → Bitwarden vault

A dedicated section (`packages/ui/src/settings/BitwardenVaultSection.tsx`) shows:

- Locked/Unlocked state and the session's remaining time; **Unlock** (password field, cleared after
  use) and **Lock**; **Refresh** forgets resolved values and keeps the session.
- The CLI path (default `bw`), saved through the Host owner.
- **Add a named secret**: item name, field (`password`, `username`, `notes`, custom field) and the
  generated placeholder with **Copy**; **Remove** per entry.
- Plain English that Orvlet stores only names/field selectors, never the values; values come from
  the user's own Bitwarden CLI only for an approved tool call and are never shown in the app.
- Older Hosts without the service show the section as unavailable rather than falling back to a
  generic credential read.

## Not included

- Reading, exporting or listing the whole Bitwarden vault; TOTP codes; attachments; sends.
- Bitwarden's `bw serve` HTTP API, service accounts, self-hosted server configuration changes.
- Bitwarden as an `op://`-style credential reference in provider fields (rows 3128/3201 remains a
  1Password-only route; this row uses the approved-call placeholder route).
- Remote workspaces: the Bitwarden CLI and session exist only on this Mac and are never mirrored to
  a remote host.
- Real `bw` execution in tests: a disposable stand-in executable and encrypted test state are used.

## Verification

- `packages/shared/test/bitwarden-cli.row3241.test.ts` — validators, alias stability, field
  extraction, malformed/missing/duplicate fields, locked/expired/refused stderr, no retry, a real
  stand-in `bw` process (arguments, `BW_SESSION` only in the environment, non-zero exits, timeout
  and child termination, output bound), and no value/session in any result.
- `packages/services/test/bitwardenVault.row3241.test.ts` — the single owner over a disposable
  OS-encrypted credential store (AES test cipher): reference-only persistence, no session or value
  on disk, add/list/remove bounds, unreadable index fail-closed, memory-only sliding session, Lock
  and Refresh, unknown/wrong id, locked/revoked/expired retrieval, no value or name in logs, and
  the renderer-safe projection.
- `tests/bitwarden-vault-approved-call.row3241.test.ts` — the real tool executor: a denied call
  never asks the vault; an approved call fills only at the handler and masks the output; an egress
  tool outside the shell keeps the placeholder; the approval prompt, events, logs and result carry
  the placeholder, never the value; a locked session leaves the placeholder.
- `tests/bitwarden-vault-bash-approval.row3241.test.ts` — the real executor, real Bash handler and
  real network/sandbox approval ports: both mid-call asks carry the placeholder in broker, event,
  reason, suggestions and digest while the execution command carries the value; session/project
  answers persist the exact host; deny executes no retry.
- `packages/shared/test/pasted-secrets-stream.row3241.test.ts` — the streaming masker: arbitrary
  chunk and UTF-8 splits, overlapping/identical values and EOF carry.
- `apps/orvlet-cli/packages/adapters/test/bash-sanitized-output.row3241.test.ts` — the real adapter:
  explicit background, auto-background and Send now, split stdout/stderr, live and finished bytes,
  TaskOutput without a resolver, descendant descriptors, cancellation, failure, raw limits, two
  isolated values, zero-map compatibility and receipt failure closed.
- `packages/ui/test/bitwardenVaultSettings.row3241.test.tsx` — the Settings section: locked state,
  Unlock passes the session once and clears the field, Lock/Refresh/Add/Remove/Copy, and no value is
  rendered.
- Runtime qualification (not claimed by these tests): a real unlocked `bw` on a controlled fixture
  account, then the same approved-call path in Electron. The coordinator owns that lane.

## Security review repair contract

The Host allocates each new reference a cryptographically random 16-hex alias, independent of its name and field; the encrypted index preserves it across restarts. Adding an existing exact name/field returns its existing alias. The browser-safe shared contract has no Node built-in dependency. Returned CLI items must match the exact configured item name before any field is selected. Every invocation passes the documented global `--nointeraction` flag (https://bitwarden.com/help/cli/), and values are bounded to the existing 16,384-character secret response contract. Refresh, Lock, path changes, entry removal and Unlock advance an owner generation so late reads cannot restore cleared values or satisfy a newer lookup. These changes do not access a real user's vault or grant remote Hosts access to the local vault.

The public service descriptor and interface live in the browser-safe `bitwardenVaultContract.ts`; the Node owner and CLI adapter are never value-imported by the renderer or service barrel.

Vault availability requires the explicit `desktop_local_host` runtime surface and refuses `desktop-attached-remote` authority. Other Hosts register only a renderer-safe unavailable projection; they create no vault owner, load no index, run no CLI, and cannot resolve a vault placeholder. Pasted-secret handling remains available through its existing owner.

Concurrent first index reads share one in-flight load. A delayed earlier credential read must never replace an index committed by Remove or another mutation. A lookup rechecks its owner generation after selecting the CLI and before invoking it, so an invalidated read cannot start under a replacement owner configuration.

The shared approved-call executor also masks thrown failures before all failure sinks, including nested cause/context, while retaining Core error classification. This is the same owner/path used by pasted secrets; Bitwarden adds no parallel executor or failure pipeline.

A service response with `available: false`, or the RPC owner’s explicit `Unknown channel` error from an older Host, renders the unavailable state and offers no unlock or entry-management actions. Other transport failures retain the normal retryable error presentation.

The Settings hook binds loaded status and reference names to the exact service instance. Old replies cannot update a replaced Host view. Unlock and mutations remain disabled until that exact Host has positively reported local availability; a pasted CLI session must never be sent speculatively to an unknown or remote Host.
