# TurboQuant key/value cache mode (row 603)

## Scope and ownership

The Orvlet Engine owns the selected cache mode. Main forwards the Local models
load option, and the engine applies it to each generation request through the
pinned `mlx-swift-lm` public `KVCacheConfiguration` API. The implementation
uses the dependency already locked by
`packages/desktop/native/orvlet-engine/Package.resolved`; it does not copy an
algorithm or change dependency versions.

This specification covers TurboQuant cache selection only. The separate
MTP/speculation specification owns integration of model-native MTP. DFlash and
EAGLE support are not inferred from ordinary draft-model speculation or from
the dependency exposing generic MTP protocols.

## User-visible mode

- Preserve the existing 16-bit, 8-bit and 4-bit affine cache settings and all
  legacy load requests that use `kvBits`.
- Add a named **TurboQuant balanced** mode to model Load options and saved
  presets. It maps to `TurboQuantKVCacheConfiguration.balanced` in the pinned
  library (8-bit affine keys and 3-bit TurboQuant values).
- This is a load setting, not a request-level override. A cache-mode change
  participates in the loaded-profile identity and clears/rebuilds any retained
  cache for that model.
- The initial mode applies to MLX text models only. GGUF models retain their
  existing native cache. A conflicting explicit mode/cache setting or a TurboQuant
  selection combined with ordinary draft-model speculation or native MTP is
  rejected; there is no silent substitute.

## Runtime behavior and safety

- Each normal or tool-controlled MLX turn receives a typed
  `GenerateParameters.kvCache` configuration. This is required so
  `mlx-swift-lm` owns the dynamic prefill-to-decode compression plan across
  ordinary generation, rollback and prompt-cache reuse.
- Before a TurboQuant load is accepted, the engine validates the model's
  planned cache topology with that same configuration. The initial compatibility
  policy requires every attention cache layer to support the strategy. A model
  that cannot meet the policy fails the load before it serves requests.
- Existing prompt-cache partitioning and replay rules remain in force. The
  selected strategy participates in the cache key, so a cache produced under a
  different strategy is never reused.
- Memory fit and admission continue using the existing full-precision geometry
  as a conservative upper bound until TurboQuant-specific model geometry is
  available. The engine does not claim a larger context or speedup from mode
  selection alone.
- Only the selected setting persists in the model preset. Quantized KV tensors,
  codebooks, iterator state and request counters remain runtime-owned; no new
  cache state is serialized.

## Verification

- Protocol/schema tests cover the new setting, invalid values, legacy
  `kvBits` compatibility and conflicts with draft-model or native-MTP settings.
- A native model test on an already installed compatible MLX fixture validates
  planned cache topology through the typed configuration, performs generation,
  and checks that status reports the selected mode. This confirms the load and
  decode path without making a quality or speed claim.
- Local models helper tests cover selecting, saving, reopening and forwarding
  the named mode. Packaged Electron/model acceptance remains a separate gate.
