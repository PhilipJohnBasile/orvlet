# Wave 5 services remainders (rows 1515, 1480, 1526)

## Row 1515 — Swift LAN gateway per-HTTP-request passkey enforcement

Extends `specs/passkey-shared-access-row1515.md` and `specs/orvlet-engine-lan-sharing.md`.

- The engine control channel gains an optional `passkey` block on `lanSharingStart`
  (`{required, sessions: [{tokenHash, expiresAt}]}`) and a `lanSharingPasskeySessions`
  request (`{lanPasskey: {...same...}}`) that replaces the running gateway's session set and
  is remembered for the next start. `tokenHash` is the base64url SHA-256 of the session token
  (the only form Main stores); raw tokens never reach the engine. At most 256 sessions; a
  malformed hash is refused as invalid input.
- While `required` is true, every LAN-mode HTTP request must carry, in addition to the LAN
  key, an `x-orvlet-passkey-session` header whose value hashes to a listed, unexpired
  session. Missing, unknown, revoked (removed by a sync) or expired sessions answer 401
  with reason `passkey`. Session tokens are redacted from the engine log. While `required`
  is false (the default, and whenever the block is absent) the gateway behaves exactly as
  before. The key gateway (loopback API keys) is unaffected.
- Main is the lifecycle owner: `PasskeySharedAccess.gatewaySessions()` derives the sync
  payload from the sealed store (enabled flag; sessions neither revoked nor expired whose
  credential is not revoked). `orvletEngineLanSharing.startWith` includes it at start, and
  every passkey mutation that can change the set (sign-in, recovery redeem, session or
  credential revocation, gating toggle) pushes `lanSharingPasskeySessions` after the sealed
  store is saved; `view()` re-pushes when the payload changed since the last successful
  push, so a missed push converges. Expiry needs no push: the gateway checks `expiresAt`
  per request. A push to a stopped engine is a no-op (the start payload carries the state).
  Push failures are logged, never silently treated as applied.

## Row 1480 — in-app producer for `CreateDocument` `trackedRevisions`

Extends `specs/docx-tracked-revisions-row1480.md` and `specs/document-skills.md`.

- `CreateDocumentInputSchema` (`@orvlet/contracts`) gains an optional `trackedRevisions`
  field validated by the shared `trackedRevisionInputSchema`
  (`@orvlet/shared/docx-tracked-revisions`) — the same schema-valid gate the renderer and
  the writer already enforce. The tool description tells the agent to supply it when the
  user asks for a Word draft with tracked changes: source paragraphs as keep/insert/delete
  segments with author and date. The agent calling CreateDocument is the in-app producer;
  no other code invents revision content.
- The handler accepts `trackedRevisions` only for `.docx`. When present it is the document
  body: the file is written with `buildTrackedRevisionDocx` (so the produced file itself
  carries `w:ins`/`w:del`, comments and formatting fixes) and `content` is not required.
  When absent, behavior is exactly as before. Invalid revision data is refused by schema
  validation before any bytes are written, and `trackedRevisions` with a non-docx
  extension is refused with a plain input error.
- The existing renderer gate is unchanged: the export button appears only when the tool
  input's `trackedRevisions` parses against the shared schema.

## Row 1526 — per-tool-call parent approval in the two-provider coordinated run

Test-only extension of `tests/coordinated-subagents.row1526.test.ts` (product code changes
only if the approval routing actually fails): the beta child (second loopback provider)
makes one `Bash` tool call during its ask. The run confirmation is answered with plain
Allow (never the full-access option), so the child's tool call must surface as its own
permission interaction on the parent session, be approved through that parent panel, run,
and its output must reach the beta model before it answers. The test records every
permission interaction it answers and asserts one of them is the child's tool call (not
only the run confirmation), alongside the existing identity and result assertions.
