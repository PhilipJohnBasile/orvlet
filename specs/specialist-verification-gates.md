# Verification gates for specialist and grounded assistants

Ported from an earlier project by the same author (MIT, sole-authored; Apache-2.0 here).
Each section is one ledger row and states what is executed and what is not.

## Fail-closed identification and the resolution ladder (rows 2727, 2728)

`packages/shared/src/entity-resolution.ts` (`@orvlet/shared/entity-resolution`). Pure; the caller supplies the
records and the word lists, and no regulatory or product data ships with it.

- `resolveEntity(query, records, { formWords, modifierWords }, identifier?)` resolves in this order and stops at
  the first step that finds exactly one record:
  1. **exact** full name or alias (case, punctuation and word order ignored);
  2. **core** name: form words (words such as "edition", "version", "set", articles) removed on
     both sides;
  3. **token** match, trusted only when safe: every core token of the record is in the query (the record is not
     more specific than what was asked) and the words the query adds beyond the record are none of the
     identity-changing `modifierWords` ("mini", "pro", "beta", ...). Among safe matches the one with the
     most core tokens wins;
  4. **identifier** (for example a part number), only after every name step failed.
- Two different records at one step are `cannot_certify` with reason `ambiguous`; no match is `unknown`; an empty
  query is `empty`. The name never silently falls through to a looser rule.
- `certifyItems(items, records, options)` resolves every item of a check. It is `certified` only when every item
  was identified and there is at least one; otherwise `cannot_certify`, naming each unidentified item. A
  misspelled, gibberish or novel name is never counted as passing; an identified item stays identified.

What the rule prevents: a lossy match that certifies the wrong record, a generic word that matches a stricter
record, and a short name that matches a longer, different one.

Executed: `pnpm exec tsx --test packages/shared/test/entity-resolution.row2727-2728.test.ts` (5 pass): a 24-case
battery (case and punctuation, form words, aliases, identifiers, names that extend a stricter record, generic
words, typos, gibberish, empty), the guarded token step, ambiguity, identifier order, and a whole check that
names its unidentified items. Not run: wiring into a user-facing check (the number trace of row 2762 reuses the
same cannot-certify state; no other check in the app uses this resolver yet).

## Resident pool and budgeted calls (row 2740)

`ResidentPool` keeps loaded models resident and shares one in-flight load per key; a failed load is not cached. `runWithBudget` bounds a call by a time budget and reports ok, timeout or failed, aborting the call on timeout. A timeout is an honest outcome, never a silent fallback.

## Measurement discipline (row 2744)

`summarizeDraws` and `comparePaired` report mean, spread and a 95% interval over repeated draws. A comparison needs at least three paired draws; fewer is `single_draw`, an interval spanning zero is `inconclusive`. A single run is never reported as a win.

## Golden anchors (row 2732)

Every judged run also scores a committed good and a committed bad anchor. If good minus bad is below the required margin (default 2.0) or an anchor is unscored, the run's results are withheld.

## Routing log (row 2741)

One JSON line per assistant turn (path, latency, query cut at 200 characters) in a local rotating file (5 MB, 3 backups). Writing never throws and never delays a reply. No credentials or full prompts are stored; nothing leaves the machine.

## Dry-run cost cap (row 2738)

`runWithCostCap` estimates a metered call first, refuses above the cap (default 1 GB scanned) and never runs when the estimate fails or is unusable.
