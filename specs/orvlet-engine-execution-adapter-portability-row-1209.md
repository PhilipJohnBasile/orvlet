# Engine-owned execution adapter portability (row 1209)

Ledger row 1209 (MLX LLM comparator, revised v239 criterion) asks for one validated operation contract
through two qualified native Engine workers and a controlled reference, with inference ownership kept
in the Engine. Its acceptance gates are:

1. The same admitted operation gives a consistent shape, dtype and output on two qualified backends.
2. An unsupported operation or backend is refused rather than claimed to run identically.
3. The UI stays on services, and the same Engine owns cancellation and memory and rejects stale results.

## The adapter and its operation

The execution adapter is `NativeMLXEngine.respondToAPI`. It is the single turn owner for both native
workers: MLX (mlx-swift) and GGUF (llama.cpp/ggml statically linked through CLabGGUF). Both are
driven by `EngineModelHost`, which owns the turn gate, slots and `EngineGovernor` leases. The operation
is the generation contract the app already sends: an OpenAI chat-completions request (messages,
temperature, max_tokens). No new public API or renderer path is added. The renderer and UI reach the
Engine only through Main's engine service and its authenticated loopback endpoint
(specs/orvlet-engine.md).

The controlled reference is the existing stdio `benchmark` token-identity qualification
(specs/orvlet-engine-performance-qualification.md). It takes a frozen literal input token-ID array and
returns the emitted non-terminal greedy token IDs. Before this row, only serial MLX provided it. A
GGUF turn did not refuse a capture request; it returned no IDs, so the benchmark failed afterwards.
This row adds the same receipt to the ordinary one-at-a-time GGUF turn, inside the existing seams:

- `lab_gguf.cpp` `generate_rendered`: `input_token_ids` in the sampling options replaces tokenization
  (raw route only, no template or BOS). `capture_token_ids` collects each counted, sampled,
  non-terminal ID (at most 4096) and returns it as `token_ids` with the answer. The bridge refuses
  either option on a batched load, with self-speculation/MTP/draft, context shift, a kept rolling
  context, cache warming or per-token rules.
- `NativeAPIGeneration.generate(model:)`: refuses capture with tools, thinking, structured output,
  log-probabilities, controlled generation, speculation, a kept cache or a batched load
  (`unavailable_capability`). It sends `require_full_context`, never shifts, and requires the
  returned ID count to equal completed usage.
- `NativeMLXEngine.respondToAPI`: literal input is admitted for a serial GGUF turn without
  speculation, and is checked against the GGUF vocabulary size. A capture turn takes no rolling
  kept context.

## Qualification

`ExecutionAdapterPortabilityRow1209ModelTests` runs four artifacts of one model family (Qwen3-0.6B).
They are cloned copy-on-write into a private library opened by one `EngineModelHost`:

| Fixture | Worker | Role |
| --- | --- | --- |
| mlx-community/Qwen3-0.6B-bf16 | MLX | Reference |
| unsloth Qwen3-0.6B-BF16.gguf | GGUF | Same weights and precision on the other worker |
| mlx-community/Qwen3-0.6B-4bit | MLX | Quantized |
| Qwen3-0.6B-Q8_0.gguf | GGUF | Quantized |

- **Contract:** the same chat-completions requests over loopback on every worker. The response has
  the same keys, the same `prompt_tokens` and a valid finish reason. `/v1/apply-template` and
  `/v1/tokenize` render and tokenize the input identically.
- **Controlled reference:** the MLX bf16 tokenization of each prompt is frozen as literal IDs and
  run through every worker's qualification route, 32 greedy tokens each. Tolerances are fixed in
  advance:
  - GGUF bf16 against MLX bf16 must agree for at least 16 tokens, or the whole answer if it is
    shorter. The weights and precision are the same, and only kernel accumulation order differs.
  - The quantized workers must match the first greedy token.
  - The actual prefix lengths are recorded.
- **Refusal:** thinking with capture, an ID outside the vocabulary, and literal input without
  capture are refused with the same code on both workers, and no result is claimed.
- **Memory:** a 64 MiB governor budget refuses both loads with `resource_pressure` and leaves nothing
  reserved.
- **Cancellation:** on both workers, an in-process cancellation after the first text stops the turn,
  delivers no completion and returns the governor to its resident reservation. An HTTP cancel through
  `POST /v1/mtplx/cancel/{id}` (the registry chat uses) ends the request with 499 `request_cancelled`.
  The next request is then served, and unloading releases every lease.
- **Stale results:** changing a loaded weight file's identity during a turn discards that turn's
  result ("changed … Reload the model") on both workers. The next request is refused before it
  generates.

## Limits

This qualifies the ordinary serial turn of each worker. Batched GGUF, MLX continuous batching,
speculative/MTP decoding and controlled generation keep their own tests and are refused by the
qualification route. Greedy agreement is a reference check, not a quality or speed claim. The
Electron app and the release bundle are not part of this gate.

## Executed (2026-10-10)

- Debug engine and test build: `lane.sh build … run-orvlet-engine-swift.mjs build --build-tests` completed.
- `NativeQualificationInputTests`: 8/8 passed. `ExecutionAdapterPortabilityRow1209ModelTests`: 5/5
  passed with the four real Qwen3-0.6B artifacts on `lane.sh gpu`.
- The built `orvlet-engine` binary, driven over stdio control and loopback, ran the same contract,
  reference, refusal and HTTP cancellation checks with no failures.
- GGUF bf16 and GGUF Q8_0 greedy IDs equal the MLX bf16 reference on all three prompts. MLX 4-bit
  agrees on two prompts and for 5 tokens of the third, which is a quantization difference.
- Receipt: docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1209/.

## Not run

Repository pnpm gates, the Electron app, a release build, the GGUF capture path with
`promptReuse: true` at runtime, and any batched, speculative or controlled-generation qualification.
