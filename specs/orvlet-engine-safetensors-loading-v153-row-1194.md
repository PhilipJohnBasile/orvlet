# Safetensors mapping and device offload (parity row 1194)

## Scope

The verified Candle comparator behavior for this row is `VarBuilder::from_mmaped_safetensors`: it creates a variable builder over one or more memory-mapped safetensors files and resolves requested tensors for the selected Candle device. The row's broader “dynamic per-layer offload between system RAM and Metal” has no separate-pool meaning on Apple Silicon unified memory; Orvlet implements the supported part, per-layer CPU/Metal compute placement over the same bytes, described below.

Orvlet's shared implementation work is specified in [memory-mapped MLX weights (row 1116)](orvlet-engine-memory-mapped-weights-v153-row-1116.md). That specification owns the allocator/loader design and production acceptance so the two parity rows do not create separate weight-loading paths. This row records the Candle comparator boundary and Orvlet's qualification for the same implementation.

## Current Orvlet behavior

Orvlet targets Apple Silicon MLX, whose CPU and Metal compute share unified memory. There is no separate system-RAM/Metal-VRAM pool to move weights between, so Orvlet's equivalent of Candle's "load onto the chosen device" is two things: memory-mapping safetensors weights (row 1116), and choosing, per layer, which compute stream (CPU or Metal) runs that layer over the same bytes. Neither copies weights or changes the memory reservation, and Orvlet never describes them as memory offload.

### Mapping

The row 1116 dependency patch maps a Metal-targeted (`stream: .gpu`) safetensors load through a private copy-on-write snapshot, deciding alignment per tensor: element-aligned tensors map zero-copy and any misaligned tensor is copied on its own into an aligned allocation (storage reports `mixed` with mapped/copied byte counts); only a wholesale clone/mapping failure falls back to the buffered reader for that file. CPU-targeted loads keep the buffered reader. The production MLX text loader requests `.gpu`. The native T5 path (`NativeT5Model`) now also loads with `stream: .gpu`, so an aligned T5 checkpoint is mapped too; it reports the actual storage (`memory_mapped` or `buffered`) as `weight_storage` in the `/v1/seq2seq/generate` response.

The mapping lives as long as any tensor uses it. Because the snapshot is a private clone, truncating or replacing the source file while the model is loaded does not change the loaded weights. When the last array is released the mapping is unmapped.

### Slicing

`NativeSafetensorsSlice.load(url:names:prefixes:device:)` returns only the tensors named or matching a name prefix (Candle's `VarBuilder::pp(...).get(...)` pattern). On a Metal-targeted load the tensors come from the mapping and unselected tensors are never read: their pages are not faulted in. On a CPU-targeted load the buffered reader reads only the selected ranges when they are evaluated. `orvlet-engine safetensors-slice --file <f> (--tensor <name> | --prefix <p>)... [--device gpu|cpu]` prints a JSON receipt with each selected tensor's dtype, shape and float32 sum (reduced on the targeted device, so GPU and CPU receipts of the same bytes can differ in the last digits from reduction order), the storage, and `mincore` page residency of selected and unselected-only pages right after loading and after reading. Residency is the page-cache state of the mapped snapshot, so pages that another reader already cached also count as resident.

### Per-layer placement

- **Native T5.** A `/v1/seq2seq/generate` request may name `layer_devices: {"encoder": [...], "decoder": [...]}` with one `"cpu"` or `"gpu"` per block. Counts must match the checkpoint's `num_layers` and `num_decoder_layers`, or the request is refused with `invalid_input`. Each block is built and evaluated under `Device.withDefaultDevice` for its placement; embeddings, relative-position tables, final norms and the output projection stay on Metal. The response echoes the `layer_devices` that ran (all `gpu` when the request named none). The gated-GELU Metal kernel falls back to the MLX expression on a CPU block.
- **MLX Qwen3 and Llama text models.** Two exact-hash `mlx-swift-lm` patches (`mlx-swift-lm-layer-devices-{qwen3,llama}-row-1194`) add `OrvletLayerDevicePlacing` to `Qwen3Model` and `LlamaModel` (which also serves `mistral`). When a plan is set, each decoder layer's input is evaluated, then the layer is built and evaluated under its planned device, so no single MLX evaluation mixes CPU and Metal work (a Metal command that spin-waits on a CPU segment trips the GPU watchdog timeout). The MLP activation on a CPU layer is `x * sigmoid(x)` rather than MLXNN's compiled `silu`: MLX core reuses a compiled trace by its own global default device, not the task-local device that `Device.withDefaultDevice` sets, so the compiled `silu` replayed its Metal trace inside a CPU layer and aborted Qwen3-0.6B prefill with a GPU timeout. Metal layers keep the compiled `silu`. A CPU layer computes in float32 and casts its output back to the model's activation dtype, because MLX's CPU quantized matmul accumulates each dot product in the activation dtype and bfloat16 accumulation over a 2048–8192-wide row made Llama-3.2-1B emit unrelated tokens with even one CPU layer; that layer's KV cache therefore holds float32 entries (twice the bytes of a bfloat16 layer). With no plan the loop is upstream's, fully lazy. The engine load setting `gpuLayers` (control `load`, presets, Load options) applies with the GGUF meaning: the last `gpuLayers` decoder layers run on Metal and the earlier ones on the CPU; embeddings, the final norm and the output projection stay on Metal. A value at or above the layer count means all layers on Metal. `gpuLayers` on another MLX architecture, with decode batching (`parallel` > 1), with a quantized or TurboQuant key/value cache, or with a draft or MTP model is refused with `unavailable_capability`. Because a CPU layer's cache is float32, a load with `gpuLayers` charges the context fit at twice the float16 key/value bytes per token for every layer (an upper bound). CPU threads, memory mapping and memory locking stay GGUF-only. A changed `gpuLayers` reloads the model.
- CPU layers are much slower than Metal layers. The feature exists for parity and experimentation, not speed; it does not let a model exceed the engine's memory admission budget.

## Invariants

- Mapping stays at the model-factory weight-loading boundary (row 1116); no detached file helper or mapped `Data` copy replaces it. `NativeSafetensorsSlice` reuses the same MLX reader.
- Mappings are retained for as long as any tensor reads from them. Safetensors offsets, file bounds, checkpoint identity and sharded-weight selection checks are unchanged.
- Model-specific sanitization, quantization, tokenizer setup, cancellation and model-container ownership are unchanged.
- The engine reports the actual weight storage and the placement that ran. It never claims that a CPU layer's weights moved to system RAM.
- Greedy output under any placement must match all-Metal output. Logit differences come only from CPU and Metal kernels rounding differently.

## Verification

Acceptance requires the real paths below on Apple Silicon, with the results recorded in the row receipt (`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1194/`).

- `NativeSafetensorsLayerPlacementRow1194Tests` (real `google/flan-t5-small` copied without page caching): mapped storage; slicing faults in no unselected-only page after loading or reading; buffered CPU slice values equal the mapped values; all-CPU and alternating block placements give the same greedy tokens as all-Metal, with nonzero and bounded encoder-state and logit differences; the loaded model keeps working after the source file is truncated; the mapping is gone after release.
- `NativeMLXLayerDevicesRow1194Tests`: plan semantics; on real `mlx-community/Qwen3-0.6B-4bit` and `mlx-community/Llama-3.2-1B-Instruct-4bit`, for `gpuLayers` all, all but one, half, 1 and 0, teacher-forced on the 24-token no-plan greedy continuation: every step's logits differ from no plan by at most 5% of that step's logit scale and are nonzero for any CPU layer (exactly zero for all layers on Metal), and a step's greedy token differs from no plan only where the no-plan top-two margin is within twice the measured logit difference (a rounding tie); the free-running continuation is recorded; the engine host's control `load` with `gpuLayers` 8 and 0 gives the same greedy answer as a load without it, and `cpuThreads` on MLX is still refused.
- `orvlet-engine safetensors-slice` on the release binary against the real checkpoint.

## Sources checked on 2026-09-30

- [Candle `VarBuilder` mmap constructor](https://github.com/huggingface/candle/blob/main/candle-nn/src/var_builder.rs) and [Candle safetensors implementation](https://github.com/huggingface/candle/blob/main/candle-core/src/safetensors.rs).
- [Orvlet pinned MLX Swift LM weight loader](https://github.com/ml-explore/mlx-swift-lm/blob/ee673d6a71d76e67b532dc7eaf91d92edc3bb8bb/Libraries/MLXLMCommon/Load.swift) and [pinned MLX safetensors reader](https://github.com/ml-explore/mlx-swift/blob/0bb916c67f4b9e5c682cbe02a42c701c93ab5021/Source/Cmlx/mlx/mlx/io/safetensors.cpp).
- [Apple Metal resource storage modes](https://developer.apple.com/documentation/metal/choosing-a-resource-storage-mode-for-intel-and-amd-gpus?language=objc) describe shared resources as system memory accessible to both CPU and GPU on unified-memory systems.
