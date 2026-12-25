# LFM2.5-24B-A2B acceptance (row 2015)

## Problem

LFM2.5-24B-A2B is a 40-layer `lfm2_moe` checkpoint: 30 short-convolution layers and 10 full-attention
layers, 64 routed experts with 4 per token, 4-bit MLX weights. The engine's upstream `LFM2MoEModel`
supports load, chat, streaming and LFM2's Pythonic tool-call format, but a hybrid prompt cache could
not keep its short-convolution state: the recurrent checkpoint recorder required Gated DeltaNet's
convolution + recurrent pair and refused LFM2's single convolution array, so a follow-up turn could
not reuse the retained prompt.

## Behaviour

- `NativeShortConvPromptReuse` names `lfm2` and `lfm2_moe` with a `conv` + `full_attention`
  `layer_types` schedule as qualified for hybrid prompt reuse (metadata only).
- A `MambaCache` layer may hold one (LFM2 short convolution) or two (Gated DeltaNet) non-empty state
  arrays. `NativeRecurrentCheckpoints.capture` and `restore` accept both, restore exactly what was
  captured and keep the layer's offset at the checkpoint position.
- `MLXEngine` enables recurrent prompt reuse for a language-loaded LFM2/LFM2.5 checkpoint, in
  addition to `prism_hadamard_qwen35`. The recorder still records nothing for any other cache layout.
- Chat, streaming and OpenAI tool calls flow through the existing upstream model and parser
  (`toolCallFormat == .lfm2`); no new parser was added.

## Executed (2026-10-30)

Checkpoint: `$ORVLET_LOCAL_MODELS_DIR/LiquidAI--LFM2.5-24B-A2B-MLX-4bit` (21 GB on disk,
13,567,188,992 declared weight bytes after 4-bit quantization).

```
$ lane.sh build w33 -- node packages/desktop/scripts/run-orvlet-engine-swift.mjs build --build-tests
Build complete! (16.80 sec)

$ ORVLET_ROW2015_LFM25_FOLDER='…/LiquidAI--LFM2.5-24B-A2B-MLX-4bit' \
  lane.sh run w33 -- node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --skip-build \
  --filter 'LFM25Row2015Tests'
Test run with 4 tests in 1 suite passed after 32.326 seconds.
```

| Gate | Result |
|---|---|
| Load | ready in 14.93 s (3.34 s warm page cache); context 131,072; 13.57 GB weights; 22.46 GB peak RSS |
| Chat | 200; 20 prompt / 24 completion tokens in 516 ms (~46.5 tok/s) |
| Stream | 200; 24 content deltas; `[DONE]` present |
| Pythonic tool call | 200; `get_weather` with `{"city":"Paris"}` parsed from LFM2 markup (39 output tokens in 866 ms) |
| Follow-up reuse (HTTP) | 1,497 prompt tokens, **1,024 reused** at 512-token prefill; prefill 262 ms cold → 107 ms warm; reply identical to the cold run |
| Conv-state reuse (model) | 30/30 short-convolution layers; kept checkpoints at 576 and 640 and the prompt end all hold one state array per layer; a prompt sharing 620 tokens resumed at 576 (108 prompt forwards vs 684 cold); raw row and 6-token reply equal the cold run bit for bit |

Peak resident set size 22,458,417,152 bytes; no swap. The HTTP reuse test loads with
`promptLookupTokens: 0` and `prefillChunk: 512`: prompt lookup is a separate draft mode that owns the
forward loop and suppresses prompt-cache admission by design, and a 512-token prefill gives the
1,497-token prompt complete chunk checkpoints. The direct model test uses a 64-token prefill.

## Not run

- 6-bit and 8-bit LFM2.5 checkpoints (only the 4-bit pack is local).
- Long-context (near 131,072) prefill or generation.
- Electron UI fixture; this row is engine behavior, exercised through the Engine's own HTTP server.

## Verification

`NativeRecurrentPromptCheckpointsTests` (12 tests) and `LFM25Row2015Tests` (4 tests) pass. Receipt:
`docs/parity-workstreams/receipts/w33-20261030/2015/`.
