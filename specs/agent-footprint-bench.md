# Agent runtime footprint benchmark (row 2002)

Orvlet can report the memory, CPU and disk cost of its own agent runtime over N parallel scripted
tasks and publish a reproducible before/after table. This is a measurement tool for developers and
reviewers; it is not product behavior and it adds no telemetry.

## Product rule

- Command: `node --import tsx scripts/bench-agent-footprint.mts run --cli <orvlet.cjs> --label <name> --out <dir>`
  `[--tasks N] [--repeats R] [--steps S] [--payload-kb K]`, and
  `... compare --before <a.json> --after <b.json> --out <report.md>`.
- Real-engine mode: `--model-url <baseUrl> --model-id <id> [--prompt-profile full|compact|minimal]
  [--disable-feature <name>]` points every task's isolated home at an already-running OpenAI-compatible
  endpoint on loopback instead of starting the fake model. Each task runs one fixed Write instruction
  (`hello.txt` containing `footprint-ok`, then reply `DONE`) with `--json`; the run fails if the file or
  the provider usage block is missing, and each repeat records provider-reported input/output/total
  tokens and model-request counts next to the footprint metrics. Steps/payload do not apply in this
  mode. A 600 s per-task timeout kills a stalled task. Memory, CPU and energy still cover only the CLI
  task processes; the model engine's own process is not sampled, so token-driven engine cost is visible
  only through the token counts.
- Real runtime, fake model. Each task is one `orvlet exec --mode edit` child process of the real built
  CLI bundle, in its own isolated home and workspace, talking to one scripted OpenAI-compatible model on
  127.0.0.1. The script is deterministic: step i of a task writes a fixed payload file, then a final
  text answer. No network, no weights, no real home, no Keychain.
- What is measured, for the runtime processes only (the harness's fake model is excluded):
  - peak memory: the largest single-process resident set, and the largest summed resident set of all
    task processes and their descendants sampled every 50 ms;
  - CPU: user + sys seconds of the task processes and the average CPU percent over the wall time;
  - disk I/O: physical block-device bytes read/written for the whole machine, from the
    `IOBlockStorageDriver` cumulative counters in `ioreg -c IOBlockStorageDriver -r -d 1`, read
    before the tasks, after them (following `sync`) and once over an idle second before the run as
    a background-noise baseline. These are device bytes, not page-cache hits, so they show the I/O
    the cache could not absorb; `/usr/bin/time` block counts stay 0 on macOS, which is why they are
    reported only for Linux. The counters cover every process on the machine, so the table also
    reports the runtime-only bytes from `proc_pid_rusage` and the idle baseline; the bytes of files
    the task left in its home and workspace stay as the durable disk footprint;
  - macOS only, unprivileged: cumulative CPU energy (nJ), disk bytes read/written, physical footprint and
    instructions of every task process, read every 100 ms through `proc_pid_rusage` by
    `scripts/native/proc-rusage.c` (compiled into `--out` at run time). Per-pid maxima are summed, so a process
    that lives less than one sample is missed and the figures are lower bounds.
- Each of R repeats runs all N tasks at once; the report gives the median and the min..max spread per
  metric. A run fails (exit 1) if any task exits non-zero or does not write its expected files.
- Output: `<label>.json` (raw repeats, environment, bundle SHA-256, the script hash) and a Markdown
  table. `compare` prints one table with before, after and the relative change per metric, and warns
  when the two runs differ in N, steps, payload or machine.
- Reproducibility: the fixture is fixed by (N, steps, payload-kb); the JSON records them. Resource
  numbers vary with the machine, so the table is only comparable between runs on the same machine and
  the report states the spread.

## State ownership

The harness owns nothing durable: temporary homes are removed after each repeat; only `--out` files are
written. The pure report logic (parsing `time` output, medians, tables) lives in
`scripts/lib/footprint-report.mjs`.

## Acceptance scenario

1. Build the CLI. Run `run --tasks 4 --repeats 3 --label before`; make a change; run again with
   `--label after`; run `compare`. The table lists peak RSS (max process and summed), CPU seconds,
   average CPU %, block I/O and disk bytes with median and spread for both labels.
2. Tests (`tests/agent-footprint-report.test.ts`) cover the parser, median/spread, table and compare
   warnings, and a real small run (2 tasks) through the built bundle when it exists.

## Not proven here

Absolute numbers on other machines; energy from the SoC's power rails (the figure is the kernel's
per-process CPU energy estimate, not powermetrics); the model engine's own memory/CPU/energy in
real-engine mode (only the CLI task processes are sampled); a Linux run.

## Executed 2026-11-01
`run --tasks 2 --repeats 2` through the installed release bundle: CPU energy 11.63 J (11.14..12.11), disk read
12.0 MB, disk written 7.45 MB, peak physical footprint 925 MB, 30.1 billion instructions. Receipt
`docs/parity-workstreams/receipts/p5-cache-20261031/row2002/`.

## Executed 2026-11-03 (wave 2 lane J): two different CLI builds
`run --tasks 4 --repeats 3 --steps 3 --payload-kb 1024` for the installed release bundle
(sha256 `692a43e495c4…`) and the workspace-built bundle (sha256 `d7d73aba394d…`), then `compare` with no
warnings. Peak summed RSS 3074.8 → 3290.3 MB (+7.0%), CPU 8.94 → 9.18 s, CPU energy 31.83 → 29.58 J,
whole-machine physical writes 366.4 → 395.6 MB per repeat, files left on disk 140,269 → 140,363 KB.
`tests/agent-footprint-report.test.ts` 7/7 pass including a real 2-task run. Receipt
`docs/parity-workstreams/receipts/w155-20261102/2002/` (before/after JSON+Markdown and `compare.md`).
The run shared the Mac with other build lanes; wall time and read medians are noisy there and the receipt
says so next to the numbers.

## Executed 2026-11-04 (L14): real-engine pair isolating one named change
Real-engine mode against Ollama `qwen3-8b-row2209:latest` (Qwen3-8B Q4_K_M, loopback `:11434/v1`),
`--tasks 2 --repeats 3`, same bundle both sides (sha256 `1431cd7fd50c…`). The one isolated change:
per-run Memory feature off (`--disable-feature memory`, i.e. `orvlet exec --disable memory`) vs the
default. Input tokens per task 12537..12553 → 11079..11103 (−1455 median, −11.6%, no overlap);
CLI-process footprint medians: peak summed RSS 1164.8 → 1167.4 MB, CPU energy 15.07 → 13.65 J,
wall 28.31 → 25.72 s (spreads overlap; the Mac was shared with other lanes — whole-machine IOKit rows
are background noise and the receipt says so). A first candidate switch, the stored model
`promptProfile` full vs compact, proved inert on the `exec` path (identical 12537 input tokens both
sides) and that null pair is kept in the receipt under `promptprofile-null/`. Receipt
`docs/parity-workstreams/receipts/row2002-20261104-l14/`.
