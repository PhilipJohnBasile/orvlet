# TensorFold family parity (row 1945)

Owner request 2026-10-25: deep-dive TensorFold and compare every user-facing capability through its
latest release with Orvlet. This spec covers the second half of row 1945: the Orvlet Engine loads,
chats, tool-calls and streams for the model families TensorFold supports, with a committed receipt
per family. The capability comparison itself is
`docs/parity-workstreams/receipts/u4-20261029/1945/COMPARISON.md`.

Sources are the local TensorFold deep dive
(`docs/parity-workstreams/receipts/tensorfold-deep-dive-20261025/`) and the comparator inventory
already in the ledger; nothing is downloaded and no TensorFold code or asset is used.

## Families and the local evidence that can exist

| Family | TensorFold support (v1.1.4) | Weights on this Mac 2026-10-29 | Acceptance here |
| --- | --- | --- | --- |
| Qwen3 / Qwen3-MoE | MLX 4/6/8-bit, oQ, GGUF | `mlx-community/Qwen3-8B-4bit`, `mlx-community/Qwen3-0.6B-4bit` (HF cache), `Qwen/Qwen3-0.6B-GGUF` Q8_0 | Load, chat, stream, tool call, resident size |
| Qwen3.5 / 3.6 / 3.8 (GDN hybrid) | MLX 4/6/8-bit, MTP, DFlash2 | `Qwen/Qwen3.5-0.8B`, `Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed` | Load, chat, stream, tool call, resident size |
| LFM2 / LFM2-MoE / LFM2-VL | MLX 4/6/8-bit | None: the 2026-10-25 deep dive deleted its scratch copies | Named gap: the previous live receipt is cited, not re-run |
| Nemotron-H / Nemotron 3.5 Lightning | MLX 4-bit, oQ4/oQ6/oQ8, MTP | None | Named gap |
| GLM-4.x / GLM-5.3-Flash / GLM-5.3 DSA | MLX 4-bit, MTP, EXL3 | None: `zai-org/GLM-5.3` is config/index only | Named gap |

TensorFold also supports families outside Orvlet's promise (Step 5, Fish Omni, Kolibri, Nemotron
Bolt/puzzle/omni) and quantizations Orvlet refuses by design (ModelOpt NVFP4 with global scales,
FP8 block-128). Those are recorded as deliberate gaps in the comparison, not silently omitted.

## Acceptance

`tests/orvlet-engine-family-parity-row1945.test.ts` starts the real `orvlet-engine` binary against
the real model files and, for each present family, proves through the loopback HTTP API:

1. **Loads.** A `load` request completes within its deadline; `/api/ps` then lists the model with a
   non-zero weight size in bytes.
2. **Chats.** A non-streamed `/v1/chat/completions` request at temperature 0 returns a non-empty
   assistant message and a `usage` object with prompt and completion tokens.
3. **Streams.** The same prompt with `stream: true` and `stream_options.include_usage` delivers at
   least two content deltas, a terminal `finish_reason`, usage, and the concatenated deltas are
   non-empty.
4. **Tool-calls.** A request offering one `get_weather` function returns `finish_reason:
   "tool_calls"`, one call named `get_weather`, and JSON arguments naming the requested city.

The receipt (`ORVLET_ROW1945_RECEIPT`) records per family and model: load seconds, reply seconds,
prompt/completion tokens, streamed delta count and tokens per second, resident size, the tool call,
and the families that were absent. A present family that fails a step fails the test; an absent
family is recorded as a gap, never as a pass. The receipt's overall verdict is HAVE only when all
four families are present and pass; otherwise PARTIAL with the absent families named.

## Limits

- 4-bit MLX is the only quantization with weights here; 6-bit and 8-bit, mixed oQ and oQ4/oQ6/oQ8
  are code paths without a local artifact, so they are not claimed.
- Nemotron and GLM cannot be exercised without weights. The brief forbids downloads, so their
  engine code paths stay CODE-only evidence from the deep dive.
- LFM2's earlier live run is cited from the 2026-10-25 deep dive (chat and text-only VL); its tool
  call was refused by the 350M chat template, so even that run did not prove LFM tool calls.
- Tool-call reliability is a model property as much as an engine property. The test uses a
  deterministic prompt and temperature 0 but does not retry; one model can occasionally answer in
  prose instead of calling the tool. That is reported, not hidden.
- This row proves the engine protocol, not the desktop UI. The desktop path for these models is
  covered by the existing real-model qualification rows.

## Executed

Filled from the run recorded in
`docs/parity-workstreams/receipts/u4-20261029/1945/README.md`.

## Not run

- Nemotron-H and every GLM family: no weights on this Mac, and the brief forbids downloads.
- LFM2: no weights on this Mac (the deep dive deleted its scratch copies).
- 6-bit and 8-bit MLX, mixed oQ, NVFP4/FP8 import, MTP and DFlash2 drafting: engine code paths only;
  see the comparison's deliberate gaps and the existing MTP/DFlash rows.
