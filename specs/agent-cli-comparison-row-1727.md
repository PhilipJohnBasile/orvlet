# Hands-on CLI comparison and fixes (row 1727)

Status: specification written 29 October 2026 (ledger row 1727, owner-requested).
Extends `cli-startup-performance.md`, `cli-sandbox.md`, `headless-cli.md` and
`standalone-desktop.md` (local-first, offline, no telemetry).

## Product rule

A **committed comparison** runs the Orvlet CLI and the agent CLIs this Mac actually has — Codex CLI,
Claude Code, OMP, Pi, OpenCode, Crush, Hermes, and the ones the row names that are absent (Goose,
Gemini CLI, Aider, Amp, Factory Droid, OpenClaw, recorded as missing, never downloaded) — through
**the same measurements** on the same machine, and the largest Orvlet shortcomings it finds are
fixed in Orvlet.

`scripts/compare-agent-clis.mjs` is the committed harness; the receipt holds its JSON output and
the report. Every measurement is local: no download, no sign-in, no third-party endpoint.

| Dimension | How it is measured, identically for every CLI |
| --- | --- |
| Start-up time | one warm-up, then the median of `--runs` runs of `--version`, wall time |
| Memory | peak resident set size of that same run from `/usr/bin/time -l` |
| Task success on one local model | `--model-task <url>` points every candidate at one OpenAI-compatible endpoint (the Orvlet Engine serving Qwen3-0.6B-4bit through `scripts/flint-engine-serve.mts`) with one identical prompt and a fixed timeout; the candidate's own non-interactive command is used (`exec`, `-p`, `run`, …) |
| Terminal UI behaviour | run with stdout as a pipe and stdin closed: does it exit, and does it still emit ANSI escapes into the pipe |
| Approvals | the approval/permission flags its own `--help` names (not marketing) |
| Offline | start-up in a fresh empty `HOME` (no config, no credentials) and whether its help demands a sign-in first |

A CLI the Mac does not have is recorded as `not installed (command not found)` with a reason; the
comparison never installs one. A CLI whose task fails records the exit code, timeout and the first
240 characters of what it said — a failure is evidence, not an omission.

## Shortcomings and fixes

The report names Orvlet's shortcomings against the measured field; each fix lands with the report
and is re-measured by the same harness (before/after numbers in the receipt). A shortcoming that
is not fixed stays named in the receipt with why, so the count of fixed items is checkable.

## Acceptance scenario

- `node scripts/compare-agent-clis.mjs --json <out.json>` writes one JSON document with a row for
  every roster entry: installed or missing-with-reason, version, start-up median, peak memory,
  pipe behaviour, approval surface, offline start-up.
- With `--model-task`, every CLI that could be pointed at the shared local endpoint records
  `task.succeeded`, its exit code and its latency; every CLI that could not records the failure.
- The receipt states the number of shortcomings found and the number fixed, and names the rest.

## Executed

- Harness runs (one timing pass, one shared-model pass); commands
  and numbers in `docs/parity-workstreams/receipts/k5c-20261029/1727/`.

## Not run

- CLIs that are not installed on this Mac (Goose, Gemini CLI, Aider, Amp, Droid, OpenClaw) were not
  downloaded, so their rows are "not installed" rather than measurements.
- Every measurement is this Mac, this build, this moment; the comparison is a same-machine
  comparison, not a cross-machine benchmark.
