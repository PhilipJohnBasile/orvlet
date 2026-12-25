# Engine optimization matrix gate (row 2656)

An engine optimization is accepted only through `evaluateOptimizationMatrix`
(`packages/shared/src/optimization-matrix.ts`), fed with paired measurements taken with a frozen cache
state: at least 3 held-out prompts, baseline and candidate each measured on every prompt.

- **Hash gate.** The hash of the generated token ids must be identical for baseline and candidate on
  every prompt; any difference makes the matrix invalid (the candidate changed what the model says).
- **Verdict.** The paired median of the per-prompt change of median tokens per second must reach +2%,
  and no single prompt may lose more than 5%. The receipt reports every per-prompt change, never one
  number.

## Provenance-sealed release waterfall gate

To prevent debug-build baselines, `usleep` synthetic spans, dirty trees, swap-growing "speedups", or
all-error runs from being cited as optimization wins, `evaluateOptimizationMatrix` enforces optional
provenance, telemetry, and plausibility guards when supplied (and requires them when `strictProvenance: true`):

- **Build & tree provenance (`provenance`):** `buildConfiguration` must be `"release"`, `gitDirty`
  must be `false`, `debugAssertions` must be `false`, and `binarySha256` / `modelPackSha256` must be
  non-empty when sealed. Any debug build (`swift test`) or dirty tree yields `verdict: "invalid"`.
- **Zero synthetic sleep (`sleepNs`):** Any cell with `sleepNs > 0` yields `verdict: "invalid"` with
  a `synthetic` reason so `usleep`-timed loops can never pass an admission gate.
- **Swap ceiling (`swapDeltaBytes`):** A candidate cell whose `vm.swapusage` growth exceeds
  `maxSwapDeltaBytes` (default `64 MiB`) is rejected (`verdict: "reject"`), preventing speedups that
  push macOS into swap.
- **GPU→CPU speculative transfer bound (`gpuToCpuCopyBytes`):** When measured on a speculative arm,
  per-round host transfer exceeding `maxGpuToCpuCopyBytes` (default `65_536` bytes) is flagged and
  rejected so full-vocabulary FP32 softmax copies cannot pass unnoticed.
- **Plausibility envelope (`baselinePlausibilityRange`):** When a `[minTokPerSec, maxTokPerSec]`
  envelope is configured for the target hardware/model class, any baseline median outside that range
  invalidates ratio claims (`verdict: "invalid"`), preventing inflated speedups over broken baselines.
- **Generated status lines:** Published receipt status summaries must be derived directly from
  `matrix.json`’s verdict rather than hand-written prose.

## Measuring harness (row 2656)

`tests/fixtures/engine-optimization-matrix.row2656.mjs --engine <release> --out <dir> --prompts
<engine-optimization-prompts-row2656.json> --session baseline|candidate|all [--repeats 3]
[--judge-only]` supplies the measurements:

- **Frozen state.** Every cell is a fresh engine process with an empty expert cache and empty KV, the
  same literal 512-token prompt, greedy decoding, one measured run, and a fresh state directory. Each
  repeat is a new engine, so no cell inherits another cell's cache or KV state. With both arms in one
  invocation, each baseline/candidate pair is measured back to back, so a drifting machine affects
  both arms of a prompt rather than one whole phase.
- **Arms.** `baseline` sets `ORVLET_ENGINE_EXPERT_PREFETCH=0` (on-demand expert reads); `candidate`
  leaves the engine default (next-layer read-ahead). Both are the engine's real paths on a streamed
  pack; nothing is simulated.
- **Prompts.** Three disjoint synthetic families (prose log, Python module, CSV table) are written
  before the candidate run by `make-prompts.py` and tokenized with the pack's own tokenizer, the row
  1547 rule with different text, so they are held out from that study as well.
- **Judge.** `--judge-only` reads `cells.jsonl`, refuses a matrix whose repeats of one arm disagree on
  the output tokens or whose arms differ from each other, and otherwise calls the shared gate. The
  verdict, every per-prompt change and every raw cell land in `matrix.json`.

The harness judges the candidate; it does not change the engine default. A rejected candidate stays a
recorded measurement, and the gate is on the path of any future change because the fixture is the only
way this row accepts a number.

## Executed

- `pnpm exec tsx --test tests/optimization-matrix.row2656.test.ts` (including negative-control self-tests for debug builds, `sleepNs > 0`, all-error matrices, output-hash mismatch, swap growth, and implausible baselines).
- Historical receipt note: `docs/parity-workstreams/receipts/w161-20261102/2656/matrix.json` recorded 18/18 model-load failures (`verdict: "invalid"`, 0 throughput cells); its `README.md` status is generated directly from that verdict until a release-build GPU run succeeds.
