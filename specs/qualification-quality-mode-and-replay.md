# Qualification quality modes and receipt replay (rows 2367, 2368)

Read with `specs/predictive-router-and-harness-rows1594-1596.md`. Offline developer tools only; nothing here
runs in the product, calls a network or changes a stored receipt.

## Quality modes (row 2367)
`QualityMode` is `preserve` or `as_quantized` (`packages/shared/src/qualification-replay.ts`).
- `as_quantized`: the checkpoint's recorded quality probe, exactly as it is served. No reference; a reference passed
  in is refused so it cannot be silently ignored.
- `preserve`: the same probe for a quantized checkpoint, reported as a fraction retained relative to a reference run
  of the same model at full precision. It refuses to produce a number without a reference that is a different
  checkpoint and was scored with the same suite id.
Every score records `mode`, `suite`, `candidateId` and, for `preserve`, `referenceCandidateId`, per class and overall.

## Replay (row 2368)
`replayQualificationReceipt(receipt, rulesId)` re-applies today's gate (`qualifyCandidate`, `deriveRegistryEntries`)
to the probe results already recorded in a receipt and returns a new `qualification-replay` document that names the
original only by content hash. `noModelRun` is always true. A replay never edits its input. The script writes with an
exclusive-create flag, so neither the original receipt nor an earlier replay can be overwritten.

## Tools
`pnpm exec tsx scripts/qualification-replay-row2368.ts replay|quality <receipt.json> --out <new file> ...`

## Executed
- `pnpm exec tsx --test tests/qualification-replay.row2367-2368.test.ts` -> 5 pass.
- Replays of three committed receipts under the current gate: 33, 40 and 1 candidates, 0 verdicts changed, registry
  entries unchanged (docs/parity-workstreams/receipts/p8-blocked-20261030/row2368/).
## Not run
- Wiring a quality mode flag into the qualification runner's own probe loop.
