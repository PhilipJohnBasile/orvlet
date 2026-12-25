# MLX custom Metal kernels

## Scope

This feature gives local developers a one-shot entry point to execute an inline Metal Shading
Language kernel as an MLX operation. It uses the pinned `mlx-swift` `MLXFast.metalKernel` API,
which builds the Metal function signature from named inputs and outputs and compiles the supplied
kernel body when the operation is evaluated.

The developer invokes `orvlet-engine metal-kernel` and provides one JSON request on standard input.
The request contains the kernel name, input and output names, MSL function body, typed input tensors,
template parameters, launch grid and thread group, and output shapes and dtypes. A successful call
evaluates the outputs and writes one JSON result to standard output. Request errors and runtime
diagnostics go to standard error, with a nonzero exit status on failure.

For example, this compiles an elementwise exponential kernel and returns the four evaluated values:

```sh
cat <<'JSON' | orvlet-engine metal-kernel
{
  "name": "elementwise_exp",
  "inputNames": ["input"],
  "outputNames": ["output"],
  "source": "uint elem = thread_position_in_grid.x; T value = input[elem]; output[elem] = metal::exp(value);",
  "template": [{"name": "T", "value": "float32"}],
  "inputs": [{"shape": [4], "dtype": "float32", "values": [0, 1, 2, 3]}],
  "grid": [4, 1, 1],
  "threadGroup": [4, 1, 1],
  "outputShapes": [[4]],
  "outputDTypes": ["float32"]
}
JSON
```

Tensor dtypes are `bool`, `uint8`, `uint16`, `uint32`, `int8`, `int16`, `int32`, `float16`,
`bfloat16`, and `float32`. Template values are booleans, signed 32-bit integers, or one of those
dtype names. Integer inputs use JSON integer values; floating inputs use finite JSON numbers.
Optional request fields are `header`, `ensureRowContiguous`, `atomicOutputs`, finite `initValue`,
`timeoutMilliseconds` (1 to 600000, default 30000) and `boundsChecking` (boolean, default false).

This is an explicit developer command. It does not alter loaded models, enable remote kernel upload,
persist source code, change model files, or silently select custom kernels for inference. Each
invocation owns only its request-local MLX arrays and compiled kernel handle; the process releases
them on exit. There is no cross-request compilation cache or performance promise.

## Ownership and validation

The one-shot Engine command owns decoding, validation, MLX array creation, compilation, invocation,
and output serialization for one request. It reuses MLX's existing execution path rather than
creating a second Metal device or compiler.

Before constructing MLX arrays, the command validates the JSON size, source and header byte limits,
Metal identifier syntax and uniqueness, input/output counts, tensor ranks and element counts,
supported MLX dtypes, finite numeric input values, template argument types, and positive launch
dimensions. Per-tensor and total element limits prevent an oversized JSON request from allocating
unbounded host or device memory. Output count must match the declared output names and dtypes.

The command runs MSL exactly as supplied by the local developer. It does not treat kernel source as
trusted model content and does not run it inside the persistent inference server. Invalid requests
fail before MLX allocation. A compilation or GPU execution failure is reported as a failed command;
the command never substitutes a built-in kernel or synthetic output. Kernel construction, invocation
and evaluation run inside MLX Swift's scoped `withError` handler, so a Metal compiler or dispatch
error exits with status 1, no standard output and a bounded diagnostic instead of terminating the
process through MLX's default fatal error handler. Execution is Apple Silicon
only and fails explicitly on other architectures.

## Isolation, diagnostics, bounds and cancellation

`metal-kernel` validates the request and then supervises one `metal-kernel-worker` child process of
the same executable. Only the worker creates MLX arrays, compiles MSL and touches the GPU. The worker
receives the already-validated request on stdin and a minimal environment (`PATH`, `TMPDIR`,
`MLX_ENABLE_TF32`); credentials, proxy settings and inference configuration are not passed. `HOME` is
deliberately absent: the patched MLX keys its persistent Metal pipeline archive
(`~/Library/Caches/com.orvlet.engine/.../metal-binary-archives`) on `HOME`, so a developer kernel is
never loaded from or written into the inference Engine's pipeline cache. The worker is an internal
contract, not a separate public command, and it repeats full validation.

- **Compile and launch diagnostics.** The worker evaluates the kernel inside a scoped MLX error
  handler. A Metal compiler error, including MLX's compiler log with line and column, becomes a
  `kernel_failed` diagnostic on stderr and status 1. No output buffer is read after a failure.
- **Execution faults.** MLX raises Metal command-buffer failures on a completion thread, where they
  end the worker. The supervisor forwards the worker's diagnostics (first 64 KiB) and reports the
  terminating signal with status 1. A worker that exits successfully must write exactly one JSON
  result line tagged `orvlet.metal-kernel`, at most 32 MiB; anything else is a failure.
- **Buffer bounds.** Request tensors, outputs, grid and thread group stay bounded before any
  allocation. Metal does not check device-memory indexing, so an incorrect kernel can read or write
  outside its buffers. `"boundsChecking": true` runs the worker with Metal API and shader
  validation (`MTL_DEBUG_LAYER=1`, `MTL_SHADER_VALIDATION=1`,
  `MTL_SHADER_VALIDATION_REPORT_TO_STDERR=1`, `MTL_SHADER_VALIDATION_ABORT_ON_FAULT=1`; see
  `man MetalValidation`). An invalid device or constant access is reported on stderr with the
  kernel function, byte offset, buffer length and GPU source line, and the worker aborts. Each such abort writes a local macOS crash report for the worker
  (`~/Library/Logs/DiagnosticReports/orvlet-engine-*.ips`, about 18 KB). Orvlet does not upload it;
  macOS diagnostics sharing applies only if the user has enabled it system-wide. Because
  the report can arrive after the worker printed its result, any `Invalid Metal usage` report makes
  the command fail without a result. Validation is slower and off by default. Without it, an
  out-of-bounds access is undefined: it may silently return values (observed: zeros), so results
  of an unchecked kernel are only as correct as its indexing. A faulting kernel can only affect its
  own short-lived worker process. The worker is stopped if its
  physical footprint exceeds 4 GiB.
- **Deadline and cancellation.** The supervisor stops the worker with SIGKILL when
  `timeoutMilliseconds` elapses (status 124) or when the supervisor receives SIGINT or SIGTERM
  (status 130), and reports which one happened. Terminating the worker process ends its Metal
  command queue; no other process, model or GPU context is affected.
- **No orphaned worker.** The worker never outlives its supervisor. It watches the supervisor's pid
  with a kqueue process source (`NOTE_EXIT`) and exits with status 130 as soon as the supervisor
  exits for any reason, including SIGKILL, which the supervisor cannot handle. It also arms its own
  deadline after validating the request, `timeoutMilliseconds` plus one second, and then exits with
  status 124 itself. The supervisor's deadline normally fires first; the worker's matters only when
  the supervisor cannot act. The supervisor reports a worker that stopped itself at its deadline as
  a timeout.

## Acceptance

Focused tests cover valid and invalid request parsing, bounds, dtype mapping, and result encoding.
On Apple Silicon, the packaged Engine command must compile and execute a small elementwise kernel,
return its evaluated values and shape, and reject malformed input with a nonzero result. This
runtime check is separate from source-level tests and does not establish kernel performance or
integration into model inference.

## Executable dispatch

`EngineMain.start` recognizes `metal-kernel` before the supervisor control channel and runs
`EngineCustomMetalKernelSupervisor` with stdin, a private descriptor for the original stdout and
stderr, with SIGINT and SIGTERM routed to its cancellation. The supervisor starts the internal
`metal-kernel-worker` command of the same executable, which runs `EngineCustomMetalKernel.run`
(see "Isolation, diagnostics, bounds and cancellation"). Only the documented JSON stdin request is accepted; additional command-line arguments
fail with a nonzero usage result before reading stdin or creating MLX arrays. Library stdout is
redirected to stderr, so it cannot become an extra JSON response. The process exits with the real
runner status, and never starts or changes the persistent inference Host. There is no additional
Metal compiler/backend, remote execution surface, settings mutation or memory-budget expansion.
The original element/source limits and Apple Silicon restriction remain the runner's authority.
Real built-command acceptance for compile, execution, diagnostics, bounds checking, deadline and
cancellation is recorded in
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1268/README.md`.

The one-shot command is selected before the global `--version` flag. Therefore a `--version`
argument after this command reaches its real command parser/argv guard; it cannot bypass validation
or return a successful version response. The existing ordinary global version and older command
dispatch behavior stays unchanged.

### Executed (2026-10-10)

- `CustomMetalKernelTests`: 15 of 15 passed (debug build, Apple M5 Max).
- Built debug `orvlet-engine metal-kernel`: valid float32 and int32 kernels returned correct values.
  A compile error, a malformed request, an out-of-bounds read under `boundsChecking`, a 1.5 s
  deadline (124) and SIGINT (130) each failed with the documented diagnostic and no result. No worker
  process remained, and a fresh `HOME` stayed empty.
- Verification (verifier-5, 2026-10-10) reran the receipt on a release build: all cases matched,
  plus SIGTERM, an out-of-bounds write, and a SIGKILL of only the supervisor. The last one found
  the orphaned-worker defect that the parent-exit watch and worker deadline now fix.
- Fix (2026-10-10): `CustomMetalKernelTests` kills the real supervisor with SIGKILL during an
  endless kernel and requires its worker to be gone within 2 s. It also runs the worker alone with
  a 300 ms deadline and requires it to stop itself with status 124.

### Not run

- The packaged `.app` binary; the release SwiftPM product was run by verification. An Electron/UI
  surface does not exist and is not part of this command.
- The 4 GiB worker footprint cap and the 32 MiB result cap are exercised only by unit tests with
  stand-in workers.

## App entry: Train → Custom Metal kernel (row 503)

Train (Settings → Model library → Train) shows a **Custom Metal kernel** group when the build
includes the Engine. It is the same one-shot command, not a second implementation.

- The group holds a JSON request editor (initially the elementwise-exponential example above), an
  approval checkbox, **Run kernel** and **Cancel**. The editor text is the request exactly as the
  command's stdin; Orvlet adds nothing to it and never saves the source.
- **Approval.** The request is sent only with `approved: true`, set by the checkbox
  "I reviewed this kernel source and approve running it on this Mac's GPU". The kernel is arbitrary
  Metal code written by the user; Main refuses a request without the literal approval, and the UI
  keeps **Run kernel** disabled until it is ticked, and un-ticks it after every run so each run needs
  its own approval.
- **Bounds.** Main accepts a request of at most 4 MiB of text before starting anything. Every other
  bound (source, header, tensor, grid, thread-group and total element limits, a deadline of
  `timeoutMilliseconds` up to 600000 ms and the worker's 4 GiB footprint stop) is enforced by the
  Engine command exactly as above; Main adds a hard cap of 11 minutes and shows at most 256 KiB of
  the result and 64 KiB of diagnostics.
- **Process.** Main spawns the packaged Engine executable as `metal-kernel` with a minimal
  environment (`PATH`, `TMPDIR`, no `HOME`, no credentials), writes the request to stdin, and keeps no
  other state. One kernel run at a time per app; it is refused while a training or export job runs.
- **Cancel.** `cancelMetalKernel` (from the window that started the run) sends SIGTERM to the
  command, which the supervisor turns into SIGKILL of its worker (status 130), as documented above.
  If the command has not exited five seconds later Main sends SIGKILL. Closing the app does the same.
- **Result.** The view shows a status (completed, failed, cancelled, timed out), the elapsed time, the
  Engine's JSON result (output tensors) and its diagnostics. A nonzero exit, a missing result line
  or a Metal compiler error is a failure shown with the Engine's own message; nothing is substituted.
- The entry makes no claim about kernel performance, does not install a kernel for inference, and
  does not upload the source.

### Executed / not run for the app entry
Recorded in
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row503/README.md`.
