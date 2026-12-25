# Row 1550 — Unified-memory MoE placement measurement study: pre-registration

Status: pre-registration with a static-baseline harness defined. The study's
deliverable is the measurement and a falsifiable adopt/reject conclusion;
no adaptive placement ships unless the study passes its own gates.

## Named checkpoint (present on disk)

`mlx-community/OLMoE-1B-7B-0125-Instruct-4bit` under `~/.orvlet/models`
(64 experts/layer, top-8, 16 layers, 4-bit, ≈3.6 GB). This is the study
checkpoint. The GGUF MoE alternative (`unsloth/Qwen3-30B-A3B` Q4_K_M, 17 GB)
is recorded as a secondary candidate, not used for the primary curves.

## Exact missing input

There is **no placement study harness in the engine**: no shadow-choice
recorder, no CPU/GPU expert-service curve emitter, and no contention fixture
exist in `packages/desktop/native/orvlet-engine` (adjacent only:
`EngineGovernor` admission, `EnginePower`, `EngineResourceUtilization`).
Ledger gates are worded "After the build". The build (product code) is out of
scope for a measurement-only wave, so the executable remainder today is the
static baseline measurement below, which the future harness must reproduce
unchanged as its baseline cell.

## Pre-registered protocol (execute verbatim after the harness build)

1. **Frozen service curves**: for expert sizes present in the checkpoint,
   time one expert MLP (gate/up/down at the checkpoint's shapes/dtypes) on
   GPU and on CPU across batch widths 1/8/64 routed tokens; freeze the two
   curves in the receipt before any placement run. No curve may be refit
   after seeing end-to-end results.
2. **Static baseline**: current whole-model GPU-resident execution, unmodified.
   Greedy, 512-token prompt / 128-token generation, ≥ 5 repeats; report
   TTFT, prefill tok/s, decode tok/s, resident bytes, energy (EnginePower)
   and thermal state. (Baseline sample measured 2026-10-19 on this Mac via
   mlx-lm, whole-model resident, greedy, 512-token prompt / 128 output
   tokens: load 0.64 s; five run wall times 0.854 / 0.554 / 0.496 / 0.368 /
   0.370 s, median 0.496 s; greedy first token IDs identical across all
   five runs. Harness: `/private/tmp/w5studies/olmoe-baseline.py`. This is a
   reference-runtime baseline sample, not the Orvlet-engine baseline cell
   the built harness must record.)
3. **Shadow choices**: the harness records, per token, which experts the
   frozen curves would place on CPU vs GPU, **without executing them there**;
   checkpoint outputs must remain token-identical to the static baseline.
4. **Quiet vs contended**: repeat baseline + shadow under (a) quiet machine
   and (b) a CPU+memory contention fixture (fixed worker count and footprint,
   recorded in the receipt), counterbalanced AB/BA across ≥ 5 pairs, reported
   separately with placement/cache/state ablations.

## Pre-registered benefit threshold (falsifiable)

Adopt adaptive placement for study follow-up only if the shadow-predicted
end-to-end decode improvement is ≥ 10% at the median in the contended
condition **and** ≥ 0% (no regression) in the quiet condition, with
synchronization overhead measured — not modeled — included. Any other
outcome concludes **reject**, which completes the row as a study per the
ledger gate. Discrete-GPU/PCIe equations and estimated bytes are not evidence.

## Acceptance mapping (ledger v475 gates)

- "Harness emits receipt with frozen curves, static-baseline timings, shadow choices" → steps 1–3. Blocked on the harness build; baseline protocol fixed above.
- "Quiet and contended runs counterbalanced, ablations reported" → step 4. Blocked on the harness build.
- "Receipt states adopt or reject against the pre-registered threshold" → threshold stated above; verdict pending the build + runs.

## Executed addendum (2026-10-19): harness built, verdict reject

Harness: `scripts/moe-placement-study-row1550.py` (reference runtime mlx-lm
0.31.3, not the Orvlet native engine — the engine baseline cell is still
future work). Checkpoint re-fetched at exact revision
`e23844197887b031e7ddddbb0b8959c5a6853a7b` into
`~/.orvlet/models/mlx-community--OLMoE-1B-7B-0125-Instruct-4bit`;
`model.safetensors` SHA-256
`472151b0e490c93f409caec4ba36524048183118403192a261d2df5645a21bf9` matches the
Hugging Face LFS oid. Receipt:
`docs/parity-workstreams/receipts/moe-study-row1547-1550.json`
(Apple M5 Max, greedy, 512-token prompt / 128 generated tokens):

- Frozen quiet service curves (one SwitchGLU expert-batch, median ms):
  GPU 0.50 / 0.88 / 1.52 at batch 1 / 8 / 64; CPU 1.65 / 7.48 / 53.94.
  Measured GPU↔CPU sync overhead 0.21 ms. CPU service never beats GPU
  service at any measured width, with or without contention.
- Static baseline: load 0.27 s; five walls 0.207 / 0.205 / 0.206 / 0.208 /
  0.203 s (median 0.206 s), median TTFT 0.070 s, median decode step
  2.74 ms, peak memory 4.49 GB, greedy tokens identical across all runs.
- Shadow choices: 7,372 expert batches recorded, 0 would be placed on CPU
  under the frozen curves; outputs token-identical to the baseline.
- Quiet vs contended (4 busy-spin CPU workers, AB/BA over 5 pairs): median
  walls 0.210 s quiet, 0.235 s contended; contended curves unchanged in
  ordering, still 0 CPU placements.
- Verdict against the pre-registered threshold: **reject** (predicted
  end-to-end decode delta 0.0 quiet and contended; threshold needs ≥ 0.10
  contended). On this unified-memory machine the GPU service curve
  dominates, so no adaptive placement ships. Reproduce with:
  `python3 scripts/moe-placement-study-row1550.py --model-dir
  ~/.orvlet/models/mlx-community--OLMoE-1B-7B-0125-Instruct-4bit
  --revision e23844197887b031e7ddddbb0b8959c5a6853a7b --out <receipt>`.

## Receipt invariants and optional KV-growth / memory-pressure cells

`tests/moe-placement-study.row1550.test.ts` guards the recorded receipt
above: the pre-registered threshold string, frozen GPU/CPU curves at batch
widths 1/8/64 (quiet and contended), the baseline token-identical flag
(corroborated by the per-run token hashes), shadow batch counts above zero
with zero CPU choices, and the verdict agreeing with the recorded quiet and
contended deltas against that threshold. The test reads the receipt only;
it never reruns the study.

The harness additionally defines two descriptive, opt-in measurement cells
(`--kv-memory-cells`; code only until a future run is scheduled, with no
results recorded yet): KV growth repeats greedy generation at 32/64/128
generated tokens and records per-cell wall time, decode step, token count
and peak/active memory plus the peak-memory growth per generated token
between the smallest and largest cells; memory pressure holds a fixed,
recorded allocation (`--memory-pressure-bytes`, default 1 GiB) during one
generation and records it beside an unpressured control. These cells are
off by default, so the protocol above reproduces unchanged, and when run
their readings are reported beside — never inside — the frozen curves,
shadow prediction or verdict: they cannot refit a curve or change the
adopt/reject threshold.

## Orvlet-engine baseline cell (2026-10-20)

`scripts/moe-placement-engine-baseline-row1550.py` records the static-baseline
cell on the Orvlet Engine itself, through the real helper's private stdio
control channel and authenticated loopback HTTP (the client of
`scripts/verify-qwen-native-family-acceptance.py`). Same checkpoint and
revision, whole-model GPU-resident load (`weightResidency: resident`), prompt
reuse off, greedy, 128 generated tokens. The raw-text completions route
re-tokenizes its prompt, and the harness's concatenated ids do not survive
that (repeat boundaries merge: they decode to text that re-tokenizes to 505
ids), so the cell uses the first 512 ids of the repeated prompt text's own
tokenization, which round-trip exactly; the receipt records the engine's
tokenization of that text against those ids and the engine's reported prompt
token count.

Per cell: one unrecorded warm-up, then five quiet runs and five AB/BA
counterbalanced quiet/contended pairs with the harness's contention fixture
(four busy-spin CPU worker processes). Each run records TTFT, decode rate, the
median inter-token interval, the engine's own llama-style `timings`, status
memory fields, residency and `ProcessInfo` thermal state before and after,
and the kernel's per-process energy counters for the engine process
(`proc_pid_rusage` `RUSAGE_INFO_V6` `ri_energy_nj` / `ri_penergy_nj` deltas).
Those counters are CPU energy the kernel attributes to that process; they do
not include GPU energy. GPU energy comes from IOReport, the private
`/usr/lib/libIOReport.dylib` interface that unprivileged tools such as macmon
read: the "Energy Model" group's "GPU Energy" channel, sampled before and
after each run without root (no `sudo`, no `powermetrics`). It is system-wide,
not per process: any other process's GPU work during the run is counted, so it
is recorded only in a quiet window and reported as system GPU energy. Every
channel and unit is recorded as read. On the M5 Max checked on 2026-10-20 the
"GPU Energy" channel (nJ) tracks GPU load, while "CPU Energy" and "DRAM0" read
zero, so package energy stays not-run. Nothing is estimated. The load's cost
(load seconds, MLX peak, process disk reads and the number of mapped-load log
lines) is recorded as `loadCost`. `pmset -g therm` is recorded verbatim before
and after.
The reference runtime (mlx-lm) then generates greedily from the engine's own
prompt ids; the cell passes only if every engine run's text is identical and
equals the reference text.

The cell executes no placement change, so it is a baseline, not a verdict
input: it cannot refit the frozen curves or change the recorded reject. It
runs on an APFS clone of the checkpoint in an otherwise empty models folder so
that catalog scanning reads nothing else.
