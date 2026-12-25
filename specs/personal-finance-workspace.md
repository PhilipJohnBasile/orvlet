# Personal finance workspace (row 1485)

## Goal

A private, local, read-only workspace that turns statement files the user selects into source-bound
spending, subscription, upcoming-payment and goal reports. Standalone requirements: no bank login, no
aggregator, no network, no Orvlet account, no payment or trade path.

## Scope

- Surfaces: `orvlet finance` (`apps/orvlet-cli/packages/cli/src/finance-command.ts`) and the desktop
  finance dashboard (below). One engine, `@orvlet/shared/finance` (`packages/shared/src/finance/`);
  the CLI's `src/finance/index.ts` re-exports it.
- Inputs: CSV (date, description, amount or debit/credit, optional currency and id columns) and
  OFX/QFX bank statements. A file is read once (regular file, at most 10 MiB) and never watched.
- Store: `~/.orvlet/cli/finance.json` (mode 0600, atomic rename). `HOME` selects the profile.

## Rules

1. **Currency and statement date are mandatory.** A CSV without a currency column or `--currency` is
   refused; one statement has exactly one currency; slash dates are refused unless `--date-format`
   is given. A statement date is declared (`--statement-date`, OFX `DTASOF`/`DTEND`) or derived from
   the last posted date and recorded as `derived-from-last-transaction`.
2. **Every output row** carries `currency`, the newest `statementDate` it rests on and the `importIds`
   of the statements it was computed from. Currencies are never summed or converted: one row per
   currency. Text summaries repeat statement date and currency per line.
3. **Reconciliation** is per connection: a transaction with an external id (FITID/reference) is the
   same transaction in every statement; otherwise the key is account, currency, posted date, signed
   amount and normalised description, with occurrences matched by position so two real identical
   purchases survive while an overlapping statement adds nothing. Opposite movements of equal amount
   on two different own accounts within 3 days are one internal transfer and are excluded from
   spending and income totals (counted in `excludedInternalTransfers`).
4. **Subscriptions** need at least three payments to one normalised merchant on one account, amounts
   within 5 % of the median and a weekly (7 ± 1 days), monthly (27–34 days) or yearly (365 ± 5 days)
   cadence. **Upcoming payments** are projections from that pattern after the statement date of the
   currency (`basis: recurring-pattern`), never scheduled payments.
5. **Goals** compare a target with the newest imported closing balance of the named account; with no
   closing balance the progress is `null`, never estimated. A currency mismatch is an error.
6. **Disconnect** deletes the connection, its imports, transactions, goals and every stored report
   derived from it, and rewrites the store. A later connection gets a new id and sees nothing.
   Sessions never reuse data of a disconnected source.
7. **Temporary reports** (`--temporary`, `openSession({temporary:true})`) compute from the store but
   write nothing (the store file is byte-identical), appear in no recall, and a closed temporary
   session refuses further calls. Ordinary reports are stored with the connection ids they used.
8. **Read-only.** A connection has `access: "read-only"`; `admitAction` admits only `read`, `list`,
   `import`, `analyze`, `summarize` and refuses every other kind (payment, transfer, trade, order,
   unknown) by default; the CLI exits 3. The module has no code path that moves money or contacts a
   bank. Admission is not a substitute for the host's tool permission system.
9. **Optional summaries.** `FinanceSession.summaryPrompt` builds model input from the report text
   only (no raw ledger rows). Producing a model summary uses the user's configured provider through
   the ordinary agent path; this slice does not call a model.

## Desktop dashboard

- Entry: **Finances…** in a local project's More menu in the sidebar and in the task menu (local
  windows only) opens `FinanceDashboardDialog`
  (`packages/ui/src/finance/`). The UI reaches the data only through `IFinanceService`
  (`packages/services/src/finance/`, channel `finance`), owned by the Local Host.
- Store: `{dataRoot}/finance/finance.json` (the desktop profile's data root, normally
  `~/.orvlet/finance/finance.json`), separate from the CLI store. Every call takes the file lock,
  opens the store, runs one engine operation and lets the engine persist (atomic rename, mode 0600).
- Statements: the user picks a file with the platform file chooser (`IPlatformService.selectFile`) or
  types its absolute path. The Host accepts only `.csv`, `.ofx` and `.qfx` regular files of at most
  10 MiB, reads them once and keeps only the parsed transactions and the file name.
- Reports: spending, subscriptions, upcoming payments and goals, for all connections or one. Every
  table row shows its currency and statement date. **Temporary** is on by default: the report is
  computed and nothing is stored (rule 7); with it off the report is stored with its connection ids.
- Disconnect asks for a second click and then applies rule 6; the dashboard clears the shown report.
- Optional summary: **Summarize in a temporary chat** starts a new temporary chat
  (specs/temporary-chat.md) in the window's project with `summaryPrompt` — the report text only,
  never raw transactions — sent to the user's selected model. The chat is never a task, never in
  history and has no memory extraction; the finance store is not touched by it.
- No action in the dashboard can pay, transfer or trade; `admitAction` is exposed read-only for the
  agent-facing contract and refuses everything but read kinds.

## Non-goals

No live bank connection, Open Banking/aggregator, investment advice, tax logic, FX conversion,
categorisation by a model, or background sync.

## Verification

Executed (2026-10-13, Node v26.9.0):

- `pnpm exec tsx --test tests/finance-workspace.row1485.test.ts`: 7 pass.
- `pnpm exec tsx --test tests/finance-cli.row1485.test.ts` (built `dist/orvlet.cjs`, isolated HOME):
  1 pass.
- `pnpm -r --filter "./apps/orvlet-cli/packages/*" build`, then
  `pnpm exec tsc --noEmit` in `apps/orvlet-cli/packages/cli`: no finance diagnostics.

Not run: desktop Electron (no desktop surface in this slice), any model summary, real bank exports
(only synthetic fixtures under `tests/fixtures/finance/`).
