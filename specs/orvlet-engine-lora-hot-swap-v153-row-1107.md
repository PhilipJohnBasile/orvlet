# In-place LoRA adapter changes in the Orvlet Engine

Parity row 1107. This extends the trained-adapter load setting documented in
`specs/train-and-export.md`: changing only the adapter selection on a resident MLX model must
attach, replace, or remove adapter layers without reloading the base model weights.

## Caller and ownership

- The existing Settings → Local models **Load** action already sends the model and adapter load
  profile through Main's control channel. Reuse that command; do not add a second adapter selector,
  process owner, or model-state store.
- In Train → Adapters, **Try in engine** chooses the selected trained adapter and **Use base model**
  submits the same model without an adapter. On the active base model, the latter detaches its adapter
  layers in place; the user can attach a different adapter by pressing **Try in engine** on its row.
- `EngineModelHost` owns the accepted profile and admission order. It holds its exclusive model turn
  while the resident slot changes adapters. `NativeMLXEngine` owns the model container and the
  currently applied adapter container. Main continues to own only the engine process.
- A request that changes adapter profile waits behind active inference. It resolves the local
  adapter record, checksum and base-model association, then swaps the adapter while the same model
  slot remains selected. No model weights are read again. Clearing the adapter in the requested
  profile detaches the current adapter.

## Supported change and boundaries

- The in-place path is allowed only when the model identity, verified model artifacts and every
  non-adapter load setting are unchanged. A change to model, cache precision, context, draft model,
  parallelism or another load setting keeps the existing reload behavior.
- Memory bound: the old adapter is retained for rollback while the new one installs, so the
  in-place path runs only when the outgoing and incoming adapters' `adapters.safetensors` files
  total at most 512 MiB, the fixed overhead every resident MLX reservation already includes
  (`EngineModelHost.maximumAdapterTransitionBytes`). A larger change, or one whose current or
  requested stack cannot be resolved, takes the ordinary unload-and-reload path, so no extra
  memory is held beyond what a fresh load would admit. `NativeMLXEngine` checks the same bound
  again against the adapter bytes it actually has applied
  (`EngineAdapterStack.inPlaceTransitionFits`) and refuses the swap with `unavailable_capability`
  before touching any layer, so the bound holds even if a caller skips the host's check.
- LoRA stacks and a single DoRA use the checked `EngineAdapterStack` loader. GGUF does not support
  these adapters. Unknown, corrupt, incompatible or unsupported adapters fail without accepting a
  new profile.
- During a swap, the previous adapter is removed and the replacement is loaded through the pinned
  `mlx-swift-lm` `LanguageModel.unload(adapter:)` / `load(adapter:)` APIs. The host turn prevents
  inference from observing the short transition. Adapter arrays remain managed by the engine;
  base model weights, model container, memory reservation and model load count remain resident.
- Prompt reuse keeps the existing complete cache identity, including adapter IDs, checksums, weights
  and engine cache mode. A new adapter therefore cannot reuse another adapter's kept cache. Saved
  cache slots remain unavailable for adapter-backed models.

## Failure and recovery

- Resolve all adapter IDs, records, hashes and base-model associations before detaching the current
  adapter. The stack is admitted all-or-nothing.
- If layer or tensor compatibility fails after detach, restore the previous adapter before releasing
  the host turn. Keep the old profile only when restoration succeeds.
- If restoration fails, retire the native model slot and report failure. Never report the requested
  profile as active while the model is missing, partially adapted or in an unknown layer state.
- A no-op selection leaves the current adapter and cache state intact. A failed change does not
  rewrite presets or persisted user settings.

## Verification

- Focused Swift behavior tests must prove base logits → adapter A → adapter B → detached base logits
  on the same model instance, and that an invalid replacement preserves the previous adapter.
- The Train adapter actions must route attach/swap and detach through the existing provider settings
  service, with no new persisted adapter state.
- Host/engine tests must show that a same-model adapter-only load retains the same native engine and
  does not increment the base-model load count; non-adapter profile changes still follow the reload
  path. The real-model adapter smoke remains a separate acceptance gate when no checked-in fixture
  or scheduled native-model lease is available.
