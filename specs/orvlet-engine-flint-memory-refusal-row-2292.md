# Flint memory-budget refusal names its routed experts (row 2292)

Status: implemented, 2026-10-30. Supplements `specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md`
("Beyond the resident budget") and `specs/orvlet-engine-flint-architecture-row-2036.md`.

## Contract

When a checkpoint does not fit the resident memory budget, the engine classifies it from `config.json`
before it composes the refusal:

- A configuration that declares routed experts (`num_experts`, `num_local_experts`, `n_routed_experts` or
  `moe_num_experts`, at the top level or under `text_config`) is a mixture of experts. The refusal names the
  count (`256 routed experts` for the published Flint INT4 build) and its top-k when declared.
- The refusal says where the SSD fallback exists: streaming routed experts from SSD beyond the memory budget
  is supported for Naive-N0.5 JANGH packs only (`NativeJANGHExpertStore`, row 1269). A Flint pack's experts are
  ordinary MLX affine banks, so this pack must fit; the message never says the model has no routed experts.
- A model whose configuration declares no routed experts keeps the dense refusal, which says that nothing in
  it can page from SSD.
- A model that fits is unaffected: this changes the refusal text, not admission.

The Flint INT4 export carries no `model.safetensors.index.json`, so `streamableBytes` is zero for it. Before
this row, the refusal was chosen from the streamable bytes only, which sent a 21 GB Flint pack to the dense
"this model has no routed experts" text. The choice now reads the configuration first.

## Executed

- `NativeFlintMemoryRefusalRow2292Tests` (synthetic): 5 tests pass — top-level declaration 256/top-6, nested
  `text_config`, named refusal, dense fallback, and an 8 GB governor refusing a 21 GB pack with the named text.
- `.theRealFlintCheckpointIsRecognisedAs256RoutedExperts` against the published `RecursiveSI/flint-int4`
  checkpoint (`ORVLET_ENGINE_TEST_FLINT_FOLDER`): 256 routed experts, top-6, refusal names them.

## Not run

- No real 21 GB load was refused: the suite proves classification and the governor refusal with the real
  configuration, without allocating the checkpoint. The published pack fits this Mac's 128 GB budget, so a
  natural refusal is not reproducible here.
- No library or Electron surface change; the message is the engine's existing `resource_pressure` error.
