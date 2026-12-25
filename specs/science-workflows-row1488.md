# Reproducible scientific workflows (row 1488)

## Why this shape

The comparator runs literature, sequence, data-analysis and formal-verification tools with versioned
inputs, reproducible artifacts and domain evaluation cases, and its original criterion also asked for
laboratory-instrument connectors. Instruments need authorized equipment and operators, which a
local-first desktop product does not have (`specs/standalone-desktop.md`), so that gate is dropped.
Everything else is kept and runs on this Mac with tools the user already has: the user's Lean
toolchain, the user's Python, and two built-in deterministic tools (FASTA sequence operations and
search over the user's own BibTeX). There is no network, no account and no hosted runner.

## Command

`orvlet science` is a light command (local files only, no agent runtime). The agent in a task can run
it with Bash like any command; the user runs it in a terminal.

```
orvlet science lock <workflow.json> [--cwd <dir>]       record the environment and input hashes
orvlet science run <workflow.json> [--cwd <dir>] [--json]
orvlet science verify <run-folder> [--cwd <dir>] [--json]
```

## Workflow file

A JSON file in the project (strictly validated; unknown fields are refused):

```json
{
  "name": "Launch analysis",
  "environment": { "lean": { "toolchain": "leanprover/lean4:v4.31.0" }, "python": { "packages": ["numpy"] } },
  "steps": [
    { "id": "proof", "tool": "lean", "file": "proofs/Add.lean", "expect": { "noSorry": true, "axiomFree": ["add_comm_two"] } },
    { "id": "gc", "tool": "sequence", "operation": "gc-content", "input": "data/seq.fasta", "output": "out/gc.json",
      "expect": { "json": { "file": "out/gc.json", "fields": { "records.0.gc": { "equals": 0.5, "tolerance": 1e-9 } } } } },
    { "id": "stats", "tool": "python", "script": "analysis/stats.py", "inputs": ["data/measurements.csv"], "outputs": ["out/stats.json"],
      "expect": { "json": { "file": "out/stats.json", "fields": { "mean": { "equals": 4.2, "tolerance": 1e-9 } } } } },
    { "id": "refs", "tool": "literature", "bib": "refs.bib", "query": "protein structure", "output": "out/refs.json",
      "expect": { "includes": ["jumper2021"] } }
  ]
}
```

- Paths are project-relative POSIX paths (no `..`, not absolute). At most 32 steps; step ids are
  unique slugs. A step may read an earlier step's outputs by naming them as inputs.
- **Tools.** `lean` checks one file with the locked toolchain's own `lean` binary
  (`~/.elan/toolchains/<toolchain>/bin/lean`, never the `elan` proxy, so nothing is downloaded; a
  toolchain that is not installed is an error naming `elan toolchain install`). `python` runs
  `python3 -I <script>` (the interpreter on `PATH`, or `ORVLET_SCIENCE_PYTHON`).
  `sequence` runs a built-in operation on a FASTA file: `gc-content`, `reverse-complement`,
  `translate` (standard genetic code, frame 1) or `kmers` (`k` 1–12). `literature` searches the
  user's BibTeX file with the paper workspace's citation search (`@orvlet/shared/latex-paper-bibtex`).
- **Evaluation cases** (`expect`): `exitCode` (default 0); for `lean`, `noSorry` (Lean reports no
  declaration that uses `sorry`; Lean exits 0 for such a file, so the case is what catches it) and `axiomFree` (each named theorem's `#print axioms` lists only
  `propext`, `Classical.choice` and `Quot.sound`, never `sorryAx`); for any step, `json` (dotted field
  paths in a JSON output with `equals` and an optional `tolerance`, or `includes`) and `includes`
  (strings the step's main output must contain). Each case passes or fails with a reason.

## Lock

`lock` writes `<workflow>.lock.json` next to the workflow: the workflow's SHA-256, every declared input
file's SHA-256 (outputs of earlier steps excepted), the Lean toolchain and its `lean --version`, the
Python executable's `--version` and the installed version of each listed package
(`importlib.metadata`), and the Orvlet version. `run` refuses when the lock is missing, when the
workflow or any input changed (it names the file), or when the environment drifted (it names the tool
or package and both versions). The user re-locks deliberately.

## Run and artifacts

- Each run gets `.orvlet/science/runs/<UTC time>-<short id>/` in the project: a fresh `work/` folder that
  receives copies of only the declared inputs, step files and scripts, and `manifest.json`.
- Every external step runs in the command sandbox (`specs/command-sandbox.md`) with **network off**
  and writes only inside `work/` and a private temporary folder; the environment is fixed
  (`PYTHONHASHSEED=0`, `TZ=UTC`, `LC_ALL=C`, `SOURCE_DATE_EPOCH=0`, no user site packages). Without
  sandbox support nothing runs, as for `orvlet sandbox`. A step has a 10-minute limit; output is
  capped at 4 MiB.
- `manifest.json`: run id, workflow and lock SHA-256, the lock itself, and per step: tool, exit code,
  duration, SHA-256 of stdout (with the run folder path replaced by `<work>`) and of every declared
  output, and the evaluation cases with their results. The run's exit code is 0 only when every step
  succeeded and every case passed.

## Re-run verification

`verify <run-folder>` re-runs the recorded workflow in a new run folder against the same lock (refusing
on drift as `run` does) and compares every step's output and stdout hashes with the manifest. It
reports **reproduced** when all match, otherwise each differing step and file. The verification is
itself recorded (`verification.json` in the original run folder).

## Failure semantics

A missing tool, a missing toolchain, drift, a sandbox that is unavailable, a step that times out or a
failing case is reported in English with the file or tool it concerns; nothing is retried and nothing
is fetched.

## Verification

`apps/orvlet-cli/packages/cli/test/science-workflow.row1488.test.ts` runs real Lean (4.31.0) and
Python on this Mac: a workflow with a proof, a `sorry` proof caught by `noSorry`/`axiomFree`, a Python
statistics step, FASTA operations with known answers, a BibTeX search; lock drift (input edited, package
version changed) refused; a run's manifest; `verify` reproduces; a non-deterministic script is reported
as not reproduced; the sandbox blocks network for a step.
