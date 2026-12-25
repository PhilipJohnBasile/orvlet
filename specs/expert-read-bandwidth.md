# Expert-read bandwidth benchmark (row 2657)

`node scripts/measure-expert-read-bandwidth.mjs <model dir or shard> [--block-mb 19] [--reads 64]
[--threads 8] [--shards 3] [--turn-miss-gb N --turn-seconds S] [--json]` compiles
`scripts/native/expert-read-bench.c` with the system compiler into a temporary folder, reads the largest
shards at random aligned offsets with the page cache bypassed (macOS `F_NOCACHE`) and prints the cold
GB/s and milliseconds per block for each shard plus the median. The helper refuses to run (exit 3) when
the bypass cannot be set, so a cached speed is never reported as disk speed. Offsets use a fixed seed, so
runs are comparable. With `--turn-miss-gb` and `--turn-seconds` it also says how long the disk alone would
take for a turn and classifies the turn: disk-bound (disk time at least 50% of the turn), mixed (20-50%)
or compute-bound (under 20%). Nothing is written to the model folder and no network is used.
Origin: an earlier engine project's `iobench.c` and prefill I/O study (MIT; NOTICE.md). Executed:
`tests/expert-read-bandwidth.row2657.test.ts` (2/2) and a run on the Naive-N0.5-Flash-JANGH2 pack on the
external drive: median 6.35 GB/s cold at 19 MB blocks, 8 threads.
