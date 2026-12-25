# Published memory bandwidth peaks and the estimated share of peak (row 1228)

This supplements the effective weight-bandwidth estimate shared with row 1110. The estimate is
loaded dense-model weight bytes per generated token multiplied by measured decode tokens per second.
It is not a live CPU, GPU, Neural Engine or memory-bus measurement, and it must not be labelled
saturation. The published chip peak is context for the estimate only.

## Why there is no hardware saturation meter

A true bandwidth-saturation meter needs a memory-traffic counter. On macOS such counters are
available only through the private IOReport interface or `powermetrics`, which requires root. Metal's
public counter sample buffers expose only the `timestamp` counter set on Apple silicon GPUs
(`MTLDevice.counterSets`; the engine reports the list it sees). Orvlet uses no private API, needs no
root and asks for no permission, so it does not measure bus utilization. This part of the original
row is not feasible; the narrowed requirement is the estimate below, visibly marked as an estimate.

## Estimated share of the published peak

- `bandwidth.peakShare = effectiveGBps ÷ peakGBps`, a fraction. When the peak is a range, the share
  is a range: `low = effective ÷ peak.high`, `high = effective ÷ peak.low`. Rounded to 0.001.
- The Engine page draws it as a meter labelled "Estimated share of published peak (estimate, not a
  hardware counter)". When a reference measurement exists, the meter also marks the reference read
  throughput as a share of the same peak, so the user sees how far the controlled workload got.
- Unavailable states are explicit: no model, a mixture-of-experts model, no measured decode rate, or
  an unknown chip peak each say why there is no share. A share above 1 is shown as is (the estimate
  then overcounts, for example when weights are not all read per token) and never clamped.

## Configuration-specific peaks

`machdep.cpu.brand_string` names the chip family. Apple publishes different bandwidths for some
families by GPU configuration. The engine reads the GPU core count from the `gpu-core-count`
property of the `AGXAccelerator` IORegistry entry (a public IOKit call; the property is undocumented,
so a missing or malformed value leaves the configuration unknown). `peakBasis` says how the peak was
chosen:

- `chip`: Apple publishes one figure for every configuration of that chip.
- `configuration`: the GPU core count selects one published configuration.
- `range`: the chip has several published configurations and this one is unknown; the full range is
  shown.

| Reported chip | GPU cores | Published peak | Basis |
| --- | ---: | ---: | --- |
| Apple M1 | any | 68.25 GB/s | chip |
| Apple M1 Pro | any | 200 GB/s | chip |
| Apple M1 Max | any | 400 GB/s | chip |
| Apple M1 Ultra | any | 800 GB/s | chip |
| Apple M2 | any | 100 GB/s | chip |
| Apple M2 Pro | any | 200 GB/s | chip |
| Apple M2 Max | any | 400 GB/s | chip |
| Apple M2 Ultra | any | 800 GB/s | chip |
| Apple M3 | any | 100 GB/s | chip |
| Apple M3 Pro | any | 150 GB/s | chip |
| Apple M3 Max | 30 / 40 | 300 / 400 GB/s | configuration |
| Apple M3 Ultra | any | 819 GB/s | chip |
| Apple M4 | any | 120 GB/s | chip |
| Apple M4 Pro | any | 273 GB/s | chip |
| Apple M4 Max | 32 / 40 | 410 / 546 GB/s | configuration |
| Apple M5 | any | 153 GB/s | chip |
| Apple M5 Pro | any | 307 GB/s | chip |
| Apple M5 Max | 32 / 40 | 460 / 614 GB/s | configuration |
| Apple M5 Ultra | any | 1,200 GB/s | chip |
| Apple M6 | — | 153–170 GB/s | range |

A configuration chip with an unlisted or unknown GPU core count shows its full range. Apple's Mac mini
page lists the M6 at 153 GB/s and 170 GB/s for different memory configurations without a mapping the
engine can verify, so the M6 always shows its range. Any chip without a table entry keeps an unknown
peak; the table is never extrapolated.

Sources (checked 2026-10-06):

- [MacBook Pro technical specifications](https://www.apple.com/macbook-pro/specs/): M5 153 GB/s;
  M5 Pro 307 GB/s (16- and 20-core GPU); M5 Max 460 GB/s (32-core GPU) and 614 GB/s (40-core GPU).
- [Mac Studio technical specifications](https://www.apple.com/mac-studio/specs/): M5 Max 460 / 614 GB/s
  by GPU; M5 Ultra 1.2 TB/s (64- and 80-core GPU).
- [Mac mini technical specifications](https://www.apple.com/mac-mini/specs/): M6 153 GB/s and 170 GB/s;
  M5 Pro 307 GB/s.
- [MacBook Pro (14-inch, M4 Pro or M4 Max, 2024)](https://support.apple.com/en-us/121553): M4 Max 410 GB/s
  (32-core GPU) and 546 GB/s (40-core GPU).
- [MacBook Pro (14-inch, Nov 2023)](https://support.apple.com/en-us/117736): M3 Pro 150 GB/s; M3 Max
  300 GB/s (30-core GPU) and 400 GB/s (40-core GPU).

The renderer must continue to label the computed value and its share as estimates.
