# Orvlet Engine: power modes, bandwidth estimate and GPU trace capture

Ledger rows 1217 (power-aware engine modes), 522 (quiet mode, delivered by 1217's Quiet policy),
1110 and 1228 (effective weight-bandwidth estimate) and 1346 (Metal GPU trace capture). Everything
here is local: public macOS APIs, no private counters, no privileged helper and no network.

## Power modes (rows 1217 and 522)

Setting: Settings → Local models → Orvlet Engine → **Power mode**, one of **Performance**,
**Balanced** (default) and **Quiet** (`orvletEnginePowerMode`; the engine option `powerMode`,
sent in `hello` and `configure`). A missing or unknown stored value reads as Balanced. The existing
settings hook persists the mode; Main reconfigures only its current engine generation. The Engine
monitor validates the policy payload and renders the measured duty cycle and reason codes.
Changing the setting while stopped does not start a process.

### What the engine observes (`ResourceMonitor.swift`, `EnginePower.swift`)

- Thermal state: `ProcessInfo.thermalState` (nominal, fair, serious, critical), updated on
  `ProcessInfo.thermalStateDidChangeNotification`.
- Low Power Mode: `ProcessInfo.isLowPowerModeEnabled`, updated on
  `NSProcessInfoPowerStateDidChange`.
- Power source: IOKit's public power-source API (`IOPSCopyPowerSourcesInfo` and
  `IOPSGetProvidingPowerSourceType`): `ac`, `battery`, or `unknown` when macOS reports neither (a
  desktop Mac without a battery reports `ac`). It is read at start, on the notifications above and
  every 30 s on the monitor's queue; nothing else polls.
- Battery discharge rate (row 1217): the `AppleSmartBattery` IOKit registry service's `Amperage`
  (mA, negative while discharging) times its `Voltage` (mV), read with the power source. It is
  reported as `batteryDischargeWatts`, rounded down to 5 W steps so the 30 s reading does not report
  every small fluctuation as a change, and omitted when there is no battery, it is charging or idle,
  or macOS reports neither key. A Mac on AC can still discharge when the load exceeds the adapter;
  that drain counts. The reader is injectable (`EnginePowerConditions.read(discharge:)`).

### Policy (pure: `EnginePowerPolicy.resolve`)

| Mode | Conditions | Decode duty cycle | Background jobs |
| --- | --- | --- | --- |
| Performance | any | 100 % | run |
| Balanced | nominal or fair, on AC, Low Power Mode off | 100 % | run |
| Balanced | on battery | 100 % | paused |
| Balanced | Low Power Mode, or thermal serious | 75 % | paused |
| Balanced | thermal critical | 50 % | paused |
| Quiet | nominal or fair | 50 % | paused |
| Quiet | thermal serious or critical | 33 % | paused |

Decode slot limit (row 1217): batched models (loaded with `parallel` above 1) admit at most this
many requests to decode together. The lowest limit of the rows that apply wins; no row means no limit.

| Mode | Condition | Decode slots |
| --- | --- | --- |
| Performance | any | no limit |
| Balanced | battery discharging at 25 W or more (`battery-drain`) | 2 |
| Balanced | battery discharging at 45 W or more | 1 |
| Balanced | thermal serious | 2 |
| Balanced | Low Power Mode, or thermal critical | 1 |
| Quiet | any | 1 |

A battery drain at or above 25 W also pauses background jobs in Balanced.

When several rows apply, the lowest duty cycle wins. The resolved policy names its reasons
(`thermal-serious`, `thermal-critical`, `low-power-mode`, `battery`, `battery-drain`, `quiet`), so the Engine page
says why work is slower. Performance never throttles: macOS's own thermal management still applies.

### Throttling decode (duty cycle)

- A duty cycle below 100 % is enforced per sampling step on every generation path (MLX, MLX with a
  draft model, GGUF): after a step that took `t` of work the engine waits `t × (1 − d) ÷ d`, at most
  1 s, before the next step. The wait never holds a lock the control channel needs; cancelling the
  request ends the wait at the next step.
- The policy is read at every step, so a change (a cooler Mac, the charger plugged in) applies to a
  running request within one token.
- GGUF synchronizes the active llama context before measuring a throttled step. Metal decode is
  asynchronous; CPU enqueue time alone understates GPU work. Performance mode adds no pacing
  synchronization.
- Sleep overshoot is repaid. macOS timer slack makes short sleeps run long: on an M5 Max, 3.4 ms
  waits for a 1B GGUF model slept 4.2 ms on average, so the realized busy share was about 45 %
  instead of 50 %. Both pacers (MLX `EngineDutyPacer`, GGUF `lab_gguf_rules`) measure each sleep
  and subtract the excess, capped at 1 s, from the following waits. Measured busy time ÷ (busy +
  slept) then stays at the duty cycle. GGUF exposes the totals for diagnostics and tests
  (`lab_gguf_duty_stats`).
- The duty cycle bounds the busy share, not the token rate. A throttled step takes longer than an
  unthrottled one: the GPU idles between steps and clocks down, and GGUF adds a synchronization
  point. Measured on that machine, a 1B GGUF model's synchronized step was 3.0–3.4 ms against
  2.5 ms unthrottled. Quiet therefore yields roughly 0.37–0.45 of the Performance rate rather
  than 0.5, and that slower step is the intended power and heat saving. The real-model test
  checks the realized busy share (0.5 ± 0.05 on GGUF, from the native counters). It requires the
  Quiet rate to stay below 0.7 × Performance and, as a regression floor, above 0.3 × Performance.
  Before overshoot repayment, GGUF ran at 0.295–0.34, below that floor.
- Prompt processing (prefill) is not throttled: it is short and bounded by the prompt.
- There is no fan control. macOS has no public API that sets fan speed, and writing SMC keys needs a
  privileged helper; Orvlet does neither. Quiet mode lowers heat, and so fan noise, only by doing
  less work per second (row 522).

### Limiting batched decode (decode slots, row 1217)

- The limit applies at admission. The MLX decode batch driver and the GGUF batching loop read it
  before admitting each waiting request (`EnginePower.decodeSlotLimit`, and for GGUF
  `lab_gguf_slot_limit_source`); a request beyond the limit waits in the existing queue (`waiting`
  in the batching status) and starts when a running one finishes. Nothing is dropped or refused.
- Running requests are never stopped, and GGUF paged-out requests are paged back in, when the limit
  drops: it holds back new work, so a lower limit takes effect as running requests finish. A raised
  or cleared limit applies at the next admission.
- A single-slot model is unaffected; the limit never goes below one slot.
- The loaded slots, their memory and the KV pool stay as loaded: the limit reduces how many rows run
  in each batched forward, not what is reserved.

### Pausing background jobs

- The engine reports the resolved policy; Main acts on `backgroundPaused`:
  - **Train add-on**: a running fine-tune is paused through its normal Pause (the worker checkpoints)
    and resumed when `backgroundPaused` clears. Only jobs Main paused for power are resumed; a job
    the user paused stays paused. The Train tab's job row says "Paused for power (<reasons>)".
  - The engine has no background warm-up or indexing work of its own today; any engine-side
    background job added later must check `EnginePower.shared.backgroundPaused` before it starts.
  - Main forwards its validated observation to each Local Host, including a snapshot on startup
    and a clear when the Engine stops. The Host defers automatic knowledge watch refreshes in its
    existing queue and resumes catch-up on clear; manual indexing remains foreground work.
  - The Local Host refuses new background evaluation runs while paused and suspends its active
    evaluation process groups. It resumes only groups it suspended, including before cancellation.
    See `orvlet-engine-power-background-workers-v153-row-1217.md` for delivery and lifecycle rules.
- Nothing is paused while Main has not heard a power event (the engine is not running).
- Saving Performance while the engine is stopped, unavailable or failed clears a stale training
  pause observation and resumes only jobs Main paused for power. Explicit user pauses remain in
  place. This is a saved-policy decision, not a fabricated native power or thermal observation.
  A running or starting engine remains authoritative until its own policy update arrives.
- The monitor labels observed policy separately from the saved mode, shows a pending mode when
  they differ, and hides old native observations while the engine is stopped.

### Reporting

- Control request `power` (no params) returns
  `{mode, dutyCycle, backgroundPaused, decodeSlotLimit?, reasons, conditions: {thermalState, lowPowerMode, powerSource, batteryDischargeWatts?}}`;
  the optional fields are omitted when there is no limit or no discharge reading.
- Control event `power` with the same object: once after `ready` and on every change of the
  resolved policy or of the observed conditions.
- `monitor` and `GET /orvlet/metrics` include `power`. The log records `power.changed` with the mode,
  duty cycle, whether background jobs are paused, the reasons, the decode slot limit and the
  discharge rate (`none` when absent).
- The Engine page shows the mode and what it is doing now, for example "Balanced · decode at 75 %
  (Low Power Mode) · background jobs paused (on battery)", or "Balanced · not throttling". A decode
  slot limit adds "batched decode limited to N requests at a time", and a discharge reading adds
  "battery discharging at about N W".

## Effective weight-bandwidth estimate (rows 1110 and 1228)

- While a request generates, the Engine page shows "about X GB/s effective (estimate)" with its
  formula, inputs, unit and sampling window, the chip's published peak and the estimated share of
  that peak. When nothing generates, the live estimate is shown as unavailable and the last
  generation request's figure is shown underneath, labelled as such. The full contract is in
  `orvlet-engine-effective-bandwidth-v153-row-1110.md`.
- Formula (`EngineBandwidthEstimate.swift`): active weight bytes per token × measured decode tokens
  per second. For a dense model every weight is read for each token, so the active weight bytes are
  the loaded model's weight bytes. For a mixture-of-experts model (an MLX `config.json` with more
  than one expert, or a GGUF with `<arch>.expert_count` > 1) the engine does not know which experts
  a token used, so the figure is not shown ("not estimated for mixture-of-experts models").
- It ignores key/value-cache reads, activations and anything other than weights, and it reads no
  hardware counter; the label always says "estimate".
- The chip name is `sysctl machdep.cpu.brand_string`; the GPU core count is the `gpu-core-count`
  property of the `AGXAccelerator` IORegistry entry (best effort). The published peak comes from the
  table in `orvlet-engine-published-memory-bandwidths-v153-row-1228.md` (Apple's technical
  specifications). Where the GPU core count selects one of a chip's published configurations, that
  figure is shown; otherwise the chip's full range. Any chip not listed shows "peak unknown"; the
  table is never guessed or extrapolated.
- **Measure reference read** runs a controlled Metal read workload in an exclusive engine turn and
  reports its achieved throughput (bytes ÷ GPU time), so the estimate can be compared with something
  measured on the same Mac. It is never called a hardware or DRAM bandwidth.
- `monitor` and `GET /orvlet/metrics` include `bandwidth: {chip, gpuCores | null, peakGBps: {low,
  high} | null, peakBasis: "chip" | "configuration" | "range" | null, activeWeightBytes | null,
  basis: "dense" | "mixture-of-experts" | "no-model", tokensPerSecond | null, live, effectiveGBps |
  null, peakShare: {low, high} | null, window: {kind, decodeTokens, decodeSeconds} | null,
  reference: {measuredAt, method, bufferBytes, runs, medianGBps, bestGBps, medianGpuSeconds, device} |
  null, gpuCounterSets: [string]}`.

## Metal GPU trace capture (row 1346)

A developer-only tool, off by default, on Settings → Model library → Engine → **Metal GPU capture**
(next to the monitor whose state it reads) and in **Developer tools**, above the per-request latency
waterfall (`specs/request-timing.md`, "Developer tools pane"), where the captured request's
waterfall row shows its trace.

- **Allow GPU capture** (`orvletEngineGpuCapture`, default off) and **Trace folder**
  (`orvletEngineGpuCaptureDirectory`, an absolute path chosen with the folder picker; there is no
  default location).
- With the switch on, Main starts the engine with `MTL_CAPTURE_ENABLED=1` (Metal's switch for
  programmatic capture), and starts it directly rather than through a provider host keeper, so a
  kept engine never inherits the switch. The switch takes effect the next time the engine starts;
  the card says so and shows whether the running engine allows capture. With the switch off the
  variable is never set.
- The engine allows capture only when it was started with the variable and Metal reports that it
  can write a GPU trace document (`MTLCaptureManager.supportsDestination(.gpuTraceDocument)`).
  `ready` lists `gpu-capture` only then, and the monitor's `gpuCapture.available` says the same.
  Otherwise the card says capture is unsupported and why (switch off, engine started before the
  switch, or Metal refused).
- **Capture next request** sends the control request `gpuCapture {directory}`. The engine refuses it
  (`unavailable_capability`) when capture is unavailable, refuses a directory that is not an existing
  absolute folder (`invalid_input`), and refuses while a GGUF model is the loaded model
  (`gpuCapture.modelSupported` is false). Otherwise it arms one capture: the next request that runs a
  model is recorded from its turn until it finishes with MLX Swift's
  `GPU.startCapture(url:)`/`GPU.stopCapture` (Metal's `MTLCaptureManager` on MLX's device) into
  `<folder>/orvlet-engine-<yyyyMMdd-HHmmss>.gputrace`. An existing file is never overwritten.
  Exactly one request is captured; the capture then disarms.
- Native text cross-encoders use that same request meter after admission to the
  shared Host model turn. It surrounds checkpoint loading and scoring, and ends
  on success, refusal or cancellation. Their scores are not chat completions or
  generated-token metrics. No new capture owner, request ID or queue is introduced.
- The trace is tied to its request. The request's meter carries the same id as its request record,
  so the outcome's `requestId` matches that request's row in Recent requests, which shows a trace
  marker. Every OpenAI-compatible reply (JSON or streamed) also carries `X-Request-Id: <that id>`;
  the agent keeps it as the request's `providerRequestId`, so the Developer tools waterfall row of
  the captured agent request shows the trace too (an exact match, never by time).
- **Cancel capture** sends `gpuCaptureCancel`. An armed capture that has not started is disarmed. A
  running capture is marked cancelled; its request's end stops it and removes its partial trace, and
  the cancelled outcome is reported then, so Metal's capture layer is never stopped from the control
  thread while the request may still commit GPU work. A second cancel while one is pending reports
  nothing to cancel.
- **One capture per engine run.** Metal's capture layer crashes the process (`EXC_BAD_ACCESS` in
  GPUToolsCapture's residency-set tracker during `MTLCommandBuffer.commit`) on the first commit of a
  second capture in the same process, because MLX's wired residency set has changed since the first
  one (row 1346 receipt: two plain captures in one engine crash on the second; a single capture, also
  a cancelled one, does not). Once a capture has started, `gpuCapture` is refused
  (`unavailable_capability`: the run "already started a GPU capture (kept or cancelled)"; "stop and
  start the Orvlet Engine to capture again") and the monitor reports `gpuCapture.restartRequired:
  true`; the card says the same. Arming and cancelling before a request ran does not count, and a
  GGUF request admitted while armed is refused before Metal starts anything (the request meter
  passes the loaded model's format), so it does not count either. Only a capture that did start and
  was then stopped for llama.cpp (a model switch inside one request) still needs a restart, and its
  error says so. A request that fails or is
  cancelled ends its capture when it ends; that trace is kept, and its Recent requests row shows the
  request's outcome.
- **Stopping never holds the model host.** A request's end only hands its capture to the capture's
  own serial queue, where `GPU.stopCapture` writes the trace (seconds for the 1.1 GB trace of a 1B
  model) and the outcome is reported. Until then the monitor keeps `capturingRequestId` set, so the
  card says the trace is being written, and `gpuCaptureCancel` has nothing left to cancel. Stopping on
  the request's end used to run on the model host's actor: with a 1–1.7B model the stop held the
  actor past Main's 5 s monitor timeout, the Engine page stopped polling after that failed read, and
  the card showed "Capturing request …" forever with a complete trace on disk (row 1346 fourth pass,
  API-key requests on the Engine page).
- **Watchdog.** While a capture records, a timer on the capture queue checks it every 2 s. If the
  captured request's meter no longer exists (its record is done) without its end having been
  reported, or the capture has run for 15 minutes, the watchdog stops Metal's capture, removes the
  partial trace and reports why ("…ended without reporting its end…", "…did not finish within 15
  minutes…"; a cancelled capture reports its cancellation). The time limit stops Metal while the
  request may still run; the receipt's isolation runs showed that stopping from another thread is not
  what crashed the engine (only a second capture in one process does).
- Errors stop the capture and are reported: a folder with less than 16 GB free, Metal refusing to
  start or stop, no trace written, or a GGUF request (a llama.cpp trace of one request can reach tens
  of gigabytes; its file is removed).
- Control event `gpuCapture {requestId?, path?, error?, startedAt?, finishedAt?, bytes?}` reports each
  outcome; the engine also keeps the last one for `monitor` (`gpuCapture: {available, armed,
  capturingRequestId, modelSupported, last}`). The card shows the path, its size and the request,
  with **Reveal in Finder**, which selects the `.gputrace` bundle in Finder (`open -R`; plain `open` would
  launch it in Xcode). Open in file manager reveals only files and real package bundles (a known
  package extension such as `.app` or `.gputrace`, or a folder with `Contents/Info.plist`); an
  ordinary folder opens, even with a dot in its name (`my.project`, `~/.orvlet`). The trace is opened in Xcode by the user, whose GPU debugger replays it
  with shader timelines and performance counters; Orvlet itself does not read it.
- Privacy: a GPU trace holds copies of the buffers the GPU used, including model weights and the
  request's token ids and activations. It stays in the folder the user chose; Orvlet never reads,
  uploads or attaches it. The card says this next to the switch.
- Capturing is slow and writes large files.

## Verification

- `EnginePowerTests`: the policy table, the duty-cycle pacer's waits with an injected clock, the
  power-source reader returning a value, the monitor snapshot and metrics JSON carrying `power` and
  `bandwidth`, the chip table (listed chips, ranges, an unknown chip), and the `power` and
  `gpuCapture` control requests.
- `EngineGovernorPowerSlotTests` (in `EngineGovernorTests.swift`, row 1217): injected thermal, Low
  Power Mode, power-source and discharge conditions set the slot limit; admitted slots never drop
  below one or exceed the loaded slots; the MLX driver's admission count; the live limit and its JSON
  report change with recorded conditions; the injectable discharge reader and IOKit value parsing;
  the GGUF loop reads the same limit.
- `EnginePowerSlotLimitRow1217ModelTests` (real models when `ORVLET_ENGINE_TEST_MODEL_HOME` holds
  Qwen3-0.6B-4bit and Llama-3.2-1B-Instruct GGUF): with an injected 50 W drain, three concurrent
  requests to a three-slot model run one at a time and all complete; without it they decode
  together. A real unplugged or thermally loaded run is an owner check.
- `EnginePowerModelTests` (real model when `ORVLET_ENGINE_TEST_MODEL_HOME` holds it): Quiet mode
  lowers the measured decode rate of the same greedy request on MLX and GGUF, and the text is
  unchanged; GPU capture writes a `.gputrace` bundle for one MLX request and refuses the GGUF one
  when the test process has `MTL_CAPTURE_ENABLED=1`.
- `EngineBandwidthRowsTests` and `EngineGPUCaptureRowTests`: configuration peaks, share, window,
  the reference workload on the real GPU, counter-set enumeration, capture status, cancellation and
  request association.
- `tests/orvlet-engine-power.test.ts`: options and settings schemas, the power event schema, the
  Engine page labels, and Main's power pause and resume of a training job.
- `tests/orvlet-engine-gpu-capture.test.ts` and the UI card tests: the capture switch sets the launch
  variable only when on, a kept engine is never started with it, the request/result schemas, and the
  card's unsupported, armed, capturing, finished and failed states.

## Per-model GPU power cap (row 2452)

- A load option `powerLimitWatts` (2–1000 W) stores a cap in the model's `NativeLoadProfile` and in
  its Engine preset. `EngineGPUPowerLimit` writes the AGX accelerator's `AbsoluteTarget`
  (milliwatts) through `IORegistryEntrySetCFProperties` with `SetMaxGPUAbsolutePower: true`, and
  writes `-1000` to remove it. No root helper and no kernel extension are involved; a Mac whose
  driver refuses the property keeps serving without a cap.
- The cap is request-scoped: `EngineModelHost.complete`/`stream` take it when the request is
  admitted and release it when the last capped request ends. The release waits 15 s (a release
  timer is cancelled when another capped model starts). The lowest cap among active capped models
  wins while more than one is loaded.
- Benchmarks are exempt: `EngineBenchmark.run` and `EngineQualitySuite.run` mark a benchmark,
  remove the cap immediately and refuse every cap inside their requests. The next ordinary request
  applies the model's cap again.
- While decoding, `EngineGPUPowerSampler` reads the registry's `FilteredGPUPower` (milliwatts) a few
  times a second between the first and last generated token. The request summary reports
  `gpuPowerLimitWatts`, `gpuPowerWatts` and `energyPerTokenMillijoules` (the mean GPU power over
  the decode interval times its seconds, divided by its output tokens). Model library → Engine →
  Recent requests shows them beside the decode rate, so two limits can be compared. The figure is
  GPU-filter power, not CPU + GPU energy.
- Engine status reports the loaded model's `powerLimitWatts`; Settings → Local models → Presets and
  the one-off Load options expose the field.
