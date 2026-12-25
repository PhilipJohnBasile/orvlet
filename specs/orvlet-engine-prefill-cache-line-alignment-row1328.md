# Cache-line aligned prefill chunk slicing (row 1328)

An opt-in (`ORVLET_ENGINE_PREFILL_CACHE_ALIGN=1`, exact value, read once per process) rounding of the
prefill step so each chunk edge falls on a 128-byte memory line and a whole matrix tile.

- Only a step the user or a profile set is changed (`EnginePrefillChunk.current`); an unset step keeps the library default.
- The step is rounded down to a multiple of `max(tile rows, 128 / gcd(128, rowBytes))`; tile rows are 64 on neural-accelerator GPUs and 32 elsewhere. A step below two units is left alone.
- Applied at the single `NativePromptBoundary.prefill` point, so schedules, prefix-cache keys and the forward all see the same step. Default off keeps today's schedules and cache reuse.
- Chunk edges move only for a user-set step that is not already aligned, and `NativePromptSchedule` records the real schedule, so a cached prefix is never matched against a different grid.
- No claim of faster prefill follows from the alignment: adoption as a default needs a controlled same-machine timing run (receipt for row 1328).

The control channel and `bench --prefill-chunk` already admit only multiples of 32 (32...2048), so rounding to 32 is a no-op; the rounding matters only on neural-accelerator GPUs (M5), where the unit is 64 (`ChipProfile.hasGPUTensorOps`). Timing arms: `scripts/qualification/prefill-align-bench-row1328.mjs` (interleaved chunk 2016 off, 2016 on, 1984 off, 2048 off; exclusive `lane.sh run` only).

The benchmark report keeps the engine status's `prefillChunk` (`bench/bench-engine-status.mjs`), which is the effective step the loaded engine used, beside the requested `--prefill-chunk`. A recorded arm can therefore be read as its effective chunk instead of being inferred from its neighbour. Test: `tests/orvlet-engine-bench-status-row1328.test.ts`. Still unrun: the quiet-machine 8K+ re-time that would justify making alignment the default.
