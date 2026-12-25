# HF2000 qualification state in the Model library (row 1458, gate 3)

## Purpose

Selecting a Not-verified or gated/oversized entry in the Model library shows its
recorded qualification state and reason from the frozen HF 2,000-repository audit
(`docs/model-coverage/hf2000-2026-10-06/coverage.jsonl`) instead of offering it as
runnable. No automatic download, license acceptance, or repository-code execution
occurs. This is display only: it adds no network request and changes no download,
selection, or engine behavior.

## Data

`scripts/generate-hf2000-qualification.mjs` derives a compact table from the frozen
audit: per repository, its frozen rank, pinned revision, `acceptanceStatus`
(Accepted / Verified native helper / Not verified), gated flag, and one reason
string (the first remaining requirement in the audit row, or its first recorded
issue). The output is `packages/ui/src/settings/model-library/hf2000QualificationData.ts`;
reason strings are deduplicated. Regenerate when the frozen audit changes:

```
node scripts/generate-hf2000-qualification.mjs
```

The 18 MB audit file itself is never bundled. Repository matching is
case-insensitive on the `owner/name` id. Repositories absent from the frozen audit
show nothing: Orvlet neither claims nor denies a qualification it has not recorded.

## Display

- A Browse search row for an audited repository shows a badge with the recorded
  state (`HF2000 rank N: Not verified` etc.); the badge title carries the reason.
- The Details dialog for an audited repository shows a qualification paragraph:
  frozen rank, recorded state, reason, and the pinned revision the audit covers.
  For Not-verified entries it states that Orvlet has not verified this checkpoint
  for native use. For gated entries it names the gated state from the audit.
- The live Hugging Face search data (license, gated flag, size fit) is unchanged
  and shown alongside; the audit state never overrides it and never starts,
  blocks, or alters a download, and never accepts a license on the user's behalf.

## Verification

`packages/ui/test/hf2000QualificationRow1458.test.tsx` covers: an Accepted entry,
a Not-verified entry with its recorded reason, a gated Not-verified entry,
case-insensitive matching, an unaudited repository returning no state, and the
Browse row badge rendering. The generator's output is checked by re-running it and
requiring a byte-identical result.
