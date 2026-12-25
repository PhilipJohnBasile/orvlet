# Preregistered benchmark claims

Ledger row 1542. A benchmark claim is a falsifiable statement about Orvlet Engine benchmark
receipts (`orvlet.benchmark`, `specs/orvlet-engine-runtime-parity.md`). The claim's decision rule
is frozen before evidence is collected. The verdict is recomputed from the raw receipts every time.
The verdict is never typed in, and nobody can edit it.

This is a local project facility. Nothing is published, uploaded or promoted automatically. A
verdict never changes a parity-ledger row, an acceptance receipt or a publication. Publishing stays
the explicit **Publish** flow (`specs/publishing.md`).

## Ownership

- Pure rules (schemas, canonical hashing input, decision, rendering) live in
  `packages/shared/src/benchmark-claims.ts` and `packages/shared/src/benchmark-claim-verdict.ts`.
  They do no I/O. Callers hash bytes and pass in the hashes.
- The single owner of claim state is the CLI command `orvlet claim`
  (`apps/orvlet-cli/packages/cli/src/claim-command.ts`, store in `claim-store.ts`). State lives in
  `<project>/.orvlet/claims/<claim-id>/`. Files are written once (exclusive create, mode 0444 for
  frozen files). The one exception is `evidence.json`, which is append-only and replaced
  atomically.

## Files

| File | Written by | Mutability |
| --- | --- | --- |
| `registration.json` | `claim register` | frozen; canonical JSON of the rule, including `registeredAt` |
| `registration.lock.json` | `claim register` | frozen; `{ registrationSha256, recordedAt }` |
| `receipts/<sha256>.json` | `claim add-receipt` | frozen; byte-exact copy of the raw engine receipt |
| `evidence.json` | `claim add-receipt` | append-only list `{ sha256, role: "claim"\|"control", controlId?, addedAt }`, plus optional `exclusions` |
| `verdicts/<n>-<sha256>.json` | `claim verify --record`, `claim correct` | frozen verdict records |

## Registration (the frozen rule)

`claim register <rule.json>` reads a rule without `registeredAt`. The CLI stamps `registeredAt`
with the current time, writes the canonical JSON (sorted keys) and records its SHA-256 and
`recordedAt` in the lock. It refuses to replace an existing claim. A rule has the following fields:

- `claimId` (`[a-z0-9][a-z0-9-]{0,63}`) and `claim` (text, up to 2,000 characters).
- `metric`: `promptTokensPerSecond`, `generationTokensPerSecond`, `timeToFirstTokenMs` or
  `durationMs`. `statistic`: `median` over every included run of every claim receipt.
- `direction` (`atLeast` | `atMost`), `threshold`, `margin` (≥ 0) and `minimumSamples` (≥ 1).
- `environment`: `chip` and `modelId` are required. `memoryBytes`, `osVersion`, `modelFormat`,
  `promptTokens`, `maxTokens` and `temperature` are optional. Each field that is given must equal
  the receipt's value exactly.
- `exclusions`: declared rules only. One kind is `{ id, kind: "followUp" }` (follow-up runs).
  The other is `{ id, kind: "leadingRuns", count }` (the first `count` runs of each receipt, as a
  warm-up).
- `controls`: `{ id, description, metric, direction, threshold, modelId? }`. A control is an
  instrument check measured on this machine with the claim's machine fields. It uses its own
  model when `modelId` is given.

## Verification (replay)

`claim verify <id>` re-reads every file and recomputes the verdict. The verdict is one of four
values.

- **invalid**: the rule or evidence cannot support any verdict. Every reason is listed:
  - The registration bytes do not hash to the lock (edited), or the lock is missing.
  - `registeredAt` differs from the lock's `recordedAt`, or lies in the future (backdated).
  - A receipt's `createdAt` is earlier than `registeredAt`: the evidence predates the rule, so the
    rule was not preregistered for it.
  - An evidence entry has no SHA-256 (a hash gap), its file is missing (unavailable) or its bytes
    hash differently (mismatch). A receipt file in `receipts/` that no evidence entry lists is
    also a gap.
  - A receipt named by any recorded verdict is no longer in the evidence list, or its file is
    missing or hashes differently: "a receipt named by a recorded verdict is missing". Recorded
    verdicts therefore pin their evidence, so an unfavourable receipt cannot be dropped from both
    the list and `receipts/` afterwards. A file in `verdicts/` that is not a verdict record is
    also invalid.
  - A receipt fails the `orvlet.benchmark` schema, or does not match the declared environment.
  - A declared control has no receipt (not run), or its median misses its threshold (failed).
  - An `exclusions` entry names an undeclared rule, or a run that its rule does not cover.
  - There are no claim receipts.
- **inconclusive**: the evidence is valid, but fewer than `minimumSamples` runs remain after
  declared exclusions, or the median lies within `margin` of the threshold.
- A would-be **refuted** verdict from a claim with no declared control is reported **invalid** ("Unproven
  instrument", row 2363): a negative result needs a control that passed, i.e. the instrument has shown it
  can detect a known effect on this machine. Supported and inconclusive verdicts are unchanged.
- **supported**: the median beats the threshold by more than `margin` in the declared direction.
- **refuted**: the median misses the threshold by more than `margin`.

Exit codes: 0 supported, 1 refuted or inconclusive, 3 invalid, 2 usage. `--json` prints the
report. `--record` also writes a verdict record (`object: "orvlet.benchmark-claim-verdict"`) with
the registration hash, every receipt hash, the included sample count, the value, the verdict, the
reasons, `verifiedAt` and the CLI version.

## Corrections

The verdict file name has a hash prefix. The rules below prevent a recorded wrong number from being
silently replaced:

- `claim correct <id> --reason <text>` recomputes the verdict, for example after more receipts
  were added. It refuses when no record exists, or when the value and verdict equal the latest
  record. The new record holds `corrects` (the previous record's SHA-256), `previousValue`,
  `previousVerdict` and `reason`. The earlier record is never rewritten.
- `claim show <id>` renders the claim, the frozen rule and its hash, and every record in order.
  Each corrected record keeps its original number and verdict, marked as corrected, with a link to
  its successor record. A corrected record whose bytes no longer match its file name is reported
  as tampered.

## Limits

Local files cannot prove wall-clock time against someone who rewrites every file and its hashes
consistently. The checks catch edited, backdated or mismatched registrations and receipts made
before the rule. They do not replace an external timestamping service, which is out of scope (no
network calls).

## Verification record

See `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1542/README.md`.

Executed (2026-10-10/11): 7/7 targeted tests; shared and CLI `tsc --noEmit`; CLI dependency build (14/14
tasks, 0 cached) and CLI build; oxlint on the 8 changed files (0 issues); `architecture:check --changed`
(0 new). Real path with the built CLI: five rules registered, then three real `orvlet-engine bench`
receipts (Qwen3 0.6B Q8_0 ×2, Q4_K_M control), then a replay of the supported, refuted, inconclusive
and corrected verdicts and eight invalid variants (late registration, edited, backdated, failed
control, unrun control, undeclared exclusion, hash gap or missing hash, mismatch, unavailable).

Not run: repository-wide typecheck, lint and test gates; any Electron UI (none added); an engine rebuild
in this worktree (main's prebuilt release binary was used).
