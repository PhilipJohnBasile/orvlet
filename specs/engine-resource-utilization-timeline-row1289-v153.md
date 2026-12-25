# Engine CPU and GPU utilization timeline (v153 row 1289)

## Behavior

Settings → Model library → Engine shows a rolling CPU and GPU utilization timeline while the Orvlet
Engine is generating. Every plotted percentage names its counter, its scope, its confidence and the
time it was sampled:

| Series | Counter | Scope | Confidence | Window |
| --- | --- | --- | --- | --- |
| CPU | `host_processor_info(PROCESSOR_CPU_LOAD_INFO)` tick deltas (documented Mach API), busy ÷ total ticks over all logical cores | whole Mac | `documented-counter` | time between the two counter reads (`cpuWindowSeconds`) |
| GPU | IORegistry `AGXAccelerator` → `PerformanceStatistics` → `Device Utilization %` (public IOKit read of an undocumented property) | whole GPU, all processes | `best-effort` | the driver's own interval, not exposed |
| Neural Engine | none | — | `unavailable` | — |

The Apple Neural Engine has no public utilization counter on macOS (IOReport is private and
`powermetrics` needs root), so the timeline says "Unavailable" for it in every state. The Orvlet
Engine never derives an ANE, per-GPU-core or per-process GPU percentage from other values, and it
never labels an inferred value as measured utilization. Exact per-core GPU and Neural Engine
percentages are not feasible without private interfaces; the narrowed requirement is the timeline
above.

While generation is active, the visible Engine tab polls once per second and keeps only a bounded
in-memory window of 60 seconds. Samples flow from the Engine monitor snapshot through the existing
Main/service schema to the UI; they are not persisted, logged, exported or uploaded. The Engine
monitor remains read-only and does not start the engine.

The chart shows each sample as a point whose title gives the series, value, local sample time, counter
and confidence; the header shows the latest sample's local time and the CPU window.

## Ownership and boundaries

- Native `EngineResourceUtilizationSampler` owns CPU counter baselines, the time of the last counter
  read and the current CPU/GPU sample. Sampling occurs only when the existing Engine monitor snapshot
  is requested and its live activity says generation is active; no new background timer or process
  is created.
- The shared monitor snapshot schema validates the optional utilization object. Missing platform
  telemetry is represented by null rather than fabricated zero.
- The Engine monitor UI owns a rolling, memory-only timeline of samples received during active
  generation and while its existing tab polling is enabled.
- No cross-window state, persisted schema, model request data or new permission is introduced.

### Native snapshot contract

`EngineMonitor.Snapshot.resourceUtilization` is optional and contains `{sampledAt, cpuPercent,
gpuPercent, gpuSource, cpuSource, cpuWindowSeconds, cpuConfidence, gpuConfidence, scope,
neuralEngine, ioReport?}`. `sampledAt` is Unix time in seconds; percentages are finite values from 0 through 100
or null. `gpuSource` is always `ioregistry-best-effort`; `cpuSource` is `host-processor-info`;
`cpuConfidence` is `documented-counter`; `gpuConfidence` is `best-effort`; `scope` is `system`;
`neuralEngine` is `unavailable`. Optional `ioReport` carries unprivileged `libIOReport.dylib` diagnostic
telemetry (`diagnosticOnly: true`, `advisoryOnly: true`, `available`, `status`, `gpuEnergyWatts`,
`gpuActivePStatePercent`, `cpuSuperClusterActivePercent`, `cpuPerfClusterActivePercent`), cleanly marked
unavailable if the library or channels are absent/empty and never used for admission decisions. `cpuWindowSeconds` is null when there is no CPU value. A
control-channel `monitor` request captures the existing live metrics once and invokes the injected
sampler exactly once only when that captured activity is generating. Idle snapshots omit the field
and perform no CPU or GPU read. The sample is transient and does not change the `/orvlet/metrics`,
Prometheus, or log contracts. The fields after `gpuSource` are additive and optional on the wire.

## Failure semantics

A failed host counter read yields no CPU sample for that reading. An absent, malformed or out-of-range
GPU property yields no GPU sample, while the UI keeps the GPU series labelled best effort. The UI
shows an empty/waiting timeline until it receives samples. The Neural Engine remains explicitly
unavailable in all states.

## Compatibility and migration

The monitor field is additive and optional so old engine responses and non-macOS fixtures remain
valid; a sample without the new fields is shown with the documented defaults for its series. There is
no persisted-data migration. CPU/GPU measurements are local diagnostics only.
