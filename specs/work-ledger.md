# Acceptance-tracked work queue for agent teams

> **Status:** implemented (ledger row 2901). The ledger view is on the Agents page, the store and
> fold are shared, and the agent interface is `orvlet ledger`. What is not run is recorded at the
> end of this file.

## Goal

Requirements live in a ledger. Agents claim the easiest unclaimed row, work it and file a verdict
with evidence; the ledger's fold is the coordinator and files an accepted verdict immediately.
**Have is accepted only with a named real run and its receipt**, a held row leaves the queue, and a
claim older than two hours is surfaced as stale instead of silently blocking the row.

This is the workflow that built Orvlet itself (`docs/parity-data`), made a product
feature: the same Missing/Partial/Have statuses, sizes, evidence, real-run receipt and hold notes,
shared by a team of agents and visible to the person in the app.

## Ownership

- **One log per project**: `<data root>/ledger/<sha256(workspace identity)>/ledger.jsonl`, where the
  workspace identity is `workspaceIdentity?.trim() || workspacePath`. It is Orvlet's coordination
  state, not a project file; it never appears in the project's Changes or commits.
- **Shared store**: `packages/shared/src/work-ledger-node.ts` appends events under the cross-process
  file lock; readers never take it. The state is the pure fold of the log
  (`packages/shared/src/work-ledger.ts`); nothing keeps a second copy that is treated as truth.
- **Agents**: `orvlet ledger` (`apps/orvlet-cli/packages/cli/src/ledger-command.ts`) writes the same
  log. `--workspace` names the project ledger when the agent works in another folder (a worktree).
- **Desktop**: the Local Host's `IWorkLedgerService` (`packages/services/src/work-ledger/`) reads the
  fold for the Agents page and writes the user's changes as `user` events.

## Rows

```ts
{ i, requirement, size: "S" | "M" | "L", status: "Missing" | "Partial" | "Have", notes,
  claim?: { by, token, at }, hold?: { reason, by, at },
  verdict?: { verdict: "HAVE" | "PARTIAL", evidence, notes?, realRun?, by, at },
  filedAt?, revision, addedBy, addedAt, updatedAt }
```

- Row numbers are positive integers and unique in the ledger; a row is added `Missing`.
- Every change carries the row's `expectedRevision`; the fold applies it only when it matches, so a
  change based on a stale view is refused with `stale_revision` and the current ledger.
- A requirement is one testable sentence (at most 2,000 characters). Evidence and notes are at most
  8,000 characters.

## Claiming: easiest first

- The claimable set is every row that is not Have, not held and not claimed.
- Order: **Missing before Partial, S before M before L, lowest row number first**. `orvlet ledger
  next` takes that first row, so a team spreads over the smallest open work and a large row cannot
  hide behind an endless supply of small ones (it is the only row left when the small ones finish).
- A claim carries the claimant's name and a token (`tok_…`); exactly one of two agents that race for
  a row wins, because both send the same expected revision and the fold applies the first. A claim
  keeps its token across the work; filing must present it.
- A claim can be released by its owner. The coordinator may release or file for a row without the
  token (that is the "coordinator files it" path); nothing else bypasses the claim check.
- A claim older than **two hours** is listed as stale with its age. Staleness is a report: the fold
  does not steal the row, because the agent may still be working; the coordinator releases it or
  asks for a verdict. `orvlet ledger stale` prints the same list.

## Filing verdicts: the coordinator's rules

- Every verdict needs its evidence. **HAVE additionally needs a named real run**
  (`realRun: { kind: "app" | "model" | "engine" | "github" | "cli", receipt }`) with a non-empty
  receipt path. A Have without it is refused with "Have needs a named real run: pass the run's kind
  and its receipt." and the row keeps its claim. **PARTIAL needs a note saying what remains.**
- An accepted verdict sets the row's status, stores the verdict (who, when, evidence, real run),
  releases the claim and records `filedAt` in one event. There is no second approval step: the fold
  is the coordinator.
- A verdict that does not match the row's current claim token is refused as `stale_claim`; a row
  already Have cannot be overwritten. `reopen` (coordinator) puts a Have back in the queue with the
  reason in its notes, so a wrong receipt stays visible in the log rather than being edited away.

## Holds

- A hold needs a reason (at most 1,000 characters) and clears any claim: a parked row leaves the
  claimable queue and is surfaced with its reason. `unhold` returns it.
- A held row cannot be claimed; the fold refuses with `held` and the reason.

## What the user sees

Agents → **Work ledger**: `packages/ui/src/agent-manager/AgentManagerWorkLedger.tsx`.

- Counts by status, the next easiest row, and one line each for the first stale claim and the first
  hold.
- Columns Missing / Partial / Have, easiest first inside each; a row shows its number, size, claim
  with age, hold reason, and a filed verdict's real run or remaining note.
- The user adds a row (number, requirement, size), claims an unclaimed row as themselves, releases
  their own claim and removes a hold. Agent claims and verdicts appear on the next read (every three
  seconds while visible).
- A refused change shows the fold's sentence inline and the ledger's current state.

## Limits and non-goals

- The ledger tracks acceptance, not execution: it does not start agents, assign models or run work.
  The user or a lead agent drives the workers; the ledger says what is left and whether it is
  proven.
- Local Host only. A remote workspace's ledger is not served through a local service; the CLI can
  still read a data folder on the machine it runs on.
- There is no cross-project roll-up: a ledger belongs to one workspace key.
- The ledger does not replace the repository's own parity ledger; it is the product feature for a
  team's project, with the same rules.

## Files

- `packages/shared/src/work-ledger.ts` — rows, events, fold, verdict rules, ordering, staleness.
- `packages/shared/src/work-ledger-node.ts` — the append-only store and the cross-process lock.
- `packages/services/src/work-ledger/` — the Local Host service.
- `packages/ui/src/agent-manager/AgentManagerWorkLedger.tsx`, `workLedgerModel.ts`.
- `apps/orvlet-cli/packages/cli/src/ledger-command.ts` — `orvlet ledger`.

## Executed

- `pnpm exec tsx --test packages/shared/test/workLedger.row2901.test.ts` — 11 pass.
- `pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/workLedger.row2901.test.ts` — 5 pass.
- `pnpm exec tsx --test packages/services/test/workLedgerService.row2901.test.ts` — 1 pass (real
  store; user add/hold, agent claim and filed Have, refused stale revision, stale claim surfaced).
- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/workLedger.row2901.test.ts`
  — 3 pass.
- Real Electron run: `tests/fixtures/work-ledger-real-app.row2901.mjs`, receipt under
  `docs/parity-workstreams/receipts/w85-20261030/2901/`. See the receipt for the exact run.

## Not run

- No remote workspace's ledger through a remote Host was exercised.
- No multi-process claim race was run against the real store in this session; the pure fold test
  proves the one-winner rule, and the store's cross-process lock is the same `withFileLock` used by
  the benchmark-claim store.
- The ledger was not driven by an actual LLM agent in the real app run; the agent path is the
  `orvlet ledger` CLI, exercised in its own tests and by the fixture's CLI call.

The Add row form accepts optional notes. An unheld row offers Hold with a required reason and the displayed row revision.
