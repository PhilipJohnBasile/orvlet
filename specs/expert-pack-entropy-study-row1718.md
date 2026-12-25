# Entropy-coded expert pack headroom study (row 1718)

Status: study command contract. The command measures; it changes no serving path, no pack and no
engine default. An engine change (entropy-coded expert reads) is proposed only when a recorded
study verdict says the bytes saved per token are worth more time than the added decode costs.

Origin: the canonical-Huffman row codec and its row-parallel Metal decode follow an earlier
entropy-decode project by the same author (MIT, Philip John Basile; its kernel is the decode the owner validated in
`iliria`'s `codec_row_huff.h`, Apache-2.0). The owner authorized reusing his solely authored code
in Orvlet under Apache-2.0 on 2026-10-24. No code from `iliria`'s colibri-derived parts is used.
`THIRD-PARTY-NOTICES.md` names both sources.

## Command

```text
orvlet-engine expert-entropy-study --input <pack folder> [--output <file.json>]
    [--shards all|<n>] [--allow-partial] [--repeats <n>] [--storage-file <file>]
```

- `--input` is an MLX mixture-of-experts folder with `config.json` and
  `model.safetensors.index.json`. Every shard the index names must be present unless
  `--allow-partial`, which studies the shards that are present and records the pack as not fully
  installed.
- `--shards <n>` studies the first `n` present shards (index order) that hold routed-expert codes;
  `all` (default) studies every one.
- The verdict is printed as one JSON line and, with `--output`, written there.

## What is measured

1. **Routed-expert codes.** A tensor counts when `NativeExpertStreaming.isRoutedExpertTensor` names
   it and it holds packed codes: a JANGH `.tq2_packed` bank, or an integer (`U8`/`U32`) `.weight`
   with a sibling `.scales` (MLX affine/MXFP4 codes). Scales, biases and norms are not coded.
   The bytes are read straight from the safetensors data section (`pread`); no model is loaded.
2. **Symbols and code.** Each byte gives two 4-bit symbols, low nibble first. Every tensor gets one
   canonical Huffman code (16 symbols, code lengths at most 15) from its own histogram; every row
   (the last dimension, in bytes) is coded independently and starts on a byte boundary, so a row
   decodes without its neighbours. The lossless size of a tensor is its payload plus 4 bytes of row
   offset per row plus 16 bytes of code lengths. The report also gives each tensor's order-0
   nibble entropy, the bound a static per-tensor code cannot beat.
3. **GPU decode, bit-exact.** Every studied tensor is encoded on the CPU and decoded on the GPU by
   an MLX custom Metal kernel: one thread per row, the code's lookup table (one byte per slot: symbol
   in the low nibble, length in the high nibble) copied into threadgroup memory. The decoded symbols
   are repacked into bytes and compared with the original bytes on the GPU; any difference fails
   the study (`decode_mismatch`) and no verdict is written.
4. **Decode time.** Per tensor, median wall time of `--repeats` (default 5) decodes after one
   warm-up, from command submission to completion. Two shapes are timed: the whole tensor
   (throughput) and one token's share, the rows of `num_experts_per_tok` experts of one layer in one
   launch (latency, including launch cost), which is how a streamed decode step would read them.
5. **Storage throughput.** Sequential `pread` of up to 4 GiB of one studied shard (or
   `--storage-file`) with `F_NOCACHE`, in 16 MiB reads. Beforehand `mincore` reports what fraction of
   those pages were already resident; a fraction above 0.05 is recorded, because then the number is
   partly a page-cache read and not an SSD read.
6. **Per-token bytes.** For each routed layer, code bytes per expert = the layer's routed code bytes
   ÷ `num_experts` (`n_routed_experts`). Code bytes per token = `num_experts_per_tok` × the sum over
   routed layers; layers not studied use the studied layers' mean. This is the miss bound: every
   selected expert read from storage. A store hit reads nothing and decodes nothing, so a hit rate
   scales saved bytes and decode work alike and does not change the verdict.

## Verdict

- `bytesSavedPerToken = codeBytesPerToken × (1 − compressedBytes ÷ codeBytes)`.
- `storageMillisecondsSavedPerToken = bytesSavedPerToken ÷ storage throughput`.
- `decodeMillisecondsAddedPerToken = routed layers × the measured one-token decode latency`
  (per-layer latency averaged over studied layers).
- `headroom = storageMillisecondsSavedPerToken > decodeMillisecondsAddedPerToken`;
  `proposeEngineChange = headroom && pack.streamable && pack.installed`.

The JSON records the pack (`path`, `modelType`, `streamable` from `NativeJANGHExpertStore.supports`,
`installed`, shards studied and missing), per-tensor results, the totals, the inputs above, the
device, and the verdict. A pack the expert store does not stream (for example an MLX affine MoE
that loads resident) is studied the same way and recorded `streamable: false`: its verdict says
whether the codes have headroom, not that an engine change is proposed.

## Limits

- One static code per tensor; no context modelling, no rANS, no fused decode-and-matmul (the
  owner's measurements found fused shapes slower).
- Timing is for this Mac and this pack; it is comparative, not a benchmark.
- The study reads codes from disk once; it does not exercise the serving expert store.

## Verification

`ExpertEntropyStudyRow1718Tests.swift`: code lengths satisfy Kraft with equality, canonical
encode/decode round trips on the CPU (skewed, uniform, single-symbol and empty-histogram rows),
GPU decode is bit-exact on synthetic tensors and on MLX-quantized codes, a corrupted payload is
detected, and the verdict arithmetic. Real runs and receipts:
`docs/parity-workstreams/receipts/1718-entropy-pack-study-20261024/`.

## Executed (2026-10-30)

The built engine (`packages/desktop/resources/orvlet-engine/orvlet-engine` 0.1.0, no rebuild) ran

```text
orvlet-engine expert-entropy-study \
  --input ~/.orvlet/models/mlx-community--OLMoE-1B-7B-0125-Instruct-4bit \
  --output docs/parity-workstreams/receipts/r2-20261030/1718/entropy-study.json --repeats 5
```

on the installed `mlx-community/OLMoE-1B-7B-0125-Instruct-4bit` pack (16 routed layers, 64
experts, top-8, one shard, 3.6 GB). All 48 routed-expert code groups (3,221,225,472 code bytes)
decoded bit-exactly on `applegpu_g17s`; maximum code length 6. Canonical Huffman copied
3,037,794,195 bytes (ratio 0.9431, per-group median 0.9422, range 0.9386–0.9471); the order-0
entropy bound is 2,993,518,946 bytes (0.9293), median 3.7178 bits/nibble. Per-token code bytes
402,653,184; bytes saved 22,928,910. Decode adds 25.282 ms/token; the measured 24.87 GB/s storage
read (resident fraction 1.0, so a page-cache read) values the saving at 0.922 ms. No headroom:
the break-even storage bandwidth is 0.907 GB/s, so even a cold SSD at 1 GB/s would not pay for
the decode. Verdict `streamable: false`, `headroom: false`, `proposeEngineChange: false`.

The pack the streaming store serves (`OsaurusAI/Naive-N0.5-Flash-JANGH2` @
`6e56b97538fcfb2f4cb11c1072028e0ba05d5a7e`, row 1547) is not installed, so the literal
"installed streamed MoE pack" case remains missing; this run proves the codec, GPU decode and
verdict arithmetic on a real installed MoE whose config `NativeJANGHExpertStore.supports`
reports as not streamable.

## Executed (2026-11-02)

The streamed pack is installed on this Mac on the external volume, so the row's literal case ran:

```text
lane.sh gpu w36 -- timeout 1800 orvlet-engine expert-entropy-study \
  --input "$ORVLET_LOCAL_MODELS_DIR/OsaurusAI--Naive-N0.5-Flash-JANGH2" \
  --output docs/parity-workstreams/receipts/w36-20261030/1718/entropy-study.json --repeats 3
```

Exit 0, 22,282 ms, `applegpu_g17s`. `NativeJANGHExpertStore.supports` reports `streamable: true`;
all 18 indexed shards are present (`installed: true`), 256 experts, top-8, 47 routed layers. The
studied shards hold 46 `.tq2_packed` routed-expert groups in 37 layers (3,196,370,432 code bytes per
layer on average; `incompleteGroupsSkipped: 0`). Canonical Huffman copies 31,943,819,264 bytes to
31,757,853,539 bytes (ratio 0.99418; order-0 entropy bound 31,266,734,799). Every group decodes
bit-exactly on the GPU. Per token 1,268,040,122.8 code bytes, 7,382,085.4 bytes saved; decode adds
44.096 ms while the measured 6.978 GB/s storage read (resident fraction 0.19, so partly page-cached)
values the saving at 1.058 ms. Verdict: `headroom: false`, `proposeEngineChange: false`. Receipt
`docs/parity-workstreams/receipts/w36-20261030/1718/`.
