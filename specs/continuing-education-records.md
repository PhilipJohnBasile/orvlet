# Continuing-education activity records and accredited-provider handoff

Parity row 1525 (`specs/openai-announcement-parity-2025-2026.md`, "Additional workflow contracts").

A person keeps reviewable records of their own learning activities on this Mac, exports the
evidence they select, and can hand eligible activity to a continuing-education provider they
choose. Credits appear only from a receipt that the provider signed. Orvlet never claims that any
provider is accredited: the only provider adapter shipped is a clearly labelled **local test
provider** that is not accredited and whose credits are not real credits. Connecting a genuinely
accredited provider is an owner step (an account with that provider and its published interface).

## Ownership

- **Domain model (pure):** `packages/shared/src/continuing-education-records.ts`. States,
  validation, the store file schema, deterministic export, the reviewed handoff payload with a
  stable digest and dedupe key, duplicate refusal, receipt reconciliation, expiry and revocation,
  and a patient-identifier check. No I/O.
- **Single owner of state:** the Local Host service `IContinuingEducationService`
  (`packages/services/src/continuing-education/`, channel `ServiceChannels.ContinuingEducation`).
  One private file `{dataRoot}/continuing-education/records.json`, changed under its file lock and
  written atomically (`withFileLock`, `atomicWritePrivateTextFile`). A damaged file fails closed:
  it is never overwritten and every call reports that it is damaged.
- **Provider adapters (pluggable):** `ContinuingEducationProviderAdapter` in
  `packages/services/src/continuing-education/providerAdapters.ts`. An adapter has a `kind`,
  `describe(baseUrl)`, `submit(provider, payload)` and `status(provider, dedupeKey)`. The registry
  holds exactly one kind, `orvlet-local-test-provider-v1`. Adding a real provider means adding an
  adapter for its published interface; no code path marks a provider accredited.
- **UI:** `packages/ui/src/continuing-education/ContinuingEducationDialog.tsx`, opened from the
  command palette ("Continuing education…") through the project-authoring request
  (`kind: "continuing-education"`). It calls the service through
  `useOptionalBaseWorkspaceServices().continuingEducationService` and saves exports through
  `IPlatformService.saveFile`. Main owns nothing here.
- The records belong to the person on this Mac, not to a project: they are not workspace-scoped and
  are never merged across Hosts. A desktop-attached remote window has no access to this Host's
  file (the service is reached only through the local window's own Host).

## Records and evidence

- A record has a question, the learning activity, evidence items and an append-only history.
  Creating one needs no account and no network.
- An evidence item has a label, an optional note (the evidence text), the source revision it came
  from (for example a commit or document revision), whether it is **selected** for submission and
  whether it **contains patient information**. The service sets `authorizedForExternalSubmission`
  to `false` for every item: there is no flow that authorizes patient information to leave this Mac.
- Editing (question, activity, evidence) is allowed only in `draft` and `rejected`. A record that is
  pending, submitted, confirmed or revoked keeps its evidence exactly as it was sent; the frozen
  payload is also stored with each submission, so "what was sent" stays reviewable.
- **Patient information:** the patient-identifier check (`findPatientIdentifiers`) flags text that
  looks like a medical record number, a date of birth, a patient name label, a phone number, an
  email address or a national identifier. A flagged evidence item is marked as containing patient
  information when it is saved. The question and activity are checked too; flagged text there makes
  the record unsubmittable until it is edited.

## Export

`exportRecord({ recordId, evidenceIds })` returns a deterministic JSON document
(`format: "orvlet.continuing-education.v1"`) with the record, its history, its submissions and
credit, and only the evidence the person ticked for export. Evidence that contains patient
information is never exported; the number left out is stated (`omittedEvidenceCount`). The window
saves the text with the platform save dialog; nothing is uploaded.

## Providers

- `addProvider({ baseUrl })`: only loopback URLs (`127.0.0.1`, `[::1]`, `localhost`) are accepted
  for the local test provider. The Host reads the provider's descriptor once
  (`GET {baseUrl}/descriptor`), requires `protocol: "orvlet.ce-test-provider.v1"`, and pins its
  Ed25519 public key. The stored provider is always `accredited: false`, `testOnly: true`, whatever
  the descriptor says. The dialog labels it "Local test provider — not accredited, credits are not
  real".
- `supported` in the domain model means "has an installed adapter and a pinned key"; it never means
  accredited.

## Submission state machine

States: `draft`, `pending`, `submitted`, `confirmed`, `rejected`, `revoked`. Expiry is computed at
read time and is not a stored state.

```text
draft ──submit──▶ pending ──provider acknowledged──▶ submitted ──signed receipt──▶ confirmed
  ▲                │  ▲                                  │                         │
  └──cancel────────┘  └──retry (same dedupe key)          └──provider rejected──▶ rejected ──edit+submit──▶ pending
                                                                                   confirmed ──signed revocation──▶ revoked
```

Event order for `submit({ recordId, providerId, reviewedDigest })`:

1. Under the file lock: build the payload from the stored record; refuse when the digest differs
   from the one the person reviewed (`stale_review`), when the payload is a duplicate of an earlier
   submission to the same provider (`duplicate_receipt`), when no evidence is selected, or when
   selected evidence or the text contains patient information. Append a `pending` submission with
   the frozen payload and move the record to `pending`. Write.
2. Outside the lock: one `POST {baseUrl}/submissions` with a 10 s timeout. The dedupe key is the
   idempotency key.
3. Under the lock again, and only if the record still has that pending submission (a stale answer
   is dropped):
   - acknowledged (also when the provider answers `duplicate: true` with its existing submission
     id, for example after a restart during step 2): record the provider's submission id, move to
     `submitted`;
   - the provider refused the payload (4xx with a reason): move to `rejected` with the reason;
   - unreachable, timeout or 5xx: stay `pending` with `lastError`. Nothing retries on its own.

`retryPending({ recordId })` repeats steps 2–3 for the pending submission; the person starts it.
`cancelPending({ recordId })` moves a pending record back to `draft` and keeps the submission entry
as `cancelled`. If the provider had already received it, a later identical submit is still a
duplicate from the provider's side and is acknowledged idempotently.

`refreshStatus({ recordId })` asks `GET {baseUrl}/submissions/{dedupeKey}` once:

- `received`: no change;
- `rejected` with a reason: `submitted → rejected`;
- `confirmed` with a receipt: the Host verifies the receipt (below); only then
  `confirmCreditFromReceipt` runs with `authoritative: true`;
- `revoked` with a signed revocation: verified the same way, then `revokeCredit` keeps the original
  credit and adds `revokedAt`.

A provider that is unreachable during a refresh leaves the record unchanged and reports it.

### Authoritative receipts

A receipt is `{ body, signature }`; `body` is
`{ kind: "receipt", receiptId, providerId, dedupeKey, payloadDigest, creditAmount, creditUnit, expiresAt, issuedAt }`
and `signature` is the Ed25519 signature (base64) of the canonical JSON of `body`, checked against
the key pinned when the provider was added. The Host refuses a receipt whose signature, provider,
dedupe key or payload digest does not match the submission. A revocation is
`{ kind: "revocation", receiptId, providerId, dedupeKey, revokedAt, reason }`, signed the same way.
A model output, a chat, an evaluation score or anything typed in the dialog never sets a credit:
the service has no call that accepts a credit amount.

Credits from the local test provider are shown as "Test credit (not accredited)".

## Restart

Everything is in the one file: records, history, frozen payloads, pending submissions with their
last error, provider pins and credits. After a restart a pending record is still pending and the
person can retry; a confirmed, expired or revoked credit reads the same as before.

## Local test provider (fixture)

`tests/fixtures/continuing-education-test-provider.mjs` is a loopback HTTP server that implements
`orvlet.ce-test-provider.v1`, generates its own Ed25519 key, records every payload it receives,
answers duplicates idempotently, and has test-only admin endpoints (`POST /admin/decide`,
`POST /admin/revoke`) that the tests use to accept, reject and revoke. It is not part of the app.

## Executed

See `docs/parity-workstreams/receipts/ledger-close-20261017/row1525.md` for the commands and pass
counts of the latest run.

## Not covered (owner step)

- A genuinely accredited provider: an account, its published submission and receipt interface and
  an adapter for it, and a real credit confirmation. A fixture is not acceptance.
