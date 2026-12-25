# Orvlet Engine: long-context tool-call divergence canary for quantized weights and KV (row 1966)

## Scope and ownership

The Engine owns a canary that replays a recorded long tool-calling transcript against a
quantized model or an int4/int8 key/value cache setting and reports, versus the BF16/16-bit-KV
baseline, the first-token top-1 flip rate at probe points along the transcript and whether the
next tool call is still well-formed. It exists to catch a quantization or KV-precision change
that steers a long agentic session off its tool protocol before the setting is promoted.

A transcript is chat messages whose assistant tool calls appear as canonical JSON text in the
content (the shape a recorded session replay carries), with the offered tools described in the
system text; the harness builds it deterministically from a seed, sizes it to a target token
count with the loaded model's own tokenizer, and can dump/reload it as JSON so a run replays a
recorded artifact rather than a generator. Probe points are transcript prefixes ending at a
tool-result boundary; at each probe the next token is read greedily with the engine's own token
identity capture (`qualificationTokenIDsRequested`, ordinary serial MLX text generation), and
the following bounded generation is parsed for a well-formed tool call (a JSON object whose
`name` is offered and whose arguments parse). Flip rate counts probe points where the baseline
and the candidate disagree on that first token.

This row covers MLX text models and their 16/8/4-bit key/value settings
(`NativeLoadProfile.kvPrecision`) and separately quantized weight artifacts. It does not cover
GGUF caches, sampling above temperature 0, or claim that a flip is a regression by itself —
the receipt reports the rate and the well-formedness counts; the owner judges them.

## Acceptance

1. The transcript builder is deterministic (same seed, same messages), targets a token count
   with a real tokenizer, and round-trips through JSON so a recorded transcript replays
   identically.
2. The flip-rate and well-formedness math is pure and fixture-tested: probe comparisons over
   synthetic token-ID series produce exact flip counts and rates; the tool-call parser accepts
   a well-formed call and rejects trailing garbage, unknown tool names and unparseable
   arguments.
3. With an opt-in local model home, the canary replays a real long transcript against a
   baseline and a candidate variant through the ordinary load path (one resident model at a
   time) and emits a receipt reporting per-arm token counts, probe points, flip counts and
   rates with Wilson 95% intervals, and next-tool-call well-formedness counts.
4. The 50-100k-token replay scale is proven on a model whose window admits it (Flint, int4
   weights, 55k tokens), and the quantized-weights/KV flip-rate comparison is proven on the
   Qwen3-0.6B bf16 vs 4-bit pair at the largest window that pair admits (about 36k tokens).

## Executed

- Unit tests (transcript determinism and token target, JSON round-trip, well-formed tool-call
  parser, flip-rate math, mismatched-row refusal, Wilson reference values): all green through
  `node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --skip-build --filter
  "EngineWilsonIntervalTests|EngineQuantRegressionSuiteRow1965Tests|EngineToolCallDivergenceCanaryRow1966Tests"`.
- Real pair, short transcript (opt-in `ORVLET_ENGINE_TEST_MODEL_HOME`):
  `lane.sh gpu k5a -- timeout 2400 node packages/desktop/scripts/run-orvlet-engine-swift.mjs test
  --skip-build --filter "EngineToolCallDivergenceCanaryRow1966Tests/theRealPairReplaysATranscriptAndReportsFlipRate"`
  → 82 turns, 8 probes (187-3507 prompt tokens), bf16/fp16-KV vs 4-bit/fp16-KV: 0/8 flips,
  Wilson 95% [0, 0.3244], well-formed 8/8 and 8/8, 18.803 s (`receipt-pair-3k.json`).
- Real pair, long transcript — four `divergence-canary` CLI runs
  (`--transcript-tokens 32000 --seed 1966 --max-tokens 64`, 40960-token window, 802 turns,
  probes at 187/5072/10005/15077/20338/25586/30823/36095 prompt tokens):
  - 4-bit weights vs bf16 baseline, fp16 KV: 0/8 flips [0, 0.3244], well-formed 8/8 vs 8/8
    (39.58 s, `receipt-weights4bit.json`).
  - bf16 weights, 8-bit KV vs fp16 KV: 0/8 flips [0, 0.3244], well-formed 8/8 vs 8/8
    (112.72 s, `receipt-kv8.json`).
  - bf16 weights, 4-bit KV vs fp16 KV: 8/8 flips [0.6756, 1], well-formed 8/8 vs **0/8**
    (86.58 s, `receipt-kv4.json`).
  - 4-bit weights, 4-bit KV vs bf16/fp16: 8/8 flips [0.6756, 1], well-formed 8/8 vs **0/8**
    (78.79 s, `receipt-weights4bit-kv4.json`).
- Flint feasibility probe: `lane.sh gpu k5a -- timeout 1800 node
  packages/desktop/scripts/run-orvlet-engine-swift.mjs test --skip-build --filter
  "EngineToolCallDivergenceCanaryRow1966Tests/temporaryFlintProbeChecksCaptureAndTurboQuant"` →
  Flint int4 loads (resident kernel, parity 7/8, 26.85 s), TurboQuant KV refused
  (`invalid_input`) and token identity capture refused (`unavailable_capability`: probes need
  ordinary serial MLX text generation).
- Receipts, commands and the acceptance gate table:
  docs/parity-workstreams/receipts/k5a-20261029/1966/ (verdict PARTIAL at that time, limited by
  acceptance 4).
- 50-100k-token replay, completed on Qwen3.5-0.8B (`max_position_embeddings` 262,144; BF16
  weights 1.75 GB) with a locally quantized 4-bit artifact (mlx_lm.convert, 4.508 bits per
  weight) and an int4-KV arm, 65,536-token context, deterministic 1,240-turn transcript at a
  50,000-token target, probes at 187 / 7,788 / 15,624 / 23,798 / 31,799 / 39,969 / 48,113 /
  56,276 prompt tokens:
  - 4-bit weights vs BF16/FP16-KV: 5/8 flips = 0.625, Wilson 95% [0.3057, 0.8632], well-formed
    8/8 vs 8/8 (`receipt-weights4bit-50k.json`; a repeat run produced a byte-identical receipt).
  - int4 KV vs FP16 KV, BF16 weights: 4/8 flips = 0.500, Wilson 95% [0.2152, 0.7848],
    well-formed 8/8 vs 8/8 (`receipt-kv4-50k.json`).
- Receipts, commands and the acceptance gate table:
  docs/parity-workstreams/receipts/w108-20261030/1966/ (verdict HAVE).

## Not run

- int8 KV above 64K: the engine refuses an 8-bit cache on a >64K window until the checkpoint
  passes the 64K needle admission (`kv-needle`); int4 KV is ungated and is the KV arm measured.
- Transcripts above 56k prompt tokens (the 65,536-token context used here); the model's 262k
  window admits larger runs without a code change.
- GGUF long-context replay and TurboQuant KV mode.
- UI surfaces.
