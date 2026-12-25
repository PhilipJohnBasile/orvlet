# Orvlet Engine: memory-mapped MLX weights

## Goal

Load local MLX safetensors through file-backed copy-on-write mappings that MLX can expose to Metal without copying tensor bytes into a second weight buffer. Loading reads the header and creates bounded mappings; the operating system faults file pages in as the model uses them. This is a loading and backing-storage property, not a promise that first inference has zero disk latency.

## Owner and path

- The single production owner remains the Orvlet Engine's existing MLX model factory path (`MLXEngine` → `EngineVisionLoader` → pinned `mlx-swift-lm` factories).
- The implementation belongs in the pinned MLX Swift safetensors loader, reached by the existing factory calls. It must not add a parallel model loader or an unused Orvlet-side array cache.
- Orvlet's repository-local SwiftPM preparation step may apply an exact-revision, before/after-hash-verified patch to the pinned `mlx-swift` checkout. Never edit SwiftPM's ignored checkout manually as the delivered change.

## Behavior and invariants

- Only regular local safetensors files use this path. The loader opens the source read-only and never changes it. On filesystems that support APFS-style `clonefile`, it creates an adjacent temporary copy-on-write clone of the opened inode, opens the clone, unlinks its temporary name, and maps that stable clone with `PROT_READ | PROT_WRITE` and `MAP_PRIVATE`. This permits MLX array aliases to write through the mapped pointer while copy-on-write pages isolate both the source model file and the cloned snapshot. The open clone descriptor and mapping keep the snapshot alive after its directory entry is removed, so truncating or replacing the source cannot invalidate mapped pages. If cloning or private mapping is unavailable, use the existing buffered reader. Other formats and readers keep their current behavior.
- Select the mapped path only when the effective requested MLX stream targets `Device::gpu`. CPU-targeted streams, including the existing default CPU stream on Apple builds without CUDA, retain the pinned buffered reader and its original stream behavior. Resolve `StreamOrDevice` using the same default-device rule as the buffered loader before deciding whether Metal-backed mapping is eligible.
- The pinned `mlx-swift-lm` weight loader (`Libraries/MLXLMCommon/Load.swift`) requests the CPU stream for every safetensors file, so on its own it never reaches the mapped path. A second exact-hash local patch makes that one production call request the GPU stream. Nothing else in the factory changes: mapped arrays carry no `Load` primitive, and arrays in unified memory are readable from either device.
- One load per file. The pinned loader splits each file into byte-balanced work items that are evaluated concurrently. A third exact-hash step on the same `Load.swift` (`mlx-swift-lm-load-each-file-once-row-1550.patch`, after the GPU-stream patch in its manifest's upgrade chain) opens each file once with `loadArraysAndMetadata`. When every array of that load already holds its bytes (mlx-c `_mlx_array_is_available`, true for mapped and copied tensors), the file's work items take their tensors from it. A buffered (lazy) load cannot be shared: MLX binds its arrays to the opening thread's stream, and evaluating them on another thread aborts (`There is no Stream(cpu, N) in current thread`). In that case each work item reopens the file on its own thread, as upstream does, which only parses the header again. Without the step, every work item opened the file itself. That was harmless for the lazy buffered reader, but the mapped reader materializes a whole file when it opens it: it clones and maps the file and copies each misaligned tensor. A file whose data section starts at an odd offset (every tensor misaligned) was therefore cloned, read from disk and copied once per work item. For the 3.9 GB `mlx-community/OLMoE-1B-7B-0125-Instruct-4bit` file that meant 14 copies, 54.7 GB read, a 54.4 GB MLX peak and a 24.5 s load. Each clone is a new vnode, so the page cache does not share it. `orvletLoadWeightArrays(urls:)` exposes the loader to tests, and `orvletSingleLoadPerFileRevision` makes an unpatched checkout fail to compile. `MLXLoadEachFileOnceRow1550Tests` loads a 768 MiB all-misaligned fixture and requires exactly one mapped-load line for the file, an MLX peak and disk reads of at most 1.25 times the tensor bytes, and correct values. It also covers the buffered fallback (a read-only folder, so no clone): values are correct and the MLX peak stays within the same bound.
- The pinned `Load` primitive has only a CPU implementation. When a GPU-targeted request falls back to the buffered reader, the fallback therefore runs that reader on `Device::cpu`, which is exactly the behavior the factory had before this change. A GPU-targeted fallback must never schedule `Load` on the GPU stream (it aborts the process with `[Load::eval_gpu] Not implemented`).
- Each tensor is backed by a page-aligned, bounded Metal no-copy buffer when `allocator::make_buffer` accepts its mapping. Tensors share each mapped range's lifetime through MLX's shared array storage. The mapping remains valid until the last array using it is destroyed; release the Metal buffer before unmapping its bytes.
- Alignment is decided per tensor, never per file. A tensor whose start is not element-aligned, whose page-bounded region exceeds `MTLDevice.maxBufferLength`, or whose no-copy buffer is refused is copied on its own into a fresh aligned allocation (`allocator::malloc`); every other tensor in the same file still maps zero-copy. The copies are made after the header walk, from the same private clone the mapping uses: the clone's descriptor stays open until they finish, each tensor is split into 16 MiB chunks that never cross a tensor boundary, and the chunks are read with `pread` concurrently on a global dispatch queue straight into the tensors' allocations. The descriptor reads with `F_NOCACHE`, so the page cache does not keep a second copy of the copied bytes while the mapping lives. Copying from the clone's mapping instead faulted the fresh clone's pages in one at a time on one thread (about 2 GB/s on an M5 Max; the concurrent reads reach about 13 GB/s on the same file), which made a 4 GB misaligned checkpoint such as `mlx-community/Qwen3-8B-4bit` spend 2.5 to 5 s in this loop. A failed or short read (other than `EINTR`, which is retried) is treated like an unavailable mapping: the partial result is released and the file takes the buffered reader. The bytes are the snapshot's bytes either way, so mapped, copied and buffered values stay byte-identical. A whole-file realigned copy is never written. Empty tensors take the copy path. The loader logs one line per file (`orvlet-engine: safetensors alignment-aware load: mapped <bytes> bytes in <n> tensors, copied <bytes> bytes in <m> tensors (<file>)`), and `NativeSafetensorsSlice` reports the same split (`mapped_bytes`/`copied_bytes`, storage `mixed` when both occur) measured from the loaded arrays' actual backing regions.
- Respect Metal's page-aligned pointer and length requirements, `MTLDevice.maxBufferLength`, safetensors tensor offsets and MLX dtype/shape semantics. Apple documents these alignment and mapped-region constraints for [`newBufferWithBytesNoCopy`](https://developer.apple.com/documentation/metal/mtldevice/makebuffer%28bytesnocopy%3Alength%3Aoptions%3Adeallocator%3A%29?changes=_9&language=objc), and exposes the device-specific limit through [`maxBufferLength`](https://developer.apple.com/documentation/metal/mtldevice/maxbufferlength). Do not create a mapped buffer whose region can cross a VM mapping or include any tensor bytes outside the validated file range.
- If a filesystem clone or file mapping is unsupported, discard any partial mapped result and use the existing buffered safetensors reader for that whole file. A single tensor's range or no-copy refusal no longer discards the file's other mappings: that tensor alone is copied (above). Memory admission must still cover the buffered fallback's existing load peak, since the clone/mapping can still fail wholesale.
- Malformed or truncated safetensors continue to fail as malformed input; they must not be mistaken for a mapping failure and silently retried through a different interpretation.
- Preserve metadata, duplicate-key merge order, sharded file selection, cancellation, pre/post-load file-identity validation, model updates, adapter application, and tokenizer/model factory ordering.
- No download, catalog lookup, runtime permission, new network request, model-file mutation, telemetry, or automatic update is added.

## Crash leftovers and removable volumes

- The temporary clone is named `.orvlet-mlx-weight-map-<32 lowercase hex>` and is unlinked right after it is opened. A crash or kill between `fclonefileat` and `unlinkat` can leave that hidden file behind. At engine start, after the first catalog scan, the engine removes such files from the folders of MLX catalog entries. It removes only regular files (never symlinks) whose name matches the pattern exactly and whose inode change time (`st_ctime`) is more than 60 seconds old, so a clone another engine process is creating at that moment is left alone. The modification time cannot be used: a clone keeps its source file's mtime, so a clone made a moment ago would look months old. A failed removal is logged and ignored. It never touches any other file.
- Mapped weights are file-backed. Ejecting or losing an external volume that holds a mapped model while it is loaded can fault (SIGBUS) on the next page that has not been read yet. A buffered load would have copied the bytes. Copy-on-write clones only exist on the same APFS volume as the model, so the risk is confined to models stored on removable volumes. Users should unload a model before ejecting its volume. Detecting volume unmount and unloading automatically is not implemented.

## Memory admission

Keep the current conservative transient reservation unless the load admission can distinguish a complete no-copy mapping from a buffered fallback before admitting the model. A partial map followed by a buffered retry cannot use a reduced reservation. An empty file or truncated/invalid tensor range remains a hard input error. Any later reservation change must be tied to actual runtime allocation evidence and continue to reserve all mapped Metal bytes, KV cache, working memory and overhead.

## Beyond the resident budget (row 1269)

The resident budget is the governor's effective budget: the device budget, lowered by Settings → Model library → Engine's wired limit (`wiredLimitBytes`, row 1186) when one is set. A load first asks for every weight byte. When that is refused, a model may load beyond the budget only if its routed experts can stream through the bounded expert store; everything else is refused with `resource_pressure` and a message that names the reason (a dense model has nothing to stream; another mixture-of-experts pack must fit like a dense one).

Why mapping alone is not streaming: a mapped bank becomes a Metal no-copy buffer, and once a command buffer has used it Metal keeps every page of that buffer wired until the buffer is released. A sparse MoE touches nearly every expert within one prompt, so a pack whose banks the GPU reads ends up wired in full: measured on the 96 GB Naive-N0.5 pack with a 40 GiB budget, system wired memory reached about 88 GB and macOS swapped other processes (about 10 GB) instead of evicting weight pages. The earlier admission-only "streaming" (reserve dense weights plus a quarter of the experts and rely on page eviction) therefore did not keep the budget and is replaced by the store below.

Supported topology: `naive_n05_flash` packs that declare JANGH2 banks (`NativeJANGHExperts`, `NativeJANGHExpertStore.supports`). Admission reserves the dense weights plus one quarter of the routed-expert bytes (`NativeExpertStreaming.streamingWeightBytes`) and logs `orvlet-engine: streaming routed experts from SSD (R of W weight bytes reserved)`. Right after the factory builds the model and before anything runs a forward, `NativeJANGHExpertStore.install` replaces every layer's banks with placeholders, so no GPU command ever references them, and logs `orvlet-engine: routed-expert cache C bytes`. A streaming load also never maps the routed banks all at once (row 1547): before the factory runs, the engine registers `NativeJANGHExpertStore.isStreamedBank` for the model directory with the patched loader (`OrvletSkippedWeights`, `patches/mlx-swift-lm-skip-streamed-banks-row-1547.patch`), which drops every matching tensor as each file is opened and puts a copy-free broadcast zero of the same shape and type in its place, so the strict shape check still passes; the registration is removed when the factory returns. Only the files being opened at that moment hold mapped bank buffers, instead of all 96 GB until `install`. Resident loads register nothing and are unchanged. The store:

- opens one private, unlinked APFS clone of each shard that holds banks (the snapshot rule of mapped loading) with `F_NOCACHE`, so later reads neither see a replaced or truncated source nor fill the page cache. Without a clone the load is refused (`unavailable_capability`); a routed call cannot fail gracefully, so reads from a mutable source are not allowed.
- serves each routed call from slot pools (row 1547): layers whose six bank rows (gate, up and down codes and scales) share shapes and types form a group (a mixed-precision pack has several), and each group has one preallocated MLX array per row, `[slots] + row shape`. A call reads its expert ids on the host (one synchronization per routed layer), `pread`s every missing expert's six contiguous rows straight into free or least-recently-used slots of its group, writes the (layer, expert) -> slot entries into a small GPU slot table in place, and maps the ids onto slots with a GPU gather. The unchanged decode and prefill kernels then run on the group's pool as their bank, so nothing is copied or stacked per call and the per-row arithmetic is the resident path's. Pool rows and table entries are written only right after that synchronization, when no command in flight can read them; the slots the current call uses are never evicted.
- bounds memory: base capacity is the routed-expert part of the reservation (`NativeJANGHExpertStore.capacity`, a quarter of the routed bytes). After the load settles its context, the store takes what the budget still has free beyond the context's turn estimate and a 2 GiB margin (`NativeExpertStreaming.turnMarginBytes`), under its own governor lease, before the pools are allocated, and logs `orvlet-engine: routed-expert pool N experts, B bytes (turn reserve T bytes)`. Every group gets one whole layer first (a prefill call can route to all of a layer's experts), then the rest in proportion to its remaining routed bytes; a budget without one layer of each group is refused. Dense weights stay mapped and resident.
- bounds I/O: a call reads only its missing experts. For one-token (decode) calls the next streamed layer's router is applied to this layer's MoE input (same sigmoid, correction bias and top-k) and evaluated in the same synchronization; the predicted experts that are not cached are read on a background queue into cold slots (inserted at the least-recently-used end, so a wrong prediction is evicted first, never a slot the current call uses), and the next call waits for those reads before any slot reaches a kernel. Read-ahead looks `NativeJANGHExpertStore.prefetchDepth` streamed layers ahead (default 1, `ORVLET_ENGINE_EXPERT_PREFETCH_DEPTH` 1-4; row 1547 measured depth 2 reading more, 317 against 256 GB per streamed cell, at no better decode rate): every following layer's router is applied to the same input in the same synchronization. Reads are tracked per target layer, so a call waits only for its own layer's reads while reads for later layers continue behind its compute. A slot read ahead for a layer that has not run yet is not chosen as a victim by another read-ahead, and a miss evicts it only when no other slot is free (after waiting for that slot's read); read-ahead a call did not use becomes an ordinary cold slot after that call. Status reports `expertCache.prefetchedExperts` and `prefetchHits`. `ORVLET_ENGINE_EXPERT_PREFETCH=0` turns read-ahead off for comparison. A streaming load skips the load-time pipeline warm (specs/orvlet-engine-metal-pipeline-archives-v153-row-1208.md), whose forward would read most of the routed pack; the first request compiles its pipelines instead. A prefill chunk that routes to most experts can read close to the whole routed pack (SSD speed bounds it).
- diagnostics (local only, off by default): `ORVLET_ENGINE_EXPERT_TRACE=<absolute file>` appends one line per streamed routed call (layer, tokens, host-sync and fetch nanoseconds, misses, expert ids, host time since the previous call); `ORVLET_ENGINE_DIAG_ROUTE_SYNC=1` makes a resident load read each routed call's ids on the host like the store (`=2` also rebuilds them as a host array), so that cost can be measured apart from I/O. Neither changes results or leaves the machine.

Shard integrity (row 1547, specs/moe-expert-streaming-study-row1547.md): a streamed expert is read from SSD on every cache miss for the life of the load, so a damaged byte would change answers silently. After the store opens its clones and before the load completes, it checks every streamed shard clone's SHA-256 against the pack's recorded download digest: the `sha256` of that file in the Orvlet download record (`.orvlet-model.json`), else the 64-hex `etag` the Hugging Face client recorded in `.cache/huggingface/download/<file>.metadata`. The check reads the clone itself (the exact bytes later served) with `F_NOCACHE`, a few shards in parallel with bounded buffers, honours `cancelLoad`, and logs `orvlet-engine: verified N streamed expert shards against recorded digests (B bytes read, C cached)`. A mismatch refuses the load with `model_changed`, naming the shard and both digests; nothing falls back to resident or mapped weights. A shard verified once is not re-read while its name, size, inode and modification time are unchanged (the model-identity cache file under the engine's home). A pack with no recorded digest for a streamed shard still loads and logs `orvlet-engine: N streamed expert shards have no recorded download digest; they are not verified`. A missing shard named by the index fails the load before streaming starts. Resident loads are unchanged.

Status reports `model.weightResidency` (`resident` or `streaming-routed-experts`), `model.reservedWeightBytes`, `model.streamableExpertBytes` and `model.expertCache` (capacity, resident bytes and experts, hits, misses, bytes read, evictions), and `memory.processDiskReadBytes` and `memory.processPageIns`, the engine process's cumulative storage reads and page-ins from `proc_pid_rusage`. These are counters, not limits.

Cancellation keeps its granularity: `cancelLoad` stops a load at its next check and releases its reservations and the store; a cancelled turn stops at the next token or prefill chunk, after the reads and GPU work already started for it. A storage error while an expert is read stops the engine process, as an unreadable mapped page does for mapped weights; the clone makes this a hardware or volume failure, not a file edit.

Qualification (`tests/fixtures/engine-expert-streaming-qualification.row1269.mjs`, receipt `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1269/`) loads the real 96 GB Naive-N0.5 pack twice in the release engine: once fully resident as the greedy reference with log-probabilities, once with a 40 GiB wired limit. The second load must report `streaming-routed-experts`, match the reference token for token with log-probabilities within floating-point tolerance with and without a guarded memory-pressure generator (`tests/fixtures/guarded-memory-pressure.row1269.mjs`), keep the engine's footprint and system wired memory within the budget without swap growth, and record expert reads per turn, a cancelled load and cancelled turns (decode and prefill) under pressure with their release of reservations.

## Store sizing waits for a previous engine's memory (row 2288)

The store's spare sizing (`NativeExpertStoreSizing`) leaves the configured context's **whole** cache
price free, not the linear per-token figure: it prices the context with the model's `KVCacheCost` at
the chosen key/value precision (fused full-attention, sliding windows, indexer and recurrent state
included), adds the turn's working-memory reserve (`NativeTurnAdmissionPlan.workingBytes`) and the
2 GiB store margin (`NativeExpertStreaming.turnMarginBytes`), and also keeps the store's own
one-layer floor (`NativeJANGHExpertStore.minimumCapacityBytes`). Only what remains is offered to the
store, rounded down to whole experts and capped by the experts not yet resident.

A load also waits for a previous engine's memory to return before it sizes. On unload the engine
writes `<home>/Library/Caches/orvlet-engine/last-exit.json`: its pid, the time, the weight bytes it
released and the free bytes the governor reported after the release. A restart (different pid,
record at most 120 s old) probes the governor for up to **5 s**, every 200 ms, until free memory
reaches the larger of the load's keep-free requirement and the recorded post-exit level. A record
from this process, a stale record or no record returns after one probe, so an ordinary load never
pays the wait. The result is logged as
`orvlet-engine: waited S s for a previous engine's memory to return (A of K bytes free)` and the
store sizing uses the post-wait figure. The wait is a stated limit, not a guarantee: on a Mac that
gave the memory to another app the load sizes with what is free after 5 s.

Verification: deterministic tests drive the wait with an injected clock, probe sequence and sleep,
covering early return, the 5 s stop, the stale and same-process cases, the KV/working/margin
subtraction, expert rounding, the ceiling and the record round-trip. A real restart after a 96 GB
streaming load is the acceptance run and is not a unit test: it must log the wait and a larger
routed-expert pool than the same load without the wait. **Not run here** (the GPU is owned by the
qwen38-perf lane this session); the receipt names the exact run.

## Scan-resistant expert cache (row 2249)

The slot pools use a segmented policy by default (`NativeJANGHExpertStore.ReplacementPolicy`).
Every slot is either **probation** or **protected**. A new expert — a routed miss or a read-ahead —
enters probation at the cold end. A cache **hit** promotes the slot to protected, up to three
quarters of the pool; beyond that the oldest protected slot is demoted, so one quarter of the pool
is always evictable and a new expert is never refused. A miss evicts free slots, then the least
recently used **probation** slot, and only falls back to the protected LRU when no probation slot
can be evicted. Read-ahead uses the same order, so a prefetch cannot displace a decode-hot expert
while a probation slot exists.

A prompt sweep reads every expert of every layer once. Under the earlier single-list LRU it walked
the list forward and evicted the experts used by the decode before the prompt; under the segmented
policy it only churns probation (its own earlier layers), so the pre-sweep decode set stays resident
and the next decode hits it. `ORVLET_ENGINE_EXPERT_CACHE_POLICY=lru` selects the old policy for a
controlled comparison; status reports `expertCache.protectedExperts`.

Verification: `NativeJANGHExpertCachePolicyRow2249Tests` runs both policies on one synthetic
three-layer pack: after warming layer 1's four experts and sweeping layers 2 and 3, the next
layer-1 decode hits 4 of 4 under the segmented policy and 0 of 4 under LRU; a fully hot pool keeps
at most six of eight protected and still admits a new expert. The row's acceptance run is a real
16K-token prompt sweep through a streamed pack in the release engine, comparing
`expertCache.hits/misses` after the sweep between the two policies. **Not run here** (GPU owned by
the qwen38-perf lane this session); the receipt names the exact run.

## Next-layer read-ahead (row 2153)

The store predicts the next streamed layer's experts from the **current layer's input**. For a
one-token decode call, `compactBanks` applies each following layer's router (the same
`matmul → sigmoid → correction bias → top-k` as `NativeNaiveN05Router`) to this layer's MoE input,
evaluates those routes in the same host synchronization as the current layer's expert ids, and
starts `pread`s for the predicted experts that are not resident on a background queue. Slots are
chosen only when no command in flight can read them; a prediction that the next call does not use
sits at the cold end and is the first evicted, and the next call waits for that layer's reads
before any slot reaches a kernel. A multi-token (prefill) input does not predict: the whole layer's
routing is the call itself. Depth is `NativeJANGHExpertStore.prefetchDepth` (default 1, environment
`ORVLET_ENGINE_EXPERT_PREFETCH_DEPTH` 1–4); `ORVLET_ENGINE_EXPERT_PREFETCH=0` disables read-ahead
for comparison. Status reports `expertCache.prefetchedExperts` and `prefetchHits`.

Verification: `NativeExpertPrefetchRow2153Tests` checks that the prediction equals the next
router's own top-k for the same input (and is nil for two tokens), that a decode call on layer 1
reads layer 2's predicted experts ahead (`prefetchedExperts == 2`) and that layer 2's next call
hits both (`prefetchHits == 2`). The row's acceptance run is a real streamed decode benchmark:
with identical output tokens, decode throughput with read-ahead must exceed on-demand reads by at
least 20% (measure with `ORVLET_ENGINE_EXPERT_PREFETCH=0` and on, same pack, same prompt).
**Not run here** (GPU owned by the qwen38-perf lane this session); the receipt names the exact run.

## Failure and migration boundary

An APFS clone, mmap or no-copy rejection falls back to the existing MLX loader for that safetensors file. Existing model formats, file selection, model IDs, model stores and settings do not change. Mapping failures that indicate corrupt headers or invalid bounds remain hard load failures. The loader unlinks its temporary clone as soon as the private descriptor is open, closes file descriptors after mapping, and releases all partial mappings and Metal buffers on failure/cancellation.

## Verification

- Synthetic safetensors tests cover metadata, supported dtypes/shapes, unaligned tensor starts (the aligned tensors of the same file stay mapped while only the unaligned tensor is copied, with mapped/copied byte counts in the load report), malformed/truncated ranges, bounded page-aligned regions, no-copy acceptance, MLX mutation isolation from the source file, copy-on-write snapshot stability after source replacement/truncation, clone failure in a read-only parent directory, buffered fallback and partial-result cleanup, and mapping lifetime after the loader returns. A real-checkpoint probe loads an already-cached checkpoint with known misaligned tensors in place (never copied to a second location) and checks that mapped bytes are nonzero and copied bytes equal the misaligned tensors' bytes.
- A pinned dependency test proves the mapped path preserves tensor values and buffer ownership; an Orvlet Engine test then loads an already-cached small MLX model through the production factory and completes a real generation without downloading a model.
- Measure cold and warm load separately from first-token latency. Do not describe configuration or a helper-only test as runtime acceptance. If an already-cached model or Apple Silicon runtime is unavailable, leave that gate explicit.

## GGUF mixture-of-experts beyond the resident budget (row 1974)

The MLX store above serves Naive-N0.5 JANGH packs. A GGUF mixture of experts that is larger than
RAM now has its own admission and streaming path, carried by the pinned llama.cpp rather than by the
MLX expert store:

- **Geometry from the headers.** `NativeGGUFExpertStreaming.geometry` reads every shard's tensor
  list (names, types, dimensions — no weight bytes) and splits the weights into routed-expert bytes
  (`blk.N.ffn_{gate,up,down}_exps` and the matching fused names; the shared expert
  `ffn_{gate,up,down}_shexp` and the router `ffn_gate_inp` count as dense) and dense bytes, with the
  per-layer expert bytes. This needs no model load and no GPU.
- **Admission.** Let `dense` be the non-expert weight bytes, `layer` the largest single decoder
  layer's expert bytes, `kv` the configured context's cache price and `2 GiB` the turn margin. A
  streamed load is admitted only when `dense + layer + kv + margin <= budget`; otherwise the load is
  refused with `resource_pressure` **before llama.cpp maps anything**, naming the four numbers and
  the budget. It never falls through to unbounded paging and never lets macOS swap.
- **Placement.** An admitted load gives every routed-expert tensor a host buffer through llama.cpp's
  tensor buffer override (`\.ffn_(gate|up|down|gate_up)_exps\.`) so the experts live in the mapped
  file, and gives every request and batched context `moe_cache_size = min(expertBytes, budget -
  dense - kv - margin)` rounded down to whole layers. llama.cpp's own `llama_moe_cache` then keeps
  that many experts per layer group on Metal in a segmented LRU and copies a missing expert from the
  host-mapped file on a miss. Dense weights, attention and the KV cache stay on Metal.
- **Reporting.** A streamed GGUF load reports `model.weightResidency = "streaming-routed-experts"`,
  `model.reservedWeightBytes` (dense plus device cache), `model.streamableExpertBytes` (all routed
  expert bytes) and the plan's device-cache bytes; `memory.processDiskReadBytes` and
  `memory.processPageIns` are the engine process's cumulative reads as for the MLX path.
- **Refusal instead of guessing.** A GGUF whose architecture the pinned llama.cpp does not know is
  refused at admission with the architecture named and the reason; it is never renamed, patched or
  loaded with a substituted graph.

### Acceptance

- Synthetic GGUF headers: the geometry classifies routed, shared and dense tensors, sums per layer
  and refuses a header whose expert tensors are missing or whose layer map is empty.
- The plan: `dense + layer + kv + margin` exactly fits, one byte short (refused), a budget below one
  layer (refused), and a budget above all experts (device cache equals the expert bytes).
- A real GGUF load of a supported mixture-of-experts checkpoint larger than the budget reports the
  streaming residency, keeps the process footprint within the budget and measures tok/s and disk
  reads at that budget. **Partly run:** the 2026-10-30 b12015 pin admits the named 227 GB
  `mistral-large4` pack and a release load reached its streamed admission (dense 18,997,642,368 B,
  device cache 71,005,372,416 B of 213,997,584,384 B, 128 experts, 72 layers); the tok/s and disk
  cell is not run because the pack's streamed prefill is about 0.45 tok/s. See
  `docs/parity-workstreams/receipts/w31-20261030/2289/`.

### Limits

- The b11860 pin (`df9beac`) knew the architecture string `mistral4`, not `mistral-large4`, and
  refused `tekken-num3`; the 2026-10-30 b12015 pin (`a34de861`) admits both. A streamed load of
  `$ORVLET_LOCAL_MODELS_DIR/mistral-large-4-1t-a52b-ud-iq1_s/` and its speed at a RAM budget are
  still not measured; this row measures admission and memory planning only.
- The device cache is llama.cpp's; its slot count is rounded to whole layers per layout group and
  cannot exceed the expert bytes. A budget that cannot hold one whole layer of every layout group is
  refused (`MoE cache is too small ...` at context creation) rather than half-served.
- Streaming is chosen only when the full-weight reservation fails. A load that fits keeps today's
  behaviour, byte for byte.

## Layer-major prefill groups for streamed experts (row 2289)

With SSD-streamed routed experts, chunk-major prefill walks all decoder layers for chunk `0`, then all
decoder layers for chunk `1`, and so on. Because a 512-token prefill chunk routes to nearly every expert in
each layer, chunk-major prefill re-reads the layer's experts from SSD on every chunk — even when the pool
is smaller than one layer (such as Gemma 4's 16-slot minimum pool, row 1975) or when staged sorted prefill
overwrites slots `0..<n` per chunk.

### Owner and path

- **MLX streamed packs (`NativeGemma4ExpertStore`, row 1975, and `NativeJANGHExpertStore`, row 1269).**
  `NativePromptBoundary` remains the single owner of MLX prompt preparation and delegates streamed text
  prefills to `NativeLayerMajorPrefillGroups` when the loaded model streams routed experts from SSD and the
  configured group size `G` exceeds `1` (default `G = 4`; `ORVLET_ENGINE_PREFILL_GROUP=0` forces ungrouped
  `G = 1`; `ORVLET_ENGINE_PREFILL_GROUP=1` selects the default `G = 4`; `ORVLET_ENGINE_PREFILL_GROUP=<2..16>`
  selects an explicit `G`). No parallel model loader, prompt cache, or expert pool is introduced.
- **GGUF streamed packs (row 1974).** `NativeGGUFPerformance.groupedPrefill` (`grouped_prefill` load option)
  creates a streamed request context with `n_ubatch = prefill_chunk` instead of `128`, with the same
  `ORVLET_ENGINE_PREFILL_GROUP` environment override (`0` forces 128-token slices; `>= 1` enables grouping).

### Behavior and invariants (MLX layer-major groups)

- **Exact per-chunk forward shapes and bit-identical logits.** A prompt's plain prefill chunks keep the
  exact sub-slice lengths of ungrouped preparation (`512`-token chunks plus any remainder and the reserved
  1-token final logits slice). Partition those plain chunks into consecutive groups of `G` prefill chunks,
  keeping the reserved 1-token final slice attached to the preceding chunk it was split from so the final
  group spans at most `G` prefill steps. Within each group:
  1. Embed each chunk independently (`[1, L_g, hidden]`).
  2. Walk outer loop over decoder layer `l = 0 ..< L`, inner loop over chunk `g = 0 ..< group.count`:
     - Run causal attention sequentially over `g = 0 ..< group.count`, updating `cache[l]` in exact chunk
       order with each chunk's unchanged `[1, L_g, ...]` query/key/value shapes and masks.
     - Run dense MLP and router for each chunk `g`, then evaluate the group's routed expert indices in one
       synchronization.
     - On `NativeGemma4ExpertStore` (`forwardSwitchGLUGroup`), compute the ascending union of routed expert
       IDs across all chunks of the group and walk that union in `unpinnedSlotCount`-sized ascending windows.
       Each window is fetched from SSD **once** (`fetch(..., staging: true)`) for `up_proj`, **once** for
       `gate_proj`, and **once** for `down_proj`, while every chunk `g` in the group executes its unchanged
       `MLX.gatherQuantizedMM` against that staged window before the next window overwrites the pool.
     - On `NativeJANGHExpertStore` (`NativeNaiveN05FlashModel`), each layout group's pool holds at least one
       full layer of experts, so running `layer.residualStep` across `g = 0 ..< group.count` before layer
       `l + 1` reads each expert of layer `l` from SSD at most once per group.
  3. Run the final RMSNorm, output projection, and logit softcapping on the final slice to produce `LMOutput`.
- Because every chunk executes the identical attention, router, sort, and `gatherQuantizedMM` kernels on
  identical tensor shapes and weights as ungrouped prefill, both the prefill logits and the populated KV
  cache are bit-identical (`maxAbsDiff == 0`).
- **Bounded SSD reads (`<= 1/G`).** Every expert in layer `l` is read from SSD at most once per group of `G`
  chunks, regardless of whether the expert pool holds a full layer (`>= 128` slots) or only `16` slots, and
  regardless of whether prompt reuse is enabled or disabled (`NativePromptBoundary.enabled`). Over an 8K prompt
  (`N = 16` plain 512-token chunks), sweeping all `streamableExpertBytes` per chunk costs `N * streamableExpertBytes`
  bytes; because each expert is read at most once per group, `G`-chunk layer-major groups read at most
  `ceil(N / G) * streamableExpertBytes = (1 / G) * (N * streamableExpertBytes)` (`<= 25%` for `G = 4`, `<= 12.5%`
  for `G = 8`). Relative to sparse ungrouped `G = 1` (which skips unrouted experts per chunk, reading
  `sum_c |S_c|`), each group reads the exact set union `|union_{c in group} S_c| <= min(E, sum_{c in group} |S_c|)`:
  strictly `<= 1/G` of `G = 1` when each chunk saturates all `E` experts, and equal to the cardinality ratio
  `mean(|union S_c|) / (G * mean(|S_c|))` when individual 512-token chunks leave rare tail experts unrouted.
- **Failure, cancellation, and fallback boundaries.** Cooperative `Task.checkCancellation()` and
  `prefill.progress` run between groups. Multimodal requests (images, video, audio), hidden-state-emitting
  MTP prefills (`state != nil`), KV-shared / PLE Gemma 4 variants (`numKVSharedLayers > 0` or
  `hiddenSizePerLayerInput > 0`), batched decode models (`MLXDecodeBatchModel`), and resident (non-streaming)
  loads keep their existing preparation paths unchanged.

### Verification

- Deterministic Swift unit tests (`NativeLayerMajorPrefillGroupsRow2289Tests`) cover group partitioning,
  `ORVLET_ENGINE_PREFILL_GROUP` overrides (`0`, `1`, `4`, `8`), `NativePromptBoundary(enabled: false)` and
  single-window (`slots >= experts`) as well as multi-window (`16 < 32` slots) pools, bit-identical prefill
  logits and KV cache against ungrouped `MLXVLM.Gemma4`, `MLXLLM.Gemma4Model`, and resident
  `QuantizedSwitchLinear`, and `bytesRead(grouped) <= bytesRead(ungrouped) / G` on saturated synthetic packs.
- Real-weight 8K-token acceptance (`tests/fixtures/engine-layer-major-prefill-groups.row2289.mjs`) on
  `mlx-community--gemma-4-26b-a4b-it-4bit-orvlet-pack` (`30` layers, `128` experts/layer, `12.85 GB`
  `streamableExpertBytes`) in the release engine compares `G = 1` (`ORVLET_ENGINE_PREFILL_GROUP=0`), `G = 4`
  (default), `G = 8` (`ORVLET_ENGINE_PREFILL_GROUP=8`), and resident reference on the same `8,192`-token prompt
  (`16` plain 512-token chunks), proving each expert is read at most once per group
  (`readBytes(G) <= (16 / G) * streamableExpertBytes`: `20.35% <= 25%` at `G = 4`, `10.90% <= 12.5%` at `G = 8`,
  and `3.60x` / `6.73x` fewer SSD bytes with `3.45x` / `6.12x` faster prefill than sparse `G = 1`), zero
  top-logprob drift (`maxAbsLogprobDiff == 0`), and byte-identical 24-token greedy completions.

## User-sized expert device cache (row 2484)

A GGUF mixture of experts load accepts `moeCacheBytes` (control `load` parameter, load profile and saved preset field; 64 MiB
to 1 TiB). It sizes the device cache for routed experts that otherwise stay in the mapped file (row 1974). The shared
`orvlet-engine-performance` schema (`moeCacheBytes`, integer bytes from 67,108,864 to 1,099,511,627,776) validates it for
loads and presets, and the presets editor's GGUF performance fields expose it as "Expert cache for routed experts (bytes)";
the preset summary shows the size in MiB.

- Setting it always loads through the streaming plan: the request is rounded down to whole layers of the largest layer's
  size (llama.cpp allocates a slot per expert within a layout group), never below one layer and never above every routed
  expert. The dense weights, that cache, the configured context and the turn margin must fit the memory budget, or the load
  is refused before anything is mapped with the numbers named and the planned cache size.
- It is refused as `invalid_input` for a GGUF without routed experts, with `gpuLayers`, CPU layer maps or a cluster.
- Left unset, nothing changes: a model that fits loads resident, and one that does not still gets the automatic plan.
- The cache size changes where experts live, not what the model computes: the greedy answer must match an unsized load.
- **Verification (`docs/parity-workstreams/receipts/row2484-20261104-l19/`).**
  1. Swift suites `NativeMoECacheSettingRow2484Tests` and `NativeGGUFExpertStreamingRow1974Tests` (18/18).
  2. Real-app Electron preset fixture `tests/fixtures/engine-moe-cache-preset-real-app.row2484.mjs`: in the Model library's presets editor, selecting `orvlet/bartowski--Phi-3.5-MoE-instruct-GGUF/Phi-3.5-MoE-instruct-Q4_K_M.gguf` (`phimoe`) and entering `6442450944` bytes saves and renders `Defaults for orvlet/bartowski--Phi-3.5-MoE-instruct-GGUF/Phi-3.5-MoE-instruct-Q4_K_M.gguf · 6144 MiB expert cache` (`receipt.json`, `01-expert-cache-preset.png`).
  3. Real Engine speed and hit-rate comparison (`tests/fixtures/engine-gguf-moe-cache-setting.row2484.mjs`, `engine-speed/report.json`) on `Qwen3.6-35B-A3B-GSQ-RCO-E6-P24-U23.gguf` (40 layers, 232 experts, 9.04 GB expert bytes, 2.54 GB dense bytes, 2 greedy 64-token runs per load): unset resident load decodes at `108.19` / `108.34` tok/s; `2 GiB` (`1.88 GB` device cache, `4.42 GB` reserved) decodes at `43.25` / `43.42` tok/s with an `87.17%` `llama_moe_cache` decode hit rate (`17,580` hits, `2,588` misses, `2,411.92 MiB` uploaded); `6 GiB` (`6.27 GB` device cache, `8.81 GB` reserved) decodes at `45.91` / `45.40` tok/s with a `92.64%` decode hit rate (`18,683` hits, `1,485` misses, `1,404.67 MiB` uploaded), with byte-identical greedy outputs across all runs (`identicalAnswers: true`).
