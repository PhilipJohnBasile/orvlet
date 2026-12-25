# Orvlet Engine compiled graph cache

Parity work: row 1111 (revised v239 requirement "Engine-owned compiled graph cache"). The Orvlet Engine compiles eligible Apple Silicon MLX graphs with the pinned `mlx-swift` 0.31.6 `compile` API and reuses them from a bounded, engine-owned cache keyed by the actual device, input shapes, loaded model and precision. Every compiled entry is qualified against its unchanged reference function before reuse. It adds no Python, MPSGraph, network access, settings or persisted state.

## Owner and callers

`EngineCompiledGraphCache.shared` (Sources/OrvletEngine/EngineCompiledGraphCache.swift) is the sole owner of compiled graphs in the engine process. A caller names a graph and passes its inputs and a pure reference function. The cache never holds model weights, prompts or token values; an entry holds MLX's compiled function and accounting for the bytes its inputs describe.

The production callers are the per-token MLX logit steps (Sources/OrvletEngine/EngineCompiledSampling.swift and EngineSamplingControls.swift), on every step of an ordinary `TokenIterator` generation (chat and raw completions, batched decode, `logit_bias`/banned-string/token-healing requests) of a model loaded with compiled graphs:

1. `EngineCompiledPenaltyStage` replaces the pinned `PenaltyProcessor` at the head of the processor chain (repetition → presence → frequency over the request's full prompt plus generated tokens). Its token rings have a fixed shape (valid slots plus a count): padding slots repeat a valid token, which scatters the same value and adds zero weight to the frequency histogram. Only the presence step (graph `sampling.penalties.presence.…`: gather, subtract, scatter) is compiled. Repetition (multiply/divide) and frequency (multiply then subtract) repeat the pinned arithmetic uncompiled.
2. The `logit_bias` addition (graph `logit_rules.bias`, exact `logits + bias`).

Sampling keeps the pinned `GenerateParameters.sampler()` for every request: temperature, softmax, top-p/min-p/top-k filters and the Gumbel draw are never compiled.

### Fusion-exact eligibility

The shared cache compiles only graphs named in `EngineCompiledGraphCache.isFusionExact`. These are gather, scatter, select and a single add or subtract per element. With a single correctly rounded operation per element, a fused kernel and the op-by-op kernels produce the same bits, and the float32 intermediate a fused kernel may use for half inputs rounds innocuously for one add or subtract. A graph with a multiply-add, a division or a transcendental is refused with `This graph is not fusion-exact, so it is not compiled.` and its caller runs the reference. This rule came from a real-model finding (below): a compiled float16 categorical sampler qualified on one input and diverged later.

`NativeMLXEngine` sets the task-local owner (`model` identity plus a per-engine load UUID) around its ordinary MLX generation operation, including batched decode, when that model was loaded with `compiledGraphs`. Without an owner (unit tests, other loops) every stage runs its reference function.

Prompt lookup, draft-model and MTP speculation keep the pinned penalty processor: they copy or replay the chain. Their coverage is not claimed.

The penalty stage's reference functions repeat the pinned mlx-swift-lm 0.31.6 arithmetic operation for operation, including dtype promotion. Penalty values are traced constants and part of each graph's name, so requests with other values never share a graph.

## Key, qualification and reuse

- Key: graph name, owner, device (`gpu:<Metal architecture>` from `GPU.deviceInfo()`, or `cpu`), every input shape and every input dtype.
- Eligible: the graph is fusion-exact (shared cache), an owner is set, the default MLX device is the GPU, the first input is float32, float16 or bfloat16 and later inputs are float, int32 or uint32 (token rings, counts), every input is non-empty and at most 64 Mi elements, memory pressure is normal, and the reservation cap can hold the entry.
- First eligible call for a key: evaluate the reference, compile the same function with `compile(shapeless: false)`, evaluate the compiled output inside `withError`, and compare count, shape, dtype and `allClose(rtol, atol, equalNaN: true)` per output. A match stores a qualified entry; that call returns the reference output.
- Later calls with the exact key run the compiled entry (`hit`).
- A mismatch or an MLX compile error stores a rejected entry with a truthful reason (`… differs from the reference beyond rtol …` or `MLX could not compile this graph: …`). Calls with that key run the reference and report the reason; the cache never claims a compiled run it did not make.
- A changed key component never reuses another key's entry. For one graph and model, entries for another device are invalidated on the next compile, and at most four shapes/dtypes are kept (the least recently used is invalidated).

## Bounds, pressure, cancellation and unload

- At most 64 entries and 256 MiB of accounted input bytes (qualified entries plus reservations being qualified). A new key evicts the least recently used entry until it fits; an input set larger than the byte cap is never compiled. The byte figure is Orvlet's accounting bound, not a measurement of Metal memory inside MLX's compiler cache.
- A macOS memory-pressure warning or critical event releases every entry and stops new compilation until pressure returns to normal. The event arrives through `EngineGovernor.record`, which `NativeResourceMonitor` calls for every pressure, thermal or power observation; there is no second observer. The event also drops every reservation still being qualified: such a request returns the reference output with the reason "macOS reported memory pressure while this graph was qualified." and nothing is stored for its key, even if pressure has returned to normal before its qualification finishes. Turning compiled graphs off does the same ("Compiled graphs were turned off while this graph was qualified."). Both count as `cancelled`.
- A request cancelled while its graph is being qualified releases its reservation and stores nothing. If the model is unloaded during qualification, the release wins and nothing is stored.
- `NativeMLXEngine.unloadOwned` (every unload, load replacement and slot eviction) releases only that engine's owner. Other loaded models keep their entries. Released compiled functions are freed, which erases MLX's compiled trace for them.

## Load option (default off)

Compiled graphs are a per-model load option, `compiledGraphs`, off unless `true`. It follows the existing load-settings plumbing, like context shift:

- Engine control `load` parameter and saved `NativeLoadProfile` field. A profile saved without it decodes as off.
- Saved engine presets (`EngineModelPreset.compiledGraphs`); a preset load takes it from the preset only.
- Shared schemas: the load request, the runtime preset and the load options; loaded-model status reports `compiledGraphs: true`.
- Main forwards it on `load`.
- Settings → Local models → load options and the preset editor show a "Compiled graphs (MLX)" switch. The loaded-model details list "compiled graphs".

A GGUF load with `compiledGraphs` is refused ("Compiled graphs apply to MLX models"); the UI leaves it out of GGUF loads with a note. Only generations of a model loaded with the option set the cache owner. Other models, and every model by default, keep the pinned mlx-swift-lm penalty processor and sampler exactly as before this change: no stage, no extra processor and no per-token cache lookup (the `logit_bias` addition is a plain sum).

`ORVLET_ENGINE_COMPILED_GRAPHS` in the engine process environment is a test override only: `1` turns compiled graphs on for every MLX load, `0` forces them off (and disables the cache). Main never sets it.

The default stays off until per-token decode time on the engine's bf16 models, including the Naive-N0.5 decode benchmark, shows that the compiled chain is not slower than the pinned path. A change of default must update this section with those measurements.

## Observation

`GET /orvlet/cache/graphs` on the loopback engine API returns `orvlet.compiled_graph_cache`: enabled state, `default` (`off`), the test `override` (`on`, `off` or null), `models` (loaded model ids using compiled graphs), memory pressure, limits, reserved bytes, pending reservations, counters (`hits`, `qualified`, `rejected`, `fallbacks`, `evictions`, `invalidations`, `released`, `cancelled`), the last fallback reason and each entry (graph, model id, device, shapes, dtypes, state, reason, hits, reserved bytes). It contains no prompt, token or tensor value. Other methods are 405. It is a read route excluded from request metrics.

## Real-model finding behind the eligibility rule

Zero-tolerance qualification compares one input set per key. Before the fusion-exact rule, the compiled sampler and the whole penalty stage were eligible. On 2026-10-10, Qwen1.5-0.5B-Chat-4bit (float16 logits) with plain categorical sampling qualified its compiled sampler on the first token, then chose a different token than the pinned sampler later in the same answer: 1 of 24 compared real outputs. Two float16 repetition-penalty graphs were rejected at qualification. MLX's fused kernels can round differently from the op-by-op kernels on some inputs only, for example a multiply-add contracted to a fused multiply-add, fast division or a fused transcendental. So per-key qualification alone cannot make such graphs exact, and they are no longer compiled. Compiled graphs stay opt-in and off by default.

## Limits

No speedup is claimed. Per-token decode times with compiled graphs on and off are in the receipt, measured under memory pressure. With the earlier, wider graph set, compiled was 2.18 vs 2.17 ms on Qwen3-0.6B-4bit and 2.22 vs 1.84 ms (about 20% slower) on Qwen1.5-0.5B-Chat-4bit. MLX's process-wide compile cache may also hold functions compiled by `mlx-swift-lm` itself; those are not engine-owned entries and are not counted here.

## Verification

Executed and not-run checks are recorded in `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1111/README.md`.
