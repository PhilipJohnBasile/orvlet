# EXL3 routed experts and Sushi packs

Status: reader, Metal kernels, routed backend, qwen4_exp model wiring, the
merged bf16 n-gram table and YaRN implemented; no real Sushi pack has been
loaded or generated with. Related:
[qwen4-exp-architecture](qwen4-exp-architecture.md).

## Target pack

`beamster/Qwen3.8-Flash-Next-Sushi-4bpw@f25c0c4acdc44289a9cc6dab7f0eb788d1125ded`
(`qwen4_exp`). Only `config.json`, `generation_config.json`, `README.md`,
`model.safetensors.index.json` and safetensors headers (8-byte length + JSON,
fetched by HTTP byte range) were downloaded, plus one byte-ranged expert
(layer 0 `gate_proj` expert 0: trellis, `suh`, `svh`; 826 KB) and the matching
expert slice of the bf16 source
`Qwen/Qwen3.8-Flash-Next@de4b8e4d43b917e7706784d8bb445c9af86a3540`
(`model-00002-of-00131.safetensors`, `layers.0.mlp.experts.gate_up_proj[0]`,
6.5 MB) for a layout check. Later, every shard header named by the index
(203 files, stored as `<shard>.header`), the 184-byte `ngram_table.bin` header
and the 2-byte `ngram_embedding.weight_scale` value were byte-ranged at the
same revision. No full weight file was fetched.

Observed layout:

- `config.json` `expert_quant = {format: exl3, k: 4, codebook: mcg, window: 15,
  out_scales: svh, quantizer: ldlq-rotated, ...}` and
  `ngram_table = {file: ngram_table.bin, bits: 16, group_size: 0}`;
  `rope_parameters.rope_type = yarn` (factor 4).
- One shard per layer and projection, `model-exl3-L{00..47}-{gate,up,down}` and
  `model-exl3-mtp-L00-*`, each holding exactly
  `language_model.model.layers.L.mlp.switch_mlp.P.trellis` U16
  `[512, in/16, out/16, 64]`, `.suh` F16 `[512, in]`, `.svh` F16 `[512, out]`
  (gate/up `in=2560, out=640`; down `in=640, out=2560`), with a
  `__metadata__` stamp `format=exl3, k=4, codebook=mcg, window=15`.
- `ngram_table.bin`: 102,400,491,704 bytes outside the index: a
  safetensors-format file (`__metadata__ {format: mlx-serve-ngram, bits: "16",
  group_size: "0"}`, one `weight` BF16 `[320001536, 160]`), i.e. exactly the
  hashed head vocabulary total padded to 128 rows of `ple_embed_dim / 16`.
- `ngram_embedding.weight_scale`: BF16 `[1]` = 1.0.

## Format (authority and citation)

Implemented independently from
`turboderp-org/exllamav3@151539c77abc7ab7425d30da7a4e8e3c5c154e7b` (MIT):
`exllamav3_ext/quant/codebook.cuh` (`decode_3inst<cb>`, `EXL3_CB_LOP3`),
`exl3_dq.cuh` (`dq`: window ending at bit `(t+1)K` of the tail-biting
stream), `pack.cu` (`pack_trellis_kernel`: MSB-first uint16 stream, then
`SWAP16`), `modules/quant/exl3_lib/quantize.py` (`tensor_core_perm`,
`had_k = had_n = 128`, scales folded into `suh`/`svh`),
`modules/quant/exl3.py` (`get_weight_tensor`), `util/hadamard.py` (Sylvester
H128). The codeword window and the stacked-expert naming follow the published
consumer contract of `beamivalice/sushi@3fb7c409e35641040d1ae9cc16a04ff439b7f351`
(MIT; `docs/pack-format.md`, `docs/engine-exl3-experts.md`): the decoder keeps
the low `window` bits of the 16-bit state. No source code was copied.

Decode of one `[in, out]` expert matrix:

1. Tile `(tk, tn)` is `n` uint16 words at `((e·in/16 + tk)·out/16 + tn)·n`.
   32-bit word `i` = `w[2i] | w[2i+1] << 16`; bits are read MSB-first across
   those words.
2. Encode index `p` (0..255) takes the 16 bits ending at
   `((p+1)·n >> 4) + 16n` modulo `16n` (tail-biting), masked to `window` bits.
3. `mcg`: `x = cw·0xCBAC1FED; x = (x & 0x8FFF8FFF) ^ 0x3B603B60`; value =
   f16(lo half + hi half). `mul1`: byte sum of `cw·0x83DCD12D` plus `0x6400`
   as f16 `h`; value = f16(h·f16(0x1EEE) + f16(0xC931)).
4. `p` lands at row-major tile slot `tensor_core_perm[p]`; tile rows are the
   input dimension.
5. `y = x W`, `W = diag(suh) H W0 H diag(svh)` with blockwise orthonormal
   H128, computed as `H(x ⊙ suh) · W0`, then `H(·) ⊙ svh`.

Both float steps in 3 are exact in f32 before the single f16 rounding, so the
Metal decode is bit-identical to the Swift reference.

## Implementation

- `NativeEXL3Format.swift`: `NativeEXL3Reference` (Swift oracle and the
  `pack_trellis` port for hand-built tiles), strict `NativeEXL3ExpertQuant`
  (`format` must be `exl3`, `k·16` an even integer in 16...128, `codebook`
  `mcg|mul1`, integer `window` 8...16, absent = 16, `out_scales` only `svh`),
  `NativeEXL3Headers` (safetensors header parse with contiguous ranges, shard
  stamp checked against `expert_quant`, complete trellis/suh/svh banks with
  expert geometry, 128-aligned dimensions, rate not wider than `k`).
- `NativeEXL3Kernels.swift` (`MLXFast.metalKernel`, grid = total threads):
  dequantize (thread per weight), inner GEMV (one simdgroup per output, lanes
  split k tiles, F32 `simd_sum`), H128 rotation with gathered per-expert
  scale. Out-of-range expert ids yield NaN, never out-of-bounds reads.
- `NativeEXL3Experts.swift`: `NativeEXL3Projection` (checkpoint keys
  `trellis`, `suh`, `svh`) and `NativeEXL3RoutedExperts` with the JANGH
  `callRouted(input, indices:, scores:)` contract (SwiGLU and route reduction
  in F32, one final cast). Prefill uses the same GEMV path (correct, not
  tuned: cost is rows × out × in codeword decodes).
- qwen4_exp wiring (see [qwen4-exp-architecture](qwen4-exp-architecture.md),
  "EXL3 routed experts"): `NativeQwen4ExpContract.expertQuant` holds the
  validated declaration (other formats refuse); `NativeQwen4ExpPreflight`
  admits every indexed EXL3 shard header and requires gate/up/down banks for
  every decoder layer; `NativeQwen4ExpModel.make` builds
  `NativeEXL3RoutedExperts` per layer from the bound banks and
  `NativeQwen4ExpSparseMoE` routes through `callRouted`. JANGH2 and affine
  packs build exactly as before; JANGH2 plus EXL3 refuses.

## n-gram table decision

The table is required, so it is read rather than ignored. sushi@3fb7c409
`docs/qwen4-arch.md` describes it as the model's PLE weights ("125B-A6B MoE +
51B n-gram table + 4B MTP head"; trunk rule "n-gram PLE at layer 1 (host
gather from `ngram_table.bin`, never resident)"), not as a drafting aid; the
MTP head is the only drafting path there. `src/qwen4_exp.zig` (module comment
and `NgramTable.parse`) documents the layout: a safetensors-format file holding
one merged table, raw `weight` BF16 `[R, dim]` at `bits` 16, or affine
`weight` U32 plus BF16 `scales`/`biases` at 2..8 bits. Orvlet reads the bf16
arm through `NativeQwen4ExpPLEFileTable(mergedTable:)` (header-validated,
`pread` rows, see the qwen4_exp spec); quantized tables (Sushi-3bpw ships a
4-bit copy) are refused until their dense packing is reviewed against a real
file.

## Refusals that remain

- Quantized `ngram_table` (`bits` other than 16) and a merged table for more
  than one PLE layer.
- `ngram_embedding.weight_scale` other than 1.

## Verification

Executed:

- Python probe (`numpy`) of the cited layout on the real layer 0 gate expert 0
  vs the bf16 source: window 15, gate = first half of `gate_up_proj`:
  relative RMS 0.074, cosine 0.9973; window 16 gives cosine 0.41 and the up
  half 0.008, so window, half order, bit order and permutation are confirmed.
- `--filter "NativeEXL3|NativeQwen4Exp"` with
  `ORVLET_ENGINE_SUSHI_PACK_HEADERS` set:
  `Test run with 38 tests in 4 suites passed after 5.575 seconds.`
  `NativeQwen4ExpSushiPackTests` covers YaRN, the synthetic EXL3 + merged
  table pack and the real-header mapping (all 203 shard headers: 3070 tensors,
  0 missing, 0 unused, 0 shape mismatches, 74 dropped MTP/PLE-constant
  tensors); see the qwen4_exp spec. `NativeEXL3Tests` coverage:
  pack/trellis round trip at K1..K8, permutation inverse, codebook sanity,
  strict declaration, kernel dequantize bit-exact vs the Swift reference
  (n64 mcg w15, n48 mul1, n36 mcg w12, n128 mul1 w8), routed experts vs the
  Swift reference (max error ≤ 1e-4 of output scale), and, gated by
  `ORVLET_ENGINE_SUSHI_PACK_HEADERS`, admission of every fetched real EXL3
  header, contract admission of the real config, and the real expert decoded
  by kernel and reference against the bf16 source.

Not run: end-to-end Sushi pack load or generation (no weights fetched; the
loader path with the full 159 GiB pack, including the generic loader mapping
the index before `sanitize`), output parity with sushi, real-pack
throughput, prefill performance, KLD against the bf16 teacher, real Electron.
