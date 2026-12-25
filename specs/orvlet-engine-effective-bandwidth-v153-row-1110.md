# Orvlet Engine effective weight bandwidth estimate

This is the row 1110 integration contract for the weight estimate described in
[`orvlet-engine-power-and-diagnostics.md`](orvlet-engine-power-and-diagnostics.md#effective-weight-bandwidth-estimate-rows-1110-and-1228).
Row 1228's estimated share of the chip's published peak uses the same estimate
([`orvlet-engine-published-memory-bandwidths-v153-row-1228.md`](orvlet-engine-published-memory-bandwidths-v153-row-1228.md)).
Nothing here reads a memory-bus counter; no public macOS API exposes one to apps.

## Ownership and data path

- The Orvlet Engine owns the estimate. `EngineBandwidthEstimate` derives it from active dense-model
  weight bytes and the engine's measured decode tokens per second. The estimate travels through the
  existing `monitor` response as `bandwidth`; Main validates that response with
  `orvletEngineMonitorSnapshotSchema`, and the Engine page projects the field without recomputing it.
- The shared schema owns the TypeScript wire shape. `bandwidth` and every field added for this row
  are optional on the monitor snapshot so a renderer tolerates an older engine that does not send them.
- The Engine page owns no cached estimate, timer, hardware query or persistence. Its existing monitor
  polling remains the sole refresh path. The reference measurement below runs only when the user
  presses its button.

## Formula, units and sampling window

`effectiveGBps = activeWeightBytes × tokensPerSecond ÷ 10⁹`, in gigabytes (10⁹ bytes) per second.

- `activeWeightBytes` is the loaded model's resident weight bytes (`residentModel().weightsBytes`).
  For a dense model every weight is read once per generated token. A mixture-of-experts model is
  not estimated, because the engine does not know which experts each token used.
- `tokensPerSecond` is a measured decode rate. `window` names the interval behind it:
  - `live-request`: the request generating now, from its first output token to this snapshot.
    `decodeTokens` is the output chunks after the first; `decodeSeconds` is the elapsed time.
  - `last-request`: the last finished generation request, from its first to its last output token.
- The estimate excludes key/value-cache reads, activations, the prompt (prefill) and all other
  traffic. It is a lower bound on the weight traffic of decode, not a bus measurement.

## Display and failure semantics

- While a request decodes, show `about X GB/s effective (estimate)`, the formula with its inputs
  (`W GB of loaded weights × R measured decode tokens/s`), the unit, and the sampling window
  (`over the current request: N tokens in S s`).
- When no request decodes, the live estimate is unavailable and says so. The last request's figure
  may be shown underneath, labelled as the last decode with its own window.
- For a dense model without a current or previous measured rate, say that the estimate is unavailable.
- For a mixture-of-experts model, say that the estimate is not made because the active expert bytes
  are unknown. Do not display a dense-model estimate for it.
- With no loaded model, say the estimate is unavailable. For an unlisted chip, say its published
  peak is unknown; do not extrapolate a peak.
- Always identify the value as an estimate. Never call it measured, DRAM, memory-bus or hardware
  bandwidth, and never call the share of peak a saturation counter.
- If `bandwidth` is absent or null, omit this optional card and keep the rest of the monitor usable.

## Controlled reference workload

To put the estimate next to something measured, the Engine page offers **Measure reference read**.
It runs one controlled workload in the engine and reports what that workload achieved.

- Control request `bandwidthReference` (no parameters). The engine refuses it with `busy` while a
  request holds a turn, and otherwise takes an exclusive turn for the measurement, so no generation
  overlaps it. It reserves the buffer with the memory governor and refuses under memory pressure.
- Workload: a Metal compute kernel reads a private buffer of known size once per run with coalesced
  16-byte loads (grid-stride), XOR-accumulating so no load can be removed, and writes one word per
  thread. The buffer is 1 GiB, or one sixteenth of Metal's recommended working set when that is
  smaller (at least 256 MiB). Two warm-up runs are discarded; five runs are timed with the command
  buffer's GPU start and end timestamps (`MTLCommandBuffer.gpuStartTime`/`gpuEndTime`, public Metal
  API). Throughput per run is buffer bytes ÷ GPU time; the receipt keeps the median and best run, the
  buffer size, the device name and the time.
- The result is "reference read throughput of a controlled Metal workload". It is a measurement of
  that workload, not a hardware counter and not a claim about decode traffic. The engine keeps the
  last result in memory for its lifetime and includes it in `bandwidth.reference`; nothing persists.
- The page then shows the decode estimate as a share of the reference (estimate ÷ reference) next to
  the share of the published peak. An estimate above the reference is shown as such, never clamped.
- `orvlet-engine bandwidth-reference` runs the same workload once without the control channel and
  prints one JSON receipt (with the chip, GPU core count and Metal counter sets); the Orvlet CLI runs
  it as `orvlet engine bandwidth-reference [--engine PATH]`, finding the engine like `orvlet engine up`.

## Hardware counters

`bandwidth.gpuCounterSets` lists the names of the counter sets the default Metal device exposes
(`MTLDevice.counterSets`). On Apple silicon it is expected to contain only `timestamp`, so the page
states that no memory-traffic counter is available to apps. IOReport is private and `powermetrics`
needs root; Orvlet uses neither.

## Verification

- Validate supported estimate variants, non-negative finite numbers, ordered chip-peak ranges, the
  window, share and reference fields at the shared snapshot boundary.
- Render live decode, idle with a last decode, unavailable-rate, mixture-of-experts, no-model,
  unknown-peak and reference states through the Engine bandwidth card.
- Native: `EnginePowerTests` and `EngineBandwidthRowsTests` cover the formula, window, configuration
  peak, share, reference measurement on the real GPU and counter-set enumeration.
- Real-path acceptance needs the real engine with a real local model, decoding while the monitor is
  read, and the reference measured on the same Mac; the receipt records the numbers.
