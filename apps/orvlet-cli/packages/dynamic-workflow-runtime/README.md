# @orvlet/dynamic-workflow-runtime

The execution harness runs a workflow script in a controlled child process and bridges its `__host.*` calls over NDJSON to the pure `@orvlet/dynamic-workflow` engine.

## Dependency boundary

Depend only on the workspace `@orvlet/dynamic-workflow` package and Node builtins. Do not import `@orvlet/core`, `@orvlet/contracts`, `@orvlet/bootstrap` or `@orvlet/adapters`. The sandbox-to-engine pipeline must remain independently executable without application services.

## Usage

```ts
import { runWorkflowScript } from "@orvlet/dynamic-workflow-runtime";

const settlement = await runWorkflowScript({
  scriptText, // Alternatively: lowered async-function body.
  caps: { maxConcurrency: 16 },
  askSpecs, // Site IDs found in generated schema records are typed.
  validate, // Engine validation adapted to ValidateFn.
  makeDriver: (sink) => driver, // Driver owns journal/emission; sink reports to the caller.
  signal, // Optional AbortSignal.
  timeoutMs, // Optional wall-clock timeout.
});
// Settlement: completed with artifact, failed with error, or cancelled.
```

## Architecture

The parent lowers the script, creates the workflow engine and driver, bridges host calls and manages process startup, termination, timeout and cancellation. The child executes in a `vm.createContext` context exposing ECMAScript intrinsics and `__host`. Actor creation returns a local handle synchronously; ask/worldRead operations request work from the parent. Arguments are frozen when crossing the spawn boundary. Runtime calls to `Date.now` and `Math.random` are prohibited by the harness policy.

A VM context alone is not a claim of an operating-system security boundary. Tool execution retains the application's permission and process-isolation requirements.

## NDJSON protocol

`src/protocol.ts` is authoritative. Child-to-parent messages are `create-actor` (fire-and-forget), `request` (ask/world-read), `event` (log) and `complete`. Parent-to-child replies use `response`.

## Build order

Tests and typechecking resolve the engine through its built distribution. The `pretest` and `pretypecheck` scripts first build `@orvlet/dynamic-workflow`. Run this package's declared test command from a fresh checkout rather than relying on stale distribution files.

## Failure ownership

The engine owns settlement. Script exceptions, process crashes, timeouts and corrupt protocols call `engine.fail(error)`: the run settles as failed, in-flight asks are cancelled through the driver, and the journal records the failed status and failure payload. The journal and caller must observe the same outcome.

An abort signal is cancellation, calling `engine.cancel()` and producing a resumable cancelled settlement. The harness's first-wins finalizer only cleans timers, stdin and the child process; it does not invent a separate settlement.
