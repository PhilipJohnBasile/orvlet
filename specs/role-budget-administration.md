# Role-aware administration and hierarchical budgets (row 1509)

Status: policy core only. Ledger row 1509 stays Missing until the runtime, persistence, audit
surface and user interface below exist and pass real acceptance.

## Scope of this slice

`packages/shared/src/role-budget-policy.ts` is a pure, dependency-free policy core:

- Roles `viewer` < `member` < `admin` < `owner` per scope (workspace, group, user).
- Direct user grants and group grants. A user's effective role is the highest of their own grant
  and grants to groups they belong to. Membership does not nest.
- Self-escalation is denied: an actor cannot grant, revoke, approve or reject for themselves, and
  cannot grant a role above their own. A workspace role covers every group and user scope.
- Access requests: `requestAccess`, then `decideRequest` by another administrator. An approved
  request creates a user grant. A decided request cannot be decided again.
- Budgets per scope with the hierarchy workspace > group > user. A reservation is checked against
  every applicable limit and recorded all-or-nothing. A member's spend counts against each
  ancestor limit. Settlement and cancellation happen exactly once. A settled amount above the
  reservation is kept as `discrepancy`, never hidden or clamped.
- Every grant, revoke, request decision, budget change, reservation, settlement and cancellation
  appends an audit event with the actor, the target, the outcome and the denial reason.

Amounts are integer minor units. The core has no clock, no I/O and no network; callers pass `now`.

## Not in this slice (no acceptance credit)

- No persistence, no restart recovery, no IPC or runtime admission in the Local Host.
- No UI for review, request, approval, revocation or budget editing.
- No provider credit, bill or spend reconciliation. Estimated usage never creates or erases credits.
- No managed-policy file integration (`specs/managed-policy.md`).
- Concurrency is proven for the synchronous core only (a single JavaScript thread). Multi-process
  or multi-window admission is not covered.

## Verification

Executed: `pnpm exec tsx --test packages/shared/test/role-budget-policy.row1509.test.ts` (9 pass),
`pnpm exec tsc --noEmit -p packages/shared/tsconfig.json` (exit 0),
`pnpm exec oxlint` on the two new files.

Not run: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check` for the whole repository, and any
Electron, model or offline acceptance test.

## Persistence slice: durable journal with restart recovery (row 1509, slice 2)

Module: `packages/shared/src/role-budget-store-node.ts` (Node only; the pure core stays I/O free).
Exposed through the `@orvlet/shared` package export `./role-budget-store-node` (added in
`packages/shared/package.json`).

- **Single source of truth is a write-ahead journal**, `<dir>/role-budget-journal.jsonl`, one JSON
  line per admitted command. The directory is created `0700`, the file `0600`. The pure policy core
  is deterministic for a given `at` (timestamp supplied by the caller) and command sequence, so a
  restart rebuilds the exact state by replaying the journal from the first record. There is no
  snapshot in this slice; compaction is a later slice.
- **Admission order.** `submit(at, command)` runs strictly one at a time per store (promise queue).
  It validates the command with a zod schema, applies it to a clone of the state, appends the
  journal record and fsyncs it, and only then swaps the clone in and returns. A failed append leaves
  the in-memory state unchanged and rejects the call. Denied commands are journaled too, because
  denials are audit events in the core.
- **Hash-chained, tamper-evident records.** Each record carries `seq`, `prevHash`, `hash` and `body`.
  `hash = sha256(prevHash + "\n" + JSON.stringify(body))`; the genesis `prevHash` is 64 zeros.
  On load, every record's sequence, chain link and hash are verified, and replay must reproduce the
  journaled `outcome` and `id` (reservation, request, grant ids). Any mismatch fails closed with
  `role_budget_journal_corrupt`; the store does not load and does not repair.
- **Crash recovery.** A trailing segment without a final newline is an unacknowledged torn write.
  It is discarded by truncating the file on open. A malformed line anywhere else is corruption.
- **No double settlement.** `settle` only succeeds on an open reservation. Replaying a journaled
  settle after a restart reproduces the same denial for a repeated settle, so the settled amount is
  never applied twice.
- **Bootstrap.** `bootstrapOwner` is a journaled command that succeeds only while the workspace has
  no grants. It is the only way to create the first owner; it is audited like other commands.

### Persistence limits (no acceptance credit)

- No IPC route, no CommandInbox integration. The agent's `CommandInbox` lives in
  `apps/orvlet-cli/packages/bootstrap`; wiring the store into it is a later slice and must keep the
  runtime admission ordering there intact.
- Single writer per directory. Two processes or two windows opening the same journal are not
  coordinated (no lock file yet).
- Synchronous fsync per command; no batching. Cloning the state per command is O(state size).
- No provider reconciliation, no managed-policy integration, no UI.

### Persistence verification

Executed: see the receipt README for exact commands and results.

## Single-writer lock (row 1509, slice 3)

- `openRoleBudgetStore` takes an exclusive lock file `<dir>/role-budget-journal.lock` before it reads
  or truncates the journal. The lock is created with `wx` (O_EXCL), mode `0600`, and contains the
  holder's `pid` and a random `token`.
- If the lock exists and its holder pid is alive (including this process), open fails with
  `role_budget_store_locked` and does not touch the journal. Only a lock whose holder pid no longer
  exists (`ESRCH`) is treated as stale and reclaimed. A lock held by a live process is never stolen.
- `close()` removes the lock file only when its token still matches this store's token.
- The lock covers Local Host processes that share a directory. It is not a distributed lock and does
  not cover network filesystems.

### Lock limits (no acceptance credit)

- A pid can be reused after a crash; a stale lock whose pid was reused by another live process stays
  locked until that process exits. Fail-closed is the intended outcome.
- No CommandInbox or IPC admission wiring yet (see the persistence limits above).

## Run admission, approvals and the review surface (row 1509, slice 4, 2026-10-18)

Local-first equivalent of the hosted comparator: Orvlet runs no accounts. The workspace is this Mac's
Orvlet; its people are the owner of this Mac (bootstrapped automatically as `owner`, "You (this Mac)",
on first use) and people the owner adds. A person acts only from their own device: a member of a shared
project (specs/project-share-members-row1478.md) whom the host linked to a person. The window always
acts as the owner. Nothing here invents provider credits, bills or compliance status; budgets count the
tokens the models reported to this Mac's usage store.

- **One policy owner**: `IRoleBudgetService` (channel `roleBudget`, `packages/services/src/role-budget/`)
  on the Local Host. Every call opens the journal under its single-writer lock, waiting up to 5 s while
  another window's Local Host finishes its own operation (`openRoleBudgetStoreWaiting`; a live lock is
  never stolen), applies one command and closes, so several windows share one owner.
- **Core additions** (`role-budget-policy.ts`): people (`addPerson`, workspace admins only); audited
  group membership (`setGroupMembership`; nobody changes their own membership, and a grant to a group
  the actor belongs to is self-escalation); every audit event records `before` and `after` (role,
  limit, membership, reservation amount); `approversFor` lists the people (never the requester) who
  could approve a request; `withdrawRequest`; `clearBudget`; `setRunReservation` (tokens reserved per
  run, default 8,000); `admitRun` (role check `mayStartRuns` = effective workspace role ≥ member, plus
  an all-or-nothing reservation keyed by the command id, so a retried command never reserves twice);
  `settle(..., { unreported })` keeps the reserved amount counted and marks the run
  `usage-unreported`. The raw `addGroupMember` command left the journal schema (no shipped writer had
  used it); `bootstrapOwner` also records the owner as a person.
- **Run admission** (`packages/shared/src/run-admission.ts`): a relayed member message carries
  `sendText.runPrincipal { personId }`, set only by the sharing window from the binding Main last sent.
  The agent's `CommandInbox` asks `CommandInboxHost.admitRun` last, inside its per-session admission
  gate, so every earlier refusal and the admission order are unchanged; a throw rejects
  (`policy.unavailable`). The bootstrap hook (`run-admission-port.ts`) asks the owning Local Host over
  stdio (`interaction/admitRun`) when the Host set `ORVLET_HOST_RUN_ADMISSION=1` at spawn; without it a
  principal is refused and other commands are unchanged. The Host answers allow (reservation id,
  turn-scoped tool limits, `startNowOnly`, `requireMemoryOff`) or reject (`policy.roleDenied`,
  `policy.budgetExceeded`, `policy.unknownPerson`, and the learner policy codes). A reserved run must
  start now (`requireIdle`), the sendText handler claims the lease and, when the turn ends, settles it
  once with the tokens the provider reported for the task's model requests since admission (input,
  cached input and output; `queryModelUsageSince`), not the task's context-growth figure
  (`interaction/settleRun`); a request without reported usage settles as unreported; a command that never
  started cancels it; an unreadable delta settles as unreported. A settlement that cannot reach the
  Host leaves the reservation open and visible. A refused message stays in the composer and the window shows the Host's
  refusal message (for example the quiet hours and when they end), not a generic send failure.
- **Members** (project share): the host links a member to a person in **Share project**; Main stores
  the binding and adds `personId` to every relayed request; the window re-checks it. New member routes
  `GET policy`, `POST policy/request {scope, role}`, `POST policy/decide {requestId, approve}` and
  `POST policy/withdraw {requestId}` relay to `memberView`, `memberRequestAccess`,
  `memberDecideRequest` and `memberWithdrawRequest` with the bound person as actor. An unbound
  member gets 403. The member page's **Roles and budgets** panel calls these routes explicitly.
- **Review surface**: command palette → **Roles and budgets…** (`RoleBudgetDialog`): effective
  permissions with their sources (direct or through a group), groups, grants with Revoke, budgets with
  used / limit / left, the run reservation, requests with the people who may decide them and
  Approve/Reject when the owner is one of them, every run (open, settled with tokens, discrepancy,
  unreported), and the audit with before → after and denial reasons.

### Verification (slice 4)

`tests/role-budget-admission-row1509.test.ts` (denied self-escalation, approver routing and
member decisions, group inheritance, before/after audit, twenty concurrent runs through two
CommandInboxes and two Local Host service instances on one journal against workspace/group/person
limits, a cancelled run, a replayed settlement refused after restart, discrepancy and unreported
usage, refusals for unknown/unroled/revoked people) and the updated core and store tests. Not run: a
real Electron run of the review dialog and a member run through the packaged app; a two-Mac LAN run.
