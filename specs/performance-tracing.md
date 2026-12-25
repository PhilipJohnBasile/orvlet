# Local performance traces

Settings → Diagnostics → **Performance trace** records Electron/Chromium timing events for all
Orvlet processes. The user starts recording, reproduces the slow action, then chooses **Stop
recording** and **Save trace…**. Nothing starts automatically, is uploaded, or is sent to a
model. The UI explains that traces can include URLs, file paths and function names and stay on this computer.

## Ownership and contract

Main owns one `PerformanceTraceController` for the application, backed by Electron's
`contentTracing` API. Renderer settings read its revisioned snapshot through `IPlatformService`
and send validated `start`, `stop`, or `save` commands over the existing trusted-renderer IPC
gate. There is no Local Host or task state, provider dependency, workspace routing, or remote
delivery. Any local app window can stop the single app-wide recording. Every change is broadcast
to app windows; a stale initial read cannot overwrite a newer event revision.

The phases are **idle**, **starting**, **recording**, **stopping**, **ready**, **saving**, and
**stop-failed**, and **file-failed**. The snapshot includes its revision, start time, local recovery folder, current
trace path and size once finalized, last chosen export path, and a readable error when relevant.
Only Main advances phases. The settings UI keeps a projection and request-pending state only.

## Recording, cancellation and failure

- Start is accepted when idle or after a confirmed stop with an unusable file (file-failed).
  A duplicate start never restarts or overwrites a recording.
  Main creates a unique destination in `<Electron userData>/performance-traces` and starts a
  continuous ring buffer capped at 32 MiB. Categories cover Electron, rendering, scheduling,
  JavaScript and GPU timing. Screenshots and heap dumps are not requested. Chromium argument
  filtering is not enabled: on the pinned Electron 41.0.3 runtime, a minimal trace with
  `enable_argument_filter: true` reproducibly traps in `stopRecording`, while the same trace
  without that option saves successfully. Local output is not claimed to be redacted; it can
  contain URLs, paths and function names.
- A failed start returns to idle with an error. Stop flushes the recording into its unique local
  file and checks that a nonempty file exists before advertising it as ready. Duplicate stop
  requests while stopping share the same operation. A native stop failure enters stop-failed:
  the UI says the recording state is unknown and offers **Retry stop**; it never claims that
  recording has stopped or allows a new recording on that uncertainty.
- If native stop succeeds but the resulting file is empty or unreadable, the phase is file-failed:
  recording is stopped, the error and recovery path remain visible, and a new recording is allowed.
- Save is available for a finalized trace. Main opens a native JSON save dialog and copies the
  recovery file to the user-selected path. Cancellation keeps the ready trace available. A dialog
  or copy failure also keeps it ready, displays the error, and allows another save attempt.
  Repeated save while a dialog or copy is pending shares the operation. A successful export
  returns to idle and reports its path. The original recovery file remains available.
- **Open trace folder** reveals the local recovery folder. No trace file is automatically
  deleted. This also gives access to traces from previous runs without requiring a persistent
  in-memory recording state or altering task data.
- During app shutdown Main admits no further starts, waits for an in-flight start, and joins or
  starts a stop into the recovery folder. It does not open a save dialog. Failure is logged
  locally; finalization has a five-second shutdown budget, after which the existing app shutdown
  continues without claiming trace completion. A ready trace is already preserved locally.
  A restart begins idle; it never resumes recording automatically.

## Verification

`tests/performance-trace-controller.test.ts` exercises duplicate start/stop/save handling, startup and stop errors, save
cancellation/failure/retry and shutdown finalization. `packages/ui/test/performanceTraceModel.test.ts`
checks stale state ordering and truthful error labels. `node scripts/verify-performance-trace.mjs`
runs a real isolated Electron smoke: it starts tracing, generates renderer work, stops it, parses the saved JSON and
requires nonempty `traceEvents`. It exercises the same controller and native adapter used by Main.
Packaged Settings navigation and native save-dialog clicks are a distinct live UI acceptance gate.

## Startup chunk budget (row 1618)

Every renderer window (main, quick entry, resource manager, companion pet) parses the same
eager chunks at launch. Large surfaces that are not visible at launch load on first use with
`React.lazy`: Settings (`packages/ui/src/LazySettingsPage.tsx`), the file editor and the
Office/PDF/PPTX previews. Measure a change with `scripts/measure-release-startup.mjs` against a
packaged build (see specs/orvlet-release-qualification.md), not a development server.

## Native macOS shell signposts (`OrvletMac`, MAC-12)

`OrvletMac` emits local-only `os.OSSignposter` intervals and events from
`apps/orvlet-mac/Sources/OrvletMacCore/OrvletSignposts.swift` under subsystem
`"tools.orvlet.native-mac"` and category `"lifecycle"` so Instruments (os_signpost / Points of
Interest) can measure native shell latency without uploading or persisting trace data.

- **Tracked lifecycle intervals and events:** `appLaunch` (app launch through first WebView commit),
  `hostStart` (Local Host spawn through readiness or failure), `hostReady` (loopback readiness
  signal received), `firstWebViewCommit` (initial navigation load through first committed frame),
  `panelPresent` (native open/save/Quick Look/share/print/Touch ID panel presentation), and
  `hostRecovery` (manual host retry or single automatic WebKit content-process recovery).
- **Privacy invariant:** Signpost payloads accept only fixed enum tokens, integer attempt counters,
  and completion booleans. File paths, URLs, prompts, task titles, and user identifiers never enter
  signpost metadata.
