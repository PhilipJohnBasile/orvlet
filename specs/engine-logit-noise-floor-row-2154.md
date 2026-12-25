# Logit noise-floor gate for kernel changes (row 2154)

## What the row asks

A tool dumps each model's logits on a fixed prompt set, stores a measured noise floor per model, and
fails an engine change whose logit difference exceeds **twice the floor**. A change that only
reorders (reassociates) floating-point arithmetic is judged by a **separate reorder gate**.

Source: the Kapitsa deep dive (`docs/parity-workstreams/receipts/kapitsa-20261026/report.md`, sections
4 and 7): `tools/logit_dump`, `logit_compare.py`, `logit_floor.py`, per-model/per-chip floors in
`tools/logit_floors/`, gate = 2× floor, `--reorder` for reassociation-only changes. Kapitsa's own
floors are sometimes "bitwise on every source". No Kapitsa source is available on this Mac, so the
exact `--reorder` arithmetic is not copied; this spec defines it and says so.

## Tool

`scripts/logit-noise-floor.mjs` (pure comparison logic in `scripts/lib/logit-noise-floor.mjs`):

- `dump --model <path-or-id>... --out <dump.json> [--binary <orvlet-engine>]` starts the engine over
  its stdio control channel, loads each model, scores a **fixed prompt set** and writes one dump.
- `measure --model <path-or-id>... --out <dump-baseline.json> --repeat-out <dump-repeat.json>
  --floors <floors.json>` runs `dump` twice in two separate engine processes and records the measured
  floor: the largest absolute difference between the two runs.
- `floor --baseline <a.json> --candidate <b.json> --out <floors.json>` records a floor from two dumps
  (two runs of the same binary, or two implementations a person has established are equivalent).
- `compare --baseline <a.json> --candidate <b.json> --floors <floors.json> [--reorder] [--out <report.json>]`
  is the gate. Exit 0 pass, 1 fail, 2 incomparable or no floor.

The tool is a process harness, not product surface: it needs an engine binary, writes local JSON and
sends nothing anywhere (no telemetry, no network).

## The fixed prompt set and the dumped numbers

Six prompts with stable ids: two Python snippets, one prose sentence, one SQL statement, one
Unicode/emoji line and one ~190-word mixed prose/code passage (chunked prefill). The prompt set id and
its SHA-256 are recorded in every dump, so a changed prompt set is incomparable, never a pass.

For every prompt:

- **prefill**: `POST /v1/completions` with `prompt_logprobs: 20`, `max_tokens: 1`, `temperature: 0`.
  The receipt scores every prompt token; the dump stores, for each position after the first, the
  chosen token's log-probability (`logprob`, always present) and the 20 ranked alternatives with their
  bytes. These are the engine's top-20 log-probabilities, not the full vocabulary: the public API does
  not expose full-vocabulary logits, and the dump says so in `limits`.
- **decode**: `POST /v1/completions` with `max_tokens: 8`, `temperature: 0`, `logprobs: 20` and
  `token_fingerprint: true`. The dump stores the eight greedy tokens, their log-probabilities, the
  top-20 alternatives and the reply's token-id fingerprint, so a divergence is exact and not a string
  coincidence.

Deterministic by construction: greedy sampling, no seed, no sampling penalties, a fresh prompt cache
per request (`promptReuse: false`), and one model loaded at a time. The dump records the engine
binary's SHA-256, its `RUNTIME-IDENTITY.json`, the machine (`hw.model`, chip, memory), the model's
name, format, quantization and `config.json` SHA-256, and the settings. `createdAt` is informational
and never compared.

## The gate

Comparison requires the same schema, prompt-set SHA-256, `top` and `decodeTokens`, and a model entry
with the same name, format, quantization and `config.json` SHA-256. A different engine binary is
**expected** (that is what the gate judges); it is recorded in the report, never required.

Per model, the floor `f` is the measured noise floor stored in the floors file for that model (same
config hash, same machine class). No floor for the model is a refusal (exit 2), never an assumed 0.

For every position compared (chosen logprob, every alternative present in both lists, and every decode
position):

- **change gate** (default): fail when any `|Δ| > 2f`. The maximum, mean and p99 differences are
  reported. A token present in only one list fails unless it sits at the k-th boundary within `2f`
  (the alternative legitimately fell off the top-20 list); the boundary rule is reported as a note.
- **reorder gate** (`--reorder`, for a change declared to reassociate floating-point reductions only):
  the same `2f` numeric bound **and** decision stability — at every prefill position the ranking of
  the chosen token plus the common alternatives must be identical, and at every decode position the
  greedy token must be identical. A rank inversion of a pair whose baseline gap exceeds `f` fails;
  an inversion inside `f` is a measured tie and passes with a note.
- A greedy token sequence that diverges anywhere fails both gates: positions after a divergence are
  not comparable, and a kernel change must not change the model's greedy output.

Reorder-only changes are not bitwise identical by construction (the K reduction is reassociated), so a
zero floor cannot qualify one: the floors file may also hold a `reorderFloor` measured from two
implementations known to differ only in summation order. `compare --reorder` uses `reorderFloor` when
it exists and the ordinary floor otherwise. This Mac's release binary exposes no alternate
reassociated kernel for the MLX Qwen3 path, so no `reorderFloor` is measured here (named missing in
the receipt).

## Acceptance

- Deterministic unit tests over fixtures: identical dumps pass at floor 0; a delta exactly `2f`
  passes and `2f + ε` fails; a missing floor is refused; changed prompt set, model config or settings
  are incomparable; reorder gate passes a within-`f` tie inversion and fails a separated inversion,
  while the change gate passes both when values are inside `2f`; a greedy divergence fails.
- Real measurement: two `dump` runs of the release binary and the local Qwen3-0.6B-4bit, floor
  recorded, identical run passes; a perturbed logits fixture fails the gate; a reordered fixture
  passes the reorder gate and a separated inversion fails it.
- No `.build` and no network: the release binary at
  `packages/desktop/resources/orvlet-engine/orvlet-engine` is the engine under test.

## Limits

- Top-20 log-probabilities per position, not full-vocabulary logits; a change confined to alternatives
  outside the top 20 at every position is invisible to this tool (the chosen token's own logprob still
  covers the scored continuation).
- One model family and one Mac here (Qwen3-0.6B-4bit on this M5 Max). The tool stores and applies
  per-model floors; other models need their own measurement before they can be gated.
- The floor measures run-to-run noise of the released binary on this machine. It is not a model of
  numerical error under a different Metal version or GPU, and a floor measured on another chip is not
  portable (the floors file records the machine).
- The engine's public API cannot toggle alternate kernels, so the reorder gate is proven with fixtures
  and with reorder/perturbation transformations of a real dump, not with a real reassociated kernel.
- The dump includes only MLX text models: `prompt_logprobs` refuses GGUF and vision models.
