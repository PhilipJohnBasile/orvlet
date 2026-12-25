# MLX weight paging (parity row 1269)

## Current behavior

The Orvlet Engine loads MLX text and vision models through the pinned mlx-swift-lm model factories into a `ModelContainer`. Before a load, `NativeMLXEngine` reserves the selected model's resident weight estimate and an equally sized loading estimate, each with a 512 MiB allowance. `EngineGovernor` is the sole memory admission authority: its budget is bounded by physical memory and Metal's recommended working set, and each reservation is also bounded by current reclaimable system memory. Critical macOS memory pressure blocks new work.

A model whose load estimate does not fit is refused with `resource_pressure`. The engine does not explicitly map MLX weights to a Metal buffer backed by a swapfile, move layers between storage tiers, or override the memory admission decision. macOS may manage swap for the process, but that is not an Orvlet paging allocator or a guarantee that Metal can run a model larger than the usable memory budget.

When an MLX load reservation is refused because its requested bytes exceed the available budget,
the `resource_pressure` error must say that Orvlet does not page MLX weights through swapfiles and
recommend a smaller or more-quantized model, unloading another model, or freeing system memory.
The global critical-pressure refusal keeps its existing system-pressure explanation.

The separately supported GGUF path uses llama.cpp and its own file-backed loading behavior. It does not provide MLX weight paging and cannot qualify this row as Have.

## Boundary

- Do not access or manage `/private/var/vm/swapfile*` directly. Swapfiles are an operating-system implementation detail, not a model-loading API.
- Do not remove or weaken `EngineGovernor` reservations to make an oversized MLX model appear loadable. A capacity override without bounded residency and runtime evidence is not paging support.
- Do not call ordinary safetensors loading, lazy evaluation, memory pressure handling, GGUF mmap, or model discovery evidence of MLX layer offload.
- Preserve `resource_pressure` refusal when the complete current load estimate is not admitted.

## Acceptance required before this row can be Have

A supported MLX loading path must demonstrate, with an actual local MLX model whose retained weight set exceeds the engine's normal usable-memory budget, all of the following:

1. Load and produce a correct response through the real model factory and Orvlet Engine API.
2. Keep measured resident and Metal working-set memory within an explicit bound while inference runs, including KV cache, load scratch, and concurrent engine work.
3. Use a supported backing and allocation interface with explicit ownership, layer or tensor residency, and failure cleanup; the operating system's general swap activity alone does not satisfy this condition.
4. Report loading progress, paging activity, memory pressure and performance from observed runtime data rather than estimates presented as completed work.
5. Preserve all existing governor admission, cancellation, unload, and model-integrity behavior for models that fit normally.

Until that runtime exists and passes this acceptance, the feature remains Missing. No user-facing capability claim or status may imply that MLX can page 70B+ weights through APFS swapfiles.
