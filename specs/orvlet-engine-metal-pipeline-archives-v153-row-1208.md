# MLX Metal pipeline archives

## Scope

The Engine's pinned mlx-swift build (MLX v0.32.4 at revision `dbce77f5973f9ac9a4039b18e437e9b6c35f8873`
since the owner-approved 2026-10-29 bump) already packages its standard Metal shaders in `mlx-swift_Cmlx.bundle/Contents/Resources/default.metallib`. MLX still creates specialized compute pipeline states at runtime. This spec adds a device-keyed `MTLBinaryArchive` cache for pipeline descriptors that the running MLX device has actually built. A later Engine process can reuse the archived compiled pipeline state.

The archive is filled by real operations. A loaded MLX language model's first-request pipelines are compiled during the load, before it reports ready (see "Load-time pipeline warm"); other shapes are compiled the first time they run. Nothing compiles every model at install. Dynamic custom MSL source still uses MLX's runtime library path. MLX's graph `compile()` transforms and caches computation graphs in process and is separate. Neither behavior is the MLC model-library compiler described by the row's old wording, and the archive does not prove higher tokens per second or lower steady-state kernel execution time.

## Ownership and lifecycle

- The pinned MLX Metal `Device` owns the archive handle and pipeline admission under its existing kernel lock. Orvlet does not keep a second accepted kernel or pipeline cache.
- The cache is stored under the current user's Library/Caches directory, separate from model folders and Engine state. The archive file name is `<Metal architecture>-<device registry ID>-<macOS build>.metalarc`. The macOS build (`kern.osversion`) identifies the system Metal compiler that produced the archived binaries, so an OS update starts a fresh archive instead of growing an archive of entries the new compiler can never hit. The directory is versioned with the pinned MLX release. If the build cannot be read, the archive is disabled for that process.
- The archive is capped at 2 GiB: large mixture-of-experts packs with custom kernels serialize to more than 512 MiB (537 MB observed), which made the earlier 512 MiB cap stop persisting them. A save is skipped, and retried at the next save point, unless the volume would keep at least 8 GiB free after writing a cap-sized temporary. An archive over the cap is not loaded, and a serialization over the cap stops further saves for that process. Its containing directory is restricted to owner-only access (`0700`) and the archive file is written with owner read/write access (`0600`).
- When MLX creates the Metal device, the Engine first prunes its cache directory: this device's archives for other macOS builds and the legacy unversioned `<architecture>-<registry ID>.metalarc`, `*.metalarc.tmp-<pid>-<n>` temporaries whose writer process no longer exists, and UUID-named `.metallib` serialization temporaries older than one hour (Metal writes these beside the destination while serializing; an interrupted process leaves them behind). Other devices' archives, temporaries of live processes and unrelated files are never removed. Pruning errors are ignored.
- The Engine then loads the archive. On a newly compiled pipeline, MLX supplies the archive to pipeline creation, adds the successful descriptor, and serializes atomically after the first pipeline, every 16 additions, and device teardown.
- The cache contains compiled pipeline data only; it does not contain model weights, prompts, provider credentials, or request content.

## Load-time pipeline warm

After an MLX language model (not GGUF, not a vision load) finishes loading, and before the load returns, the Engine runs a cold request's own path on throwaway caches: the same prompt boundary schedule (final token reserved), sampling pipeline, prefill and decode. It uses two prompt lengths (37 tokens, not tile-aligned, and 64, aligned), three greedy decode steps each, and the load's KV-cache configuration. MLX creates the pipelines a first request needs and the device archive persists them. The warm keeps no cache, output, or prompt-cache entry, and it runs under the load's existing engine operation, so a request arriving meanwhile gets the same busy answer as during any load. A warm failure leaves the model loaded and only means pipelines compile on first use. Cancelling the load during the warm unloads the model and fails the load, as cancellation does at any other load step. `ORVLET_ENGINE_PIPELINE_WARMUP=0` turns it off. A load that streams routed experts beyond the memory budget (specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md, "Beyond the resident budget") skips the warm, because its forward would read most of the routed experts from SSD. `orvlet-engine bench --first-request` skips the benchmark's own warm-up request, so run 1 is the process's first request, and the bench receipt records `loadMs` (load including the warm).

## Failure semantics and compatibility

- Unsupported GPU families, missing home/cache directories, permission failures, archive read/write failures, and stale or damaged cache files leave ordinary MLX compilation available. The feature is only a performance cache; it cannot make model loading or generation fail.
- A cache file must be a regular file in Orvlet's cache directory. Writes use a process-unique temporary path, restrictive file permissions, and same-directory rename so an interrupted serialization does not replace the prior archive with a partial file.
- If pipeline creation with the loaded archive fails but ordinary creation succeeds, the Engine removes the rejected archive, initializes a fresh archive, and keeps the ordinary pipeline result. If both pipeline attempts fail, it preserves the cache and reports the ordinary MLX compilation error.
- This cache is disposable. Removing it only returns the Engine to MLX's ordinary runtime pipeline compilation path.

## Qualification boundary

Row 1208 real-path qualification (2026-10-10) is recorded in `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1208/`. It covers a release `orvlet-engine bench` against a real local MLX model under isolated `HOME`s:
- cold/warm runs
- an independent fail-on-miss archive probe
- damaged-archive and unusable-directory fallback
- seeded pruning
- a first-request matrix over five fresh processes per condition, with the macOS shader cache both disabled (`MTL_SHADER_CACHE_SIZE=0`) and default

Median first-request latency fell from 2514 to 152 ms (OS cache off) and from 114 to 16 ms (default) with archive plus load-time warm. The warm adds load time. No tokens-per-second claim is made. Runtime MSL source compilation (MLX JIT kernels) is not held by a pipeline archive.

The source patch targets the exact pinned mlx-swift revision `dbce77f5973f9ac9a4039b18e437e9b6c35f8873` (MLX v0.32.4; it targeted `19601207e9a0de51e03ee6ec0c3c5f3784275075` at 0.32.3 and `0bb916c67f4b9e5c682cbe02a42c701c93ab5021` at 0.31.6 before that). Its descriptor, exact before/after hashes, unified hunks, and bounded cache policy are checked by `tests/engine-metal-binary-archive-v153-row-1208.test.ts`. `MetalShaderBundleV153Row1208Tests` executes one standard MLX shader on the explicit GPU stream and checks the runtime archive file and permissions. `NativeMLXPipelineWarmupTests` covers the warm's inputs and opt-out. Cross-launch reuse and first-request latency are qualified by the receipt above, not by these unit tests.

The source manifest declares each Metal dependency file separately through the existing exact-hash patch preparation path. Both device header and implementation must be prepared before building or testing. Each declaration retains the locked revision and original/patched hashes from the archive patch bundle. At 0.31.6, already-patched checkouts migrated through the implementation manifest's `upgrades` chain (OS-build key, then the 2 GiB cap). The MLX v0.32.4 patch (2026-10-29) is likewise one rebased hunk set applied to a fresh checkout of `dbce77f5…` (a revision change re-resolves the checkout), so its manifests have no `upgrades`; the device.cpp hunk was re-based over upstream's fence-deadlock fix that renamed `end_encoding()`. The archive patch bundle (`mlx-swift-metal-binary-archive-v153-row-1208.json`) records the same revision, hashes and patches as the per-file declarations the build applies. With the bump the warm-archive cache directory became `mlx-swift-0.32.4/…`, so serialized pipelines compiled from the previous metallib are never reused.
