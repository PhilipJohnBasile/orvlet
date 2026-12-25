# Audit log

## Goal

One record, across local and remote hosts, of which tools the agent was allowed or denied and which
tools ran, that cannot be changed afterwards without it showing. Warp's orchestration control plane
keeps unified audit logs of its agents; Splash (Inco AI) signs its audit trail with local Ed25519
keys. Orvlet does both locally: nothing is sent anywhere, and there is no organization or account.

## What is recorded

The agent that runs a task appends to the audit log of **the machine it runs on** (its session
store, `cli/db/db.sqlite`, table `audit_log`), from its session events
(`core/src/runtime/methods/audit-recording.ts`):

| Event | Entry |
| --- | --- |
| `permission_resolved` | `approval`, `allowed` or `denied` |
| `permission_denied` (a rule or mode denied without asking) | `approval`, `denied` |
| `tool_call_result` | `execution`, `completed` |
| `tool_call_error` | `execution`, `failed` or `cancelled` |

Each entry has the time, the task id, the project path and identity
(`workspaceIdentity?.trim() || workspacePath`), the remote session id for a remote workspace, the
tool name and call id, the outcome, and the SHA-256 of the tool input's canonical JSON. **The input
itself, reasons and outputs are not stored**: the audit log never holds text that the transcript (or
encrypted storage) protects. A tool that runs without a prompt has only its execution entry.
Temporary chats (`specs/temporary-chat.md`) record nothing. A failed append is logged
(`audit_log.append_failed`) and never stops a tool.

## Chain and signatures

- `hash = SHA-256(prevHash + "\n" + JSON([seq, time, sessionId, workspacePath, workspaceIdentity,
  remoteSessionId, kind, toolName, toolCallId, outcome, inputDigest, keyId]))` with `prevHash` of the
  first entry 64 zeros. Appends run in an immediate SQLite transaction, so several agent processes
  sharing the store keep one linear chain.
- `signature` = Ed25519 over the hash bytes (software key) or ECDSA P-256 with SHA-256 over the hash
  bytes (Secure Enclave key), `keyId` = the first 16 hex characters of SHA-256 of the public key
  (SPKI DER).
- **Hardware-backed key (macOS).** When the bundled `orvlet-audit-signing` helper can use the Secure
  Enclave, the Host signs every entry with a non-exportable Secure Enclave P-256 key, and the agent
  only ever receives its public key (`specs/audit-log-secure-enclave-v153.md`). The owner decided on
  2026-10-17 (row 1291) that this satisfies the "hardware-backed Ed25519" criterion, since the Secure
  Enclave cannot hold Ed25519 keys. An existing software key is rotated out (its public key stays
  trusted for older entries). Without the Secure Enclave the software key below is used and reported
  as such (`signingBackend`, `signingNotice`, shown in Settings); a Host that already has a hardware
  key never falls back to software when signing fails: the entry is kept unsigned and fails strict
  verification.
- **The software key.** The Host owns one Ed25519 key per machine in Orvlet's credential store under
  `storage:audit-signing-key` (sealed with the Keychain-held Safe Storage key on macOS; the renderer's
  credential RPC cannot read the `storage:` namespace). It is created on first use
  (`services/src/audit/auditSigningKey.ts`). An agent asks its own Host for it once over its private
  stdio pipe (`interaction/requestAuditSigningKey`) and keeps it in memory. The plain `orvlet` CLI has
  no Host: its entries are chained but unsigned. A remote host's agent asks the remote Host, so
  each machine signs its own log.
- **Verification** recomputes the chain from the first entry: a changed field, a removed or
  reordered entry, or a signature that does not match its entry fails. It does not stop at the first
  problem: it checks every entry and reports every problem (at most one per entry, in log order;
  `problems` lists the first 100 and `problemCount` counts all), so one unsigned entry cannot hide a
  change further on. After a break it continues from each entry's own `prevHash`, so every later
  entry is still checked on its own. The first problem is also returned as `firstInvalidSeq` and
  `problem`, and any problem makes the result fail. **With the machine's key** (the Host's `audit/verify`, or `orvlet audit verify
  --public-key`) verification is strict: every entry must be signed with that key. An unsigned entry
  fails ("not signed … written without this machine's Orvlet host, for example by the plain orvlet
  CLI, or its signature was removed"), and so does an entry signed by another key, because a program
  that can write the database could otherwise strip or replace every signature and recompute the
  chain. Consequence: entries the plain CLI appended to a store the desktop also uses make the log
  fail from that entry on; that is correct, they cannot be told apart from forged ones. Without a
  key (`orvlet audit verify` alone) only the chain is checked and the command exits 3, never
  "verifies".
- **The anchor (removed newest entries).** After each signed append the agent reports the new head
  `{ seq, hash, keyId, signature }` to its own Host (`interaction/recordAuditHead`, best effort). The
  Host keeps the newest head signed with its key in its credential store (`storage:audit-anchor`,
  next to the key, sealed like it; `createAuditAnchorStore`), a different file from the database.
  Sandboxed commands can write neither; a command that runs outside the sandbox (Full access, an
  allowed escape) can write both (see Limits). An older head never replaces a newer one, and a head not signed with its key
  is refused. The Host's **Verify** asks the agent for the hash at the anchored position
  (`anchorSeq` → `anchorHash`) and fails when the log ends before the anchor ("newer entries were
  removed", including an emptied log) or holds a different entry there ("the log was replaced")
  (`checkAuditAnchor`; these problems are added to any the chain check found). The result carries
  `anchoredSeq`. `orvlet audit verify` has no Host and
  cannot check the anchor; it says so.
- **A missing record.** Every entry is signed with the Host's key and every signed append is
  reported, so a log with signed entries and no record means the record was deleted: Verify fails
  ("… no record of its newest entry: the record was deleted (or the entries were written before
  the host kept one)"). The report is best effort and asynchronous, so a Verify in the moment after
  the very first entry can fail this way until the report arrives.
- **Limits: what the log cannot prove.** The record lives in Orvlet's credential file
  (`~/.orvlet/v2/credentials.json`), which a program running as the user can write exactly like the
  database, without the Keychain. Such a program can:
  - delete the database, or empty it and delete the record: the log then looks new (no entries,
    no record) and verifies;
  - put back an older copy of the database together with an older copy of the credential file:
    the older record matches the older log, so removing everything written since is not detected;
  - remove entries appended after the last report that reached the Host (a report lost when the
    agent died).
  With the Keychain's Safe Storage key (after the user allows access) it can also read the signing
  key and forge entries and records. The log is evidence against changes to one file by programs
  that do not also restore Orvlet's credential file, and against copies of the database, not a
  boundary against a program running as the user. Key creation is serialized across the Hosts of
  all windows (a lock file next to the credential store), so they always share one key.

## Reading it

- Agent methods `audit/list` (newest first, at most 1,000, filters: tool, kind, outcome, since,
  paging by `beforeSeq`) and `audit/verify` (with the Host's key); both also return the key id and
  public key (`packages/shared/src/audit-log.ts`). `IOrvletAgentService.listAuditLog` /
  `verifyAuditLog` route by workspace like other workspace methods, so a remote workspace answers
  with the remote host's log.
- **Settings → Audit log** (`auditLog`, `packages/ui/src/settings/AuditLogSection.tsx`): one panel
  per machine in the window, "This Mac" (through any local project) and "Remote: <host>" for each
  remote connection (by remote session id; two machines are never merged because a path matches).
  A shared filter (tool, project or task text; outcome), **Refresh**, **Verify** with the result
  ("Verified: N entries, all signed with key … Matches this host's record of entry M.", a note when
  the host has no record yet, or the first failure with the number of problems in all; a log
  without a key is never called verified, `auditVerifyMessage`), followed by a list of the later
  problems ("Entry N: …", `auditVerifyLaterProblems`),
  **Copy public key**, and **Export shown entries** (JSON with each host's key id and public key).
- `orvlet audit list [--limit N] [--json]` and `orvlet audit verify [--public-key <base64>]` read this
  machine's store without a Host; with the public key copied from Settings, every entry must be
  signed with it. Verify exits 0 when it verifies with the key, 2 when it does not verify (it prints
  the first problem and then every later one), 3 when the chain is intact but no key was given.

## Insights activity log and coverage gaps (row 2589)

Settings → Insights shows the same log under **Activity log** (the report and the log are on one
page; a remote project shows the log of the machines open in the window). Under each host's table it
lists the **coverage gaps** (`auditCoverageGaps`, `packages/shared/src/audit-log-coverage.ts`):

- the log could not be read (the error is named);
- no entries yet;
- the host has no signing key, so entries are chained but unsigned;
- unsigned entries (for example a run by the plain command line);
- sequence numbers missing from the chain (a deleted or never-written entry, with the first number);
- the documented scope limit: temporary chats are not audited, and a plain command line has no Host
  key.

Verification does not stop at the first problem (the section above), so a gap never hides a later
change. The list says what is missing; it never fills a gap or re-signs anything.

## Verification

- `apps/orvlet-cli/packages/bootstrap/test/audit-log.test.ts`: a real app and store with a scripted
  model: an approved and a denied Bash call become signed approval and execution entries with input
  digests; a task with a remote identity records it; an unknown key is counted, not trusted; changing
  one entry fails in the store and in `orvlet audit verify` (exit 2), and re-hashing it fails on the
  signature.
- `packages/services/test/auditLogHost.test.ts`: the Host's agent service starts the real built
  agent; the agent gets the signing key from the Host, `audit/list` returns entries of a remote SSH
  session with its identity and remote session id, `audit/verify` passes with the Host's key and
  fails after one entry is changed.
- `packages/ui/test/auditLogSection.test.ts`: one reader per machine and the shared filter.
- `packages/shared/test/auditLogCoverage.row2589.test.ts`: a signed chain has only the scope gap; a
  missing entry and an unsigned entry carry their sequence numbers; no key, an empty log and an
  unreadable log are gaps; entries given out of order are sorted before counting.
- `tests/fixtures/activity-log-real-app.row2589.mjs`: the real app runs three tool calls, Insights
  shows the log, Verify says it is verified, the scope gap is listed; deleting one entry in the
  disposable database makes Verify report a failure and the list name the missing entry.
- `apps/orvlet-cli/packages/adapters/test/audit-log-tamper.test.ts` (a real store file): each signed
  append reports its head; stripping every signature and recomputing the chain passes the lenient
  check but fails the strict one at entry 1; a log re-signed with another key fails; a truncated or
  emptied log still verifies on its own and its head is behind the reported one.
- `packages/services/test/auditLogHost.test.ts` (second case): the Host keeps the newest head signed
  with its key (not an older one, not an unsigned one); Verify reports `anchoredSeq`, and fails after
  the newest entry is deleted, when the record is deleted while signed entries remain, and after
  the table is emptied.
- `apps/orvlet-cli/packages/bootstrap/test/audit-log.test.ts` also checks that `orvlet audit verify`
  without a key exits 3.
- Secure Enclave signing, rotation, fallback and refusal: see the acceptance list in
  `specs/audit-log-secure-enclave-v153.md`.
