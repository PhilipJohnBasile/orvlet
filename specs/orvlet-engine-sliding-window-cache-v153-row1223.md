# Native MLX sliding-window KV cache (parity row 1223)

## Scope

The parity row's corrected comparator scope is sliding-window/grouped KV cache eviction. It does not require attention-score ranking. Orvlet does not inspect attention scores to choose arbitrary token positions, and this behavior does not make full-attention layers bounded or provide infinite lossless context. KV quantization is tracked separately.

For an MLX model whose architecture declares sliding-window attention, the pinned `mlx-swift-lm` creates a `RotatingKVCache` for those layers. The cache retains the model's most recent window while advancing a logical token offset. Orvlet reports that runtime topology and uses it in context and per-turn memory admission. A mixed model can still have full-attention layers whose KV grows with the request.

## Ownership and invariants

- The loaded MLX model owns one cache per layer; `mlx-swift-lm` owns cache updates, ring rotation and attention masks.
- `NativeMLXEngine` reads the model's `cacheStatus` at load, maps each rotating-attention leaf to its reported window, and uses the reconciled topology for fit and turn admission. It must not keep a second KV store or infer a remote identity from a model path.
- Sliding cache storage stays within its configured window during single-token decode. A multi-token prefill may temporarily retain up to `window + chunk - 1` positions so the current forward can evaluate its chunk; fit accounting includes a prefill allowance.
- Only positions older than a model's window are removed from that sliding layer. Full-attention and recurrent layers keep their separate semantics.
- A model without a verified sliding-window runtime topology is not reported as having exercised this behavior. Configuration parsing alone is not runtime evidence.

## Failure and persistence

There is no new persisted cache format, setting, network request, download, credential, approval or migration. The model's declared/runtime cache type remains authoritative. If an explicit sliding-window fixture does not produce rotating cache leaves, the focused acceptance test fails. Without a caller-supplied fixture path, the real-model test reports that it was skipped; it never downloads a model.

## Qualification

`SlidingWindowKVCacheV153Row1223Tests.swift` checks both the pinned rotating cache's bounded storage after the logical offset passes its capacity and a real-model path when `ORVLET_ENGINE_TEST_SLIDING_WINDOW_LIBRARY_FOLDER` names a completed local MLX checkpoint. The real-model gate inspects Orvlet's measured cache topology, prepares a prompt longer than the observed window, runs the production `NativeAPIGeneration` path, and records the rotating cache shapes returned during prompt prefill and generation. The observed ceiling is the configured window plus the production prefill-chunk allowance; one-token decode must stay within the window. No downloaded or fabricated model fixture counts.

The opt-in model fixture is capped at 1 GiB of weights to keep this focused acceptance bounded. An unset fixture path skips only the real-model gate; it does not count as model acceptance.
