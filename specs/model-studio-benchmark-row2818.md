# Standard benchmark harness (row 2818)

Model Studio (`specs/standalone-desktop.md` applies: local-first, no network beyond the user's own endpoints).

## Behaviour

`orvlet_benchmark.py` scores a local model, with or without an adapter, on HellaSwag (continuation log-likelihood), MMLU (next-token choice) and GSM8K (last number of a generated answer) using the benchmark's own published row schema, offline and greedy; the model loads once and the same rows are scored for the adapter and its parent. Results include the sample size and a confidence half-width, flag differences within noise, and are saved as BENCHMARKS.json beside the model card (row 2816). The harness scores through the Python worker, not the Engine.

## Verification

`tests/studio-benchmark-row2818.test.ts`; real app run `app-part1/` (HellaSwag, 20 rows); worker runs of all three suites `row2818/real-run.json`.

## Not run

- MMLU and GSM8K in the app UI (worker level only); full-size benchmark files (small samples were used).
