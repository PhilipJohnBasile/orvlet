# Structured model pruning with recovery and quality gates (parity row 1561)

Status: feature contract. Supplements `specs/train-and-export.md` and
`specs/training-evaluation-v153-row1423.md`. It does not claim that a pruned model is generally as
good as its original, only that every produced artifact is revision-bound, reloaded and measured
against the original on the caller's held-out rows, and refused when it falls below a declared floor.

## What is and is not structured pruning

Structured pruning here removes whole structural units and writes a smaller dense model with
correspondingly smaller tensors and config:

- **MLP neurons**: the same chosen intermediate neurons are removed from `gate_proj` rows, `up_proj`
  rows and `down_proj` columns of every kept layer. Kept count is rounded up to `multipleOf` (default 8).
- **Grouped-query KV groups**: whole KV groups are removed together with their query heads (rows of
  `q_proj`, `k_proj`, `v_proj`, optional biases, columns of `o_proj`), uniformly in every layer, so
  `num_key_value_heads` and `num_attention_heads` stay consistent and `head_dim` is written
  explicitly.
- **Decoder layers**: named layers are removed and the rest renumbered.

Not structured pruning, and never recorded as such: expert streaming/offload, weight palettization or
other quantization, KV/summary compression, unstructured (element) sparsity, LoRA or adapter merges.

## Routed-expert (REAP) pruning (row 1709)

A mixture-of-experts checkpoint can drop whole routed experts. The method is REAP (router-weighted
expert activation pruning, arXiv:2510.13999): over the calibration rows, every token routed to expert
`j` adds `g_j(x) · ‖f_j(x)‖₂` (its renormalized router weight times the L2 norm of that expert's
output), and the expert's saliency is the mean over the tokens routed to it. Ranking, protected
facets and the expert-axis tensor rules are ported from the owner's `hy3-demolition-mlx`
(`src/hy3_reap.py`, `scripts/04_stream_calibrate_hy3_mlx.py`, `scripts/05_apply_reap_prune_hy3_mlx.py`;
MIT, Copyright 2026 Philip John Basile; reuse in Orvlet authorized by the owner on 2026-10-24).

- **Scope.** `model_type` `qwen3_moe` (and `olmoe`, which shares the softmax-top-k router). Every MoE
  layer holds the router `mlp.gate` and its experts either stacked on a leading expert axis
  (`mlp.switch_mlp.{gate,up,down}_proj`, the MLX layout) or one set per expert
  (`mlp.experts.<n>.{gate,up,down}_proj`, the Hugging Face layout, which the loader stacks). MLX
  affine-quantized sources are accepted for this policy only, because removing an expert is a slice of
  the leading axis (or dropping that expert's tensors) of the packed weight, its scales and its
  biases; nothing is requantized and the source's `quantization` section is kept. A layer that mixes
  both layouts or lacks an expert index is refused (`unsupported-tensor`). Dense `mlp_only_layers`
  keep their MLP.
- **Policy.** `experts: {removeFraction, protectedFacets?, minKeepPerProtectedFacet?}`.
  `removeFraction` is in (0, 0.5); the kept count is `round(num_experts × (1 − removeFraction))`, the
  same in every MoE layer, and must stay at least `num_experts_per_tok`. `experts` cannot be combined
  with `mlp`, `attention` or `layers` in one job, and `importance` does not apply to it. It needs a
  calibration file; a calibration row may carry `facet` (a short name, default `default`).
- **Protected facets.** For each named facet, each layer keeps the facet's top
  `minKeepPerProtectedFacet` (default 8) experts by the facet's own REAP mean, but only experts the
  facet actually routed to (an unrouted expert is never "protected"). A named facet that no
  calibration row carried is refused (`data-invalid`), and so is a layer whose protected experts
  exceed the keep budget (`policy-out-of-range`). The rest of each layer's budget is filled by the
  global REAP ranking (ties by expert index).
- **Surgery.** Every tensor of a planned layer whose leading dimension equals the old expert count
  and whose key is under `.mlp.switch_mlp.` or `.mlp.gate.` (weight, scales, biases) is sliced to the
  kept experts in ascending order; in the per-expert layout the removed experts' tensors are dropped
  and the kept ones renumbered `0..k-1` in ascending order. `config.json` gets the new `num_experts` and an `orvlet_reap`
  record (removed fraction, old and new counts, protected facets, per-layer kept experts); everything
  else is copied. A plan that does not cover every MoE layer is refused before anything is written.
- **Saliency evidence.** The worker writes `reap-saliency.json` (per layer and facet: routed counts,
  router-weight sums and REAP sums) next to `result.json`; Main checks its SHA-256 against
  `structure.experts.saliencySHA256` (a mismatch adds nothing) and keeps it in the job folder. The result's
  `structure.experts` records the old and new counts, the number of MoE layers and the protected
  experts; `calibration` records its hash and row count.
- **Decision.** Unchanged: the worker reloads the written folder and measures held-out loss; Main
  re-derives the decision and promotes only when `pruned.loss / original.loss ≤ maxLossRatio`.
- **Verification.** `train-worker/tests/test_reap_pruning_row1709.py` (planning, refusals, tiny
  qwen3_moe checkpoints unquantized and MLX 4-bit through the real worker), the experts cases in
  `tests/structured-pruning-row-1561.test.ts` and the UI test; real runs with
  `tests/fixtures/reap-pruning-real.row1709.mts` (receipt
  `docs/parity-workstreams/receipts/1709-reap-pruning-20261024/`).

## Request and policy (runtime validated, `@orvlet/shared/train-and-export`)

`pruneModel`: `model` (Library chat model in `safetensors` format, which is how the engine labels unquantized folders; `mlx`-labelled folders are accepted by the format check and then refused when quantized), `name`, `heldOutPath` (JSONL; `text`,
`messages`, or `prompt`/`completion`), optional `calibrationPath` (separate JSONL), optional
`recoveredModel`, and `policy`: `mlp.keepFraction` in (0,1), `attention.removeKvGroups`,
`layers.remove`, `importance` (`magnitude` or `activation`), `qualityFloor.maxLossRatio` (required),
and `recovery`: `none`, `distill` (full-parameter KL distillation from the original; steps, batch
size, sequence length, learning rate) or `adopt` (an externally or separately trained folder of the
identical pruned shape, supplied as `recoveredModel`; this is how an external-compute or Train/Fuse
recovery is re-admitted, with the same floor).

## Refusals (nothing is written to the Library)

The worker and Main reject, with a stable code: unsupported `model_type` (dense `llama`,
`qwen2`, `qwen3`, `mistral`; `qwen3_moe` and `olmoe` only with the `experts` policy), quantized sources
(except for the `experts` policy), mixture-of-experts configs with a dense policy, per-layer attention
patterns, any tensor outside the supported per-layer/embedding/norm/head set, policy values that
remove nothing, remove every layer or every KV group, or are out of range, a source README with no
declared license, a calibration row that also appears in the held-out file, identical calibration and
held-out files, an adopted folder whose config, tensor names, shapes or quantization differ from the
pruned structure, and a final held-out loss ratio above the floor. A quality-floor failure ends the
job as failed with the measured ratio; the report stays in the job folder, the folder is not added.

## Ownership and order

Main's `TrainingSupervisor` owns the job (kind `prune`) and its single process slot; the Python worker
`orvlet_pruning_row1561.py` (command `prune`) only reads local files and writes a staging folder plus
`result.json`; it never promotes. Order: validate request and files, hash source (and recovered)
tree, worker: baseline-measure the original, prune, optional distill, write staging, reload staging
from disk and measure again, hash staged tree; Main: re-hash source (unchanged) and staged tree
(equals measured), compare held-out hash and policy, re-derive the decision from the numbers
(`structuredPruningDecision`), write `.orvlet-structured-pruning.json` (excluded from tree hashes),
and only for `accepted` write `.orvlet-model.json` (derivedFrom, license carried) and move the folder
into the models folder. The output keeps the source's license text files and tokenizer files.

## Measurements

Original, pruned-before-recovery (when recovered) and final reloaded model each record: held-out
mean token negative log-likelihood and perplexity, held-out next-token top-1 accuracy, token count,
parameter count, resident weight bytes, peak memory bytes, prefill and decode tokens per second
(median of repeated runs after two warm-ups, with all samples), and 16 greedy token ids. Latency and
memory are measured on this machine in-process and are comparative, not portable benchmarks. Loss
ratio, parameter ratio, weight-memory ratio and speedups are derived in the report.

## Export

A pruned model is an ordinary unquantized dense safetensors folder in the Library, so it leaves Orvlet
through the existing `exportGguf` route with `model` set to that Library model (no adapter): Main
requires the Python add-on's GGUF-conversion capability (PyTorch, transformers, numpy, safetensors,
sentencepiece) and the shipped llama.cpp converter, refuses a folder whose `config.json` declares
`quantization` or `quantization_config` (or cannot be read), converts it to a 16-bit GGUF in the job
folder, and either moves that file to `{models}/<name>/<name>-F16.gguf` or quantizes it with the
engine (`Q8_0`, `Q6_K`, ...). The Train tab offers it as "Export an unquantized model to GGUF". The
export does not re-run the quality floor: that was decided on the MLX artifact; the GGUF is a new
conversion whose reload is checked in the Orvlet Engine (the real-export receipt). A converter
failure ends the job as failed with the converter's message and writes nothing to the Library.

## Held-out file errors

A held-out or calibration line that is not valid JSON, or not a JSON object, ends the job with the
stable code `data-invalid` and a message naming the line number; raw decoder errors are never the
user-visible message.

## Verification of the 2026-10-30 OLMoE run

The mechanism, the worker and the Main job were already implemented by commit `577fea65e` (v556
records it as missing only the Qwen3-MoE run). This lane re-ran the real artifact path and added an
independent artifact verifier so a receipt can be checked without loading weights.

Commands (add-on Python `/opt/anaconda3/bin/python`, mlx 0.32.2, mlx-lm 0.31.3):

```text
python -B -m unittest tests.test_reap_pruning_row1709 tests.test_structured_pruning_row1561 -v
  (cwd packages/desktop/native/train-worker) -> 17 tests OK

pnpm exec tsx tests/fixtures/reap-pruning-real.row1709.mts --python /opt/anaconda3/bin/python \
  --model ~/.orvlet/models/mlx-community--OLMoE-1B-7B-0125-Instruct-4bit \
  --engine packages/desktop/resources/orvlet-engine/orvlet-engine --work <scratch> --receipt <receipt> \
  --remove 0.25 --floor 1.25
  -> job completed in 25 s; decision accepted; promoted to the Library

python scripts/verify-reap-pruning-row1709.py --source <OLMoE> --pruned <promoted> \
  --saliency <receipt>/reap-saliency.json --report <receipt>/real-run.json \
  --calibration <receipt>/data/calibration.jsonl --held-out <receipt>/data/heldout.jsonl
  -> ok true, 17 of 17 checks
```

Measured on `mlx-community/OLMoE-1B-7B-0125-Instruct-4bit` (64 experts, top-8, 16 layers, 4-bit;
50 calibration rows: 40 prose + 10 code; 20 held-out rows, 3,090 tokens; protected facet `code`,
8 per layer), removing 25 % (16 of 64 per layer, 48 kept, 256 experts removed):

| | Original | Pruned |
| --- | --- | --- |
| Held-out loss / perplexity | 4.580969 / 97.609 | 4.601673 / 99.6509 |
| Loss ratio (floor 1.25) | | 1.00452, accepted and promoted |
| Top-1 next token | 0.298058 | 0.28932 |
| Parameters | 1,081,231,360 | 829,491,200 (0.767173) |
| Weight memory | 3,892,252,672 B | 2,986,233,856 B (0.767225) |
| Paired prefill / decode tok/s | 2,483.5 / 474.8 | 2,763.3 / 476.4 (1.113× / 1.003×) |

Saliency examples (REAP mean, router weight × expert output L2 norm): layer 0 top expert 41 = 0.0903,
bottom expert 7 = 0.0123; layer 15 top expert 29 = 2.4627, bottom expert 16 = 0.3227. The code
facet's top 8 experts in every layer are in that layer's kept set. The real Engine process loaded the
promoted folder in 4.4 s (`weightResidency: resident`, 2,986,827,383 B) and answered "Paris" and a
correct `square_number` function.

Exact missing checkpoint: **`mlx-community/Qwen3-30B-A3B-3bit`** (Apache-2.0, revision
`6add5f3b9ef4219603698b4b996e20a6da6d8793`, 13.4 GB) was not under `~/.orvlet/models`; its ~10 GB
pruned output would need about 24 GB and free disk was 9.9 GB, below the 40 GB lane floor. The row names
the Qwen3-MoE family, so the OLMoE run did not close it. That checkpoint was acquired afterwards on
the external Models volume and the same command was run by lane w26; see the next section. Verdict at
the time of the OLMoE run: PARTIAL.

## Verification of the 2026-10-30 Qwen3-MoE run

The checkpoint `mlx-community/Qwen3-30B-A3B-3bit` (Apache-2.0, revision
`6add5f3b9ef4219603698b4b996e20a6da6d8793`) is at
`$ORVLET_LOCAL_MODELS_DIR/mlx-community--Qwen3-30B-A3B-3bit`: 3-bit affine MLX (`group_size` 64),
48 MoE layers, 128 experts, top-8, source tree SHA-256
`fcd5c6baab8596c3db2b2c641b227ce50d732294e064c231466edcb8a58ddb9b`.

```text
LANE_RUN_TIMEOUT=5400 lane.sh run w26 -- timeout 7200 ./node_modules/.bin/tsx \
  tests/fixtures/reap-pruning-real.row1709.mts --python /opt/anaconda3/bin/python \
  --model "$ORVLET_LOCAL_MODELS_DIR/mlx-community--Qwen3-30B-A3B-3bit" \
  --engine ~/git/Orvlet/packages/desktop/resources/orvlet-engine/orvlet-engine \
  --work "$ORVLET_LOCAL_MODELS_DIR/.w26-work" \
  --receipt docs/parity-workstreams/receipts/w26-20261030/1709 --remove 0.25 --floor 1.25
  -> exit 0; job completed in 65 s; decision accepted; promoted; Engine loaded in 8.387 s

python scripts/verify-reap-pruning-row1709.py --source <Qwen3 source> \
  --pruned "$ORVLET_LOCAL_MODELS_DIR/mlx-community--Qwen3-30B-A3B-3bit-reap25" \
  --saliency <receipt>/reap-saliency.json --report <receipt>/real-run.json \
  --calibration <receipt>/data/calibration.jsonl --held-out <receipt>/data/heldout.jsonl \
  --out <receipt>/verification.json
  -> ok true, 17 of 17 checks
```

Calibration: 54 rows (44 `prose`, 10 `code`). Held-out: 22 different paragraphs, 3,214 tokens.
Policy: remove 25 %, protected facet `code`, 8 per layer, floor 1.25, no recovery. Removing 32 of
128 experts in every layer (1,536 total) leaves 96; all 384 protected code-facet experts are kept
(383 were also in the global top 96). Saliency SHA-256
`6a030e4c19ff5af97ab8335a626bf1c3eab28a75c2683501bed47af514dd010e`.

| | Original | Pruned |
| --- | --- | --- |
| Held-out loss / perplexity | 4.664268 / 106.0879 | 4.795826 / 121.0043 |
| Loss ratio (floor 1.25) | | **1.028205**, accepted and promoted |
| Held-out top-1 next token | 0.286870 | 0.283447 |
| Experts per MoE layer | 128 | 96 (32 removed in each of 48 layers) |
| Weight memory | 13,358,166,016 B | 10,186,289,152 B (0.762551) |
| Artifact regular-file bytes | 13,374,371,832 B | 10,202,152,610 B (0.762814) |
| Paired prefill / decode tok/s | 558.064 / 98.551 | 887.219 / 105.481 (1.5898× / 1.0703×) |

The promoted folder `mlx-community--Qwen3-30B-A3B-3bit-reap25` (output tree SHA-256
`7db690105fd6eacb977a9cf4f4d276f0c5d422ebe54f2f9727b14977e65d5229`, 14 regular files) stays on
the external Models volume. The real Engine listed it, loaded it in 8.387 s (`weightResidency:
resident`, `reservedWeightBytes 10,185,863,168`) and answered "Paris." and a correct
`square_number` function. Receipt:
`docs/parity-workstreams/receipts/w26-20261030/1709/`. This closes the named-family gap; the row is
Have.


## Verification boundary

Tests: policy/structure planning and refusals, tensor surgery shapes, a tiny synthetic checkpoint
through the real worker, the Main job (hash checks, floor decision, promotion/non-promotion, stale
source), and the request schema. Real acceptance: the worker and Main job against
`mlx-community/SmolLM-135M-Instruct-fp16` (Apache-2.0) with held-out rows from this repository's specs
(receipt `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1561/`). GGUF export of
a pruned model needs the converter's PyTorch dependency (a throwaway venv in the receipt run, never an Orvlet dependency); the
receipt records the real export and engine reload. Quality results describe
the named held-out rows only.
