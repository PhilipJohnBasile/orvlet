# Paged expert packages and per-drive striping (row 2294)

Status: contract accepted 2026-10-30. Part of the Orvlet Engine (`specs/orvlet-engine.md`,
`specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md`).

## Why

GreenBitAI publishes 4-bit GLM-5.3-Flash packages as resident weights plus on-disk routed experts
and Engram tables, read by their `gbx-lm` tool. Orvlet has no reader for that layout and no way to
spread expert reads across drives. The row asks for both, proven without `gbx-lm`.

No GreenBitAI package exists on this Mac (181.8 GB, owner-gated), so the format below is Orvlet's
bounded contract for a paged package, not a byte-compatible GreenBitAI parser. A reader refuses a
manifest it does not fully understand instead of guessing; a real package will need a converter or
an adapter once the owner supplies one.

## 1. Package layout

A package is a folder with `paged_experts.json`:

```json
{
  "format": "orvlet-paged-experts",
  "version": 1,
  "expert_bytes": 1048576,
  "resident_file": "resident.safetensors",
  "resident_bytes": 34359738368,
  "layers": [
    {"layer": 0, "experts": 128},
    {"layer": 1, "experts": 128}
  ],
  "engram_tables": [
    {"layer": 1, "file": "engram-1.bin", "bytes": 4096}
  ],
  "stripes": ["/Volumes/ExternalModels/paged-a", "/Volumes/Work/paged-b"]
}
```

Rules:

- `format` must be `orvlet-paged-experts` and `version` must be 1.
- `expert_bytes` is one routed expert's byte size (all experts of all layers share it, as the
  packing tool emits fixed-size experts). A layer's expert count must be positive and a layer may
  appear once.
- Expert files are named `layer-<n>-stripe-<i>.bin` and each holds exactly the experts assigned to
  that stripe, in ascending expert order. The file's size must equal
  `experts_on_stripe(n, i) × expert_bytes`; the reader refuses any other size.
- Experts are striped by `expert % stripeCount == i`, so adding a drive only changes the modulus;
  there is no per-expert table to regenerate.
- `stripes` are absolute paths, at least one. Every declared expert file must exist under every
  stripe root at its exact size. A missing drive refuses the load; it never silently reads fewer
  experts.
- `resident_file` lives in the package folder and must match `resident_bytes`. Engram tables are
  read (memory-mapped) from the first stripe root and must match their declared bytes.
- The manifest is metadata, not a trust boundary: weights still go through the ordinary
  safetensors/GGUF validation, memory admission and Metal gates.

## 2. Reader

`NativePagedExpertPackage` (Foundation only) validates the manifest and every file size without
reading a weight, exposes `pagedBytes`, `engramBytes` and per-stripe bytes, and builds the same
`NativeRoutedExpertLayout` the routed-expert pager serves. `NativeRoutedExpertPager` therefore
provides the bounded cache, read-ahead and telemetry; the package adds striping and the refusal
matrix.

## 3. Acceptance and what is proven

The row's criterion is a real GreenBitAI package loaded without `gbx-lm`, with measured tok/s per
drive count. That needs the owner's package and a model forward.

Proven on 2026-10-30 with synthetic packages (executed harness, no engine build):

- manifest validation, resident/paged/Engram byte accounting, even stripe bytes;
- expert `%` stripe assignment and offsets, read byte-for-byte through the pager;
- refusals: wrong version, no stripe, relative stripe path, duplicate layer, resident size
  mismatch, missing stripe file;
- a read-path throughput print for one versus two stripe roots on one APFS volume (not a drive
  comparison and not tok/s).

Not proven: a real paged package, a model forward over striped experts, tok/s per drive count, and
`gbx-lm` interoperability.

## Verification (2026-10-30)

The merged tree builds and `NativePagedExpertPackageRow2294Tests` runs to **4/4 passing** under
`swift test --skip-build` (manifest, byte accounting, stripe assignment, byte-identical reads,
refusals). Gates: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm check:english`,
runtime identity — pass. Still absent: a real GreenBitAI package, several drives and tok/s per drive
count.

## 4. Real GreenBitAI package (2026-11-02)

The owner placed the published package on disk, so the reader no longer guesses a format:

```
$ORVLET_LOCAL_MODELS_DIR/GreenBitAI--GLM-5.3-Flash-4bit-paged
  model.safetensors             6.3 GB   resident trunk (2620 tensors, MLX 4-bit)
  model.safetensors.index.json          one shard
  experts.bin                 171.2 GB   12,096 fixed-size records
  experts_index.json                    gbx-paged-experts-v1 manifest
  mtp/mtp.safetensors           4.2 GB   draft head (row 2011)
```

`NativeGreenBitExpertIndex` parses `experts_index.json`: `format` exactly
`gbx-paged-experts-v1`, 42 layers `[3…44]`, 288 experts, `record_bytes` 14,155,776, and nine fields
per record (gate/up `[2048, 512]` uint32 weight + `[2048, 64]` bfloat16 scales and biases; down
`[4096, 256]` + `[4096, 32]`). It refuses a record whose field bytes do not sum to `record_bytes`,
a region whose size is not `layers × experts × record_bytes`, and any dtype or projection it does
not know. Records are layer-major: layer slot in `layers`, then expert id.

`NativeGreenBitExpertStore` opens the region once per root and serves record `r` from
`r % roots.count`, so the same package can be striped across drives. `expert_stripes.json` in the
package folder names the roots; without it the package's own folder is the only root. Each root must
hold the full region at the declared size (a stripe is a copy, not a shard, because the manifest has
no per-record drive table).

`NativeGlm5NextPagedExperts` is the consumer: one instance per sparse layer, replacing the resident
`switch_mlp`. A route reads only its expert's record, then computes gate/up/down with `quantizedMM`
using the package's affine planes (group 64, 4 bits) — no dequantized copy is materialized. The
router, shared expert and attention stay resident.

Measured on this M5 Max 128 GB (numbers in `docs/parity-workstreams/receipts/w52-20261030/2294`):
one-root decode and two-root striped decode, with identical greedy output.
