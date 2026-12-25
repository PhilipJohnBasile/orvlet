# Resource Manager GPU memory — row 593

## Ownership and sampling

The Resource Manager's Main process owns system GPU-memory sampling, alongside the existing
machine CPU and memory snapshot. The renderer requests it through the existing isolated
Resource Manager preload bridge. No Host, agent, or Orvlet Engine process is required to query a
system GPU.

Sampling is on demand: Main reads GPU data only while the actual Resource Manager window has
sampling active and includes the reading in the same snapshot as CPU, RAM, and process metrics.
The existing window-scoped `AbortSignal` cancels an in-progress read when sampling stops or the
window closes. A read uses a fixed local OS command with a bounded timeout; it does not use a
shell, network access, elevated privileges, or a persistent background watcher. Unsupported,
missing, malformed, or timed-out readings are reported as unavailable instead of being replaced
with zeroes or stale values.

## Apple Silicon measurements and labels

On macOS Apple Silicon, the sampler reads each available `AGXAccelerator` device's
`PerformanceStatistics` from local IORegistry output. It reports these values as separate
measurements:

- **Active GPU shared memory** — the device's `In use system memory` counter.
- **Driver-allocated GPU shared memory** — the device's `Alloc system memory` counter.
- **Shared system capacity** — the host's total physical RAM from the same Main-process snapshot.

The two IORegistry counter names and their interpretation are best-effort because the
`PerformanceStatistics` properties are undocumented and may change across macOS versions or GPU
families. The adapter accepts only finite, nonnegative integer byte counts, requires active bytes
to be no greater than allocated bytes, and rejects readings that exceed the reported shared RAM.
When those checks fail, the device is unavailable for that sample.

Apple Silicon uses unified memory. The shared-system-capacity figure is the machine's RAM pool,
not dedicated GPU VRAM, not a GPU-only capacity, and not a guarantee that the GPU can allocate the
whole pool. Orvlet does not infer a GPU allocation ceiling from the Engine's Metal
`currentAllocatedSize`, its `recommendedMaxWorkingSetSize`, or the Engine's model footprint:
those describe Engine/device allocation or a recommended working set, not system-wide available
GPU capacity. The UI shows the three measurements with distinct labels and explains this limit.

Device identity is derived from stable hardware descriptors available in the IORegistry record
(the GPU match name, model, and core count), not the transient IORegistry entry address. If the
sampler cannot produce an unambiguous identity, it reports the device as unavailable rather than
inventing an identifier. The current adapter supports Apple Silicon `AGXAccelerator` devices;
other operating systems, Intel Macs, and systems without a supported device return an explicit
unavailable reason.

## Reference and scope

The Atomic Chat hardware plugin's generic usage contract has per-GPU used and total memory values,
while Apple Silicon's Metal API identifies unified memory rather than a separate VRAM pool. Apple
documents `MTLDevice.currentAllocatedSize` as memory used by resources on that Metal device and
`recommendedMaxWorkingSetSize` as an approximation of a performance-safe amount. Neither value is
a system-wide GPU-only capacity. This implementation therefore reports the real Apple Silicon
shared-memory counters and shared RAM capacity without presenting them as dedicated GPU capacity.

References:

- [Atomic Chat hardware usage command](https://github.com/AtomicBot-ai/Atomic-Chat/blob/main/src-tauri/plugins/tauri-plugin-hardware/src/commands.rs)
- [Atomic Chat GPU usage contract](https://github.com/AtomicBot-ai/Atomic-Chat/blob/main/src-tauri/plugins/tauri-plugin-hardware/src/types.rs)
- [Apple `MTLDevice.currentAllocatedSize`](https://developer.apple.com/documentation/metal/mtldevice/currentallocatedsize)
- [Apple `MTLDevice.recommendedMaxWorkingSetSize`](https://developer.apple.com/documentation/metal/mtldevice/recommendedmaxworkingsetsize)
- [Apple `MTLDevice.hasUnifiedMemory`](https://developer.apple.com/documentation/metal/mtldevice/hasunifiedmemory)
- [Apple shared Metal resource storage](https://developer.apple.com/documentation/metal/mtlstoragemode/shared)

## Acceptance

Source tests cover IORegistry parsing, per-device identity, byte bounds, malformed/missing data,
unsupported platforms, timeouts and cancellation, snapshot schema validation, rendered values, and
honest unavailable states. They do not satisfy real-window acceptance by themselves.

Real Electron acceptance uses a pinned current build and disposable profile. In the actual
Resource Manager window it verifies CPU, system RAM, and GPU readings against the host's local
IORegistry and system-memory sources, observes the same device identity and newly timestamped
readings over successive samples, confirms the Engine CPU/process-memory row remains correct and disappears
after Engine Stop, and verifies window closure cancels Resource Manager-owned sampling. Capture
the build identity, source fingerprint, raw source values, rendered assertions, and screenshot.

The original row remains **Partial** until that independent real-window gate and full-reference
review pass. GPU monitoring on unsupported platforms is honestly unavailable; Apple Silicon's
shared RAM capacity must not be described as a GPU-only maximum or dedicated VRAM.
