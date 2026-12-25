# Core ML compute-plan profiler

The executable command dispatch reaches the existing Core ML profiler through `EngineMain.start`.
Native compilation, command execution and model acceptance remain separate qualification gates. The profiler is a local macOS command in the bundled `orvlet-engine` executable. It
profiles only a model the user names on disk; it is independent of the MLX/GGUF chat benchmark and
never downloads a model.

## Command and input

`orvlet-engine profile-coreml --model <local-model> --input <json> [--warmups N] [--runs N] [--output <new-file>]`

The model may be a compiled `.mlmodelc`, an `.mlmodel`, or an `.mlpackage`. Uncompiled inputs are
compiled into a temporary location for this invocation and removed when profiling finishes. The
input JSON provides values for every model input by exact feature name. Int64 and double values are
JSON numbers, string values are JSON strings, image values are absolute local file paths, and
multi-arrays are `{ "shape": [dimensions], "values": [numbers] }`. Multi-arrays support float16,
float32, double, int32, and int8; shapes must satisfy the model's declared shape and remain under
the implementation's element limit. Image files are read locally. Optional model inputs may be
omitted. Unknown names, missing required inputs, unsupported Core ML input types, and values that
do not satisfy the model description fail before prediction. Before Core ML opens the model, the command checks its
on-disk layout: a `.mlmodelc` must be a folder with a non-empty `coremldata.bin`, a `.mlpackage` a
folder with a non-empty `Manifest.json`, and a `.mlmodel` a single file. Anything else is refused as
`invalid_input`. A `.mlmodelc` whose `metadata.json` names `MLModelType_mlProgram`, or that carries
`weights/weight.bin`, must also have a non-empty `model.mil`. A `.mlpackage` manifest must be a JSON
object with a string `fileFormatVersion` and a `rootModelIdentifier` naming an `itemInfoEntries` item
whose relative `path` (no `..`) resolves to a non-empty file under `Data/`. These checks exist because
Core ML terminates the whole process instead of returning an error on each of those layouts (observed
on macOS 27.0.1): no `coremldata.bin` (uncaught C++ `ios_base::failure`, SIGABRT), an ML Program
without `model.mil` (SIGSEGV), and a manifest without `fileFormatVersion` (uncaught `nlohmann::json`
`out_of_range`, SIGABRT). A present but malformed `model.mil` still makes Core ML segfault; that cannot
be detected without parsing MIL, so the CLI reports the signal (see "Command-line entry").

## Model qualification

A model is profiled only as far as Core ML qualifies it, and every outcome stays in the receipt or
the exit status. Refused before profiling (exit 1, one-line reason on stderr, no receipt): an
extension other than `.mlmodel`/`.mlpackage`/`.mlmodelc`, an unreadable or malformed bundle, inputs
naming unknown features or values that do not fit the model description, and a model for which no
configuration could load a compute plan or complete a prediction (the message lists Core ML's error per
configuration). When at least one compute plan loads but no configuration completes a prediction, the
receipt is still written, because the plan needs no prediction: `prediction.status` is `unavailable`
with the reason, each configuration's `unavailableReason` carries Core ML's own error (for example an
input that must be IOSurface-backed), no latency is reported, a one-line notice goes to stderr, and the
command exits 0. Otherwise `prediction.status` is `measured`. A plan that fails to load records Core
ML's error in `planUnavailableReason`. Core ML messages are bounded to 600 characters and local model,
input and compilation paths in them are replaced with `<local path>`. Qualified per configuration: `status` (`complete`, `device_unavailable`,
`unavailable`, `prediction_failed`), `planStatus` (`available`/`unavailable`/`not_loaded`) and
`operationCoverage` (`complete`, `metadata_incomplete` when Core ML names no device for some operations
such as constants, `not_exposed`, `limit_reached`, `unavailable`).

The command validates iteration counts and input features, then loads and runs the model with four
Core ML configurations: CPU only, CPU+GPU, CPU+Neural Engine, and all available units. Each
configuration has an independently loaded model and compute plan. A bounded number of warm-up
predictions are excluded; the command measures each requested prediction using a monotonic clock
and reports median and p95 end-to-end prediction latency. It makes no claim about isolated
per-operation wall-clock latency.

For ML Program operations, each plan reports operation name/type, the devices Core ML says are
supported, its preferred device for that configuration, and `MLComputePlan`'s relative cost weight
when available. The weight is a fraction of relative estimated model workload, not a duration. For
Neural Network layers, report the device support/preference and leave cost absent when Core ML
exposes no cost value. Pipeline submodels retain their path in the operation identifier. Missing
plans, unsupported model structures, unavailable devices and missing operation metadata remain
explicit in the JSON receipt; they are never filled with a guessed device or timing.

## Run identity and residency summary

Every receipt is one captured run. It carries a fresh `runId` (UUID), the run's `startedAt` and
`finishedAt` times, and `model.digest`: the SHA-256 of the model as named on disk (for a bundle, the
sorted relative file paths, sizes and contents), so each operation's device assignment and cost is
tied to the exact model and run that produced it. Each configuration also reports `startedAt`,
`finishedAt`, the operation count and a `residency` summary computed from the same plan: for each
preferred device (`cpu`, `gpu`, `neuralEngine`, or `unreported` when Core ML gave none), the number
of operations and the sum of their relative cost weights. The summary is arithmetic over
`MLComputePlan` data, not a measurement; per-device time and power are not reported.

## Receipt, ownership, and privacy

The command writes one JSON receipt to stdout, or to a new `--output` file created with owner-only
permissions. It refuses to overwrite an existing file. The receipt includes the model format label,
the compute-unit configuration per run, load and prediction measurements, per-operation plan data,
and an explicit power/energy state of `unavailable`. It contains no input values, image contents,
model predictions, credentials, or input paths. It does not overwrite prior reports.

The receipt labels its own numbers in a top-level `labels` object, so a reader without this
specification cannot mistake an estimate for a measurement: `relativeCost` is an `estimate:`
(MLComputePlan's relative workload weight, not a duration), `residency` is `derived:` (arithmetic
over that plan), and `modelLoadMilliseconds` and `predictionMilliseconds` are `measured:` wall-clock
values for the whole model under one compute-unit configuration. A `comparison` label states that
estimated residency and measured latency are reported side by side and never reconciled: when a plan
places most estimated cost on the Neural Engine but that configuration measures slower than another,
both values stay as observed. Each configuration also reports `minPredictionMilliseconds` and
`maxPredictionMilliseconds` beside the median, p95 and every raw sample.

Power draw is not feasible: per-device or per-model power on macOS needs the private IOReport
interface or root `powermetrics`, and `MLComputePlan` reports none. The receipt states this; it never
derives power from thermal state, model size, elapsed time or CPU utilization.

## Command-line entry

`orvlet engine profile-coreml [--engine PATH] <profiler options>` in the Orvlet CLI finds the engine
executable the same way `orvlet engine up` does (the `--engine` option, `$ORVLET_ENGINE_EXECUTABLE`,
then the installed app's bundled engine) and runs its `profile-coreml` command with the remaining
options unchanged, passing its standard output, standard error and exit status through. It starts no
daemon and needs no running engine. When the engine process ends on a signal instead of an exit status, the CLI
writes `The Orvlet Engine <command> process ended on <SIGNAL> without a result; the model or input
was not qualified.` and exits 1, unless the user stopped it. Core ML terminates the process with
SIGSEGV on a compiled bundle whose `coremldata.bin` is valid but whose `model.mil` is malformed
(observed on macOS 27.0.1); no in-process check can catch that, so it is reported rather than hidden.

The profiler process owns only its temporary compilation output and one invocation's results. There
is no background job, persistence store, network request, telemetry, settings migration, or change to
the running MLX/GGUF inference engine. MLComputePlan and Xcode's Core ML performance report do not expose
power consumption; this feature must not label thermal state, model size, elapsed time, or CPU utilization
as power draw. Model-wide latency is not assigned to individual layers.

Apple documents `MLComputePlan`'s device mapping and relative cost in
[MLComputePlan](https://developer.apple.com/documentation/coreml/mlcomputeplan-1w21n), and
distinguishes that estimate from measured prediction time in [Analyzing a Core ML model's
performance in Xcode](https://developer.apple.com/documentation/coreml/analyzing-a-core-ml-model-s-performance-in-xcode).

## Verification boundary

Tests cover option/input validation, report encoding, aggregation and operation attribution. A real
Core ML model on Apple hardware is required to verify Neural Engine availability, per-operation
placement and measured configuration comparisons. Source tests and a successful build alone do not
establish that a particular model runs on the Neural Engine.

## Executable dispatch

`EngineMain.start` recognizes `profile-coreml` before starting the long-lived control channel. It
passes the remaining arguments unchanged to `EngineCoreMLProfileCommand.run`, parks only this
one-shot invocation until the async command completes, and exits with that command's status. A
private duplicate of the original stdout carries the receipt; library output is redirected to stderr
using the same descriptor pattern as the existing benchmark and quantization commands. It does not
start the inference Host, HTTP server, LAN listener or settings owner, and does not wait for a
supervisor hello. `profile-coreml --help` reaches the existing command's help path without a model.
No new compiler, Core ML package, download or memory-budget expansion is introduced. Core ML owns
its opaque model/compilation allocations; model-specific peak-memory qualification is still required
and is not inferred from the command's bounded input and iteration counts.

The one-shot command is selected before the global `--version` flag. Therefore a `--version`
argument after this command reaches its real command parser/argv guard; it cannot bypass validation
or return a successful version response. The existing ordinary global version and older command
dispatch behavior stays unchanged.

## Real-path record (row 1184, 2026-10-10)

Executed: CoreMLProfilerTests 10/10 plus the real-model test on silero-vad; CLI `engine-tools` 5/5,
typecheck and lint; the built CLI profiling five real ML Program models (FluidAudio silero-vad,
parakeet Encoder/Decoder/Joint/Preprocessor) under all four configurations, and eleven qualification
cases. On the parakeet Encoder, CPU+ANE places 1381 of 1385 costed operations on the Neural Engine,
yet measures 25.8 ms median against 13.4 ms on CPU+GPU; both values are reported unreconciled.
Not run: a NeuralNetwork-format model (none on disk), the release-bundled engine, repository-wide
gates. Receipt: `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1184/`.
Follow-up (verifier-3 findings): CoreMLProfilerTests 13/13; the built CLI refuses an ML Program
`.mlmodelc` without `model.mil` and a manifest without `fileFormatVersion` with no new crash report;
Apple's visualgrounding model reports Core ML's plan and prediction errors per configuration. Not run
with a real model: the plan-loads-but-no-prediction receipt branch.
