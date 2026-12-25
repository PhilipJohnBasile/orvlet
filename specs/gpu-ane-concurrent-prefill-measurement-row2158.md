# GPU and Neural Engine concurrent prefill: measurement (row 2158)

## Decision

Orvlet does not ship a GPU plus Neural Engine split prefill and adds no setting for it. A public
Core ML measurement on this Mac (below) shows no throughput gain from running a dense FFN prefill
chunk on the Neural Engine while the GPU works, so an opt-in setting would only make prefill slower.
The private `AppleNeuralEngine` framework is not used. Revisit with a different measurement design
(the published Kapitsa 1.17-1.25x was reported on M5 for 27B cold prefill) before building anything.

## Measurement

`scripts/experiments/bench-gpu-ane-concurrent-prefill.py` builds a SwiGLU FFN (hidden 4096, ffn 11008,
256-token chunks, fp16). GPU: MLX. Neural Engine: Core ML, `computeUnits=CPU_AND_NE`, converted by
coremltools. Each worker is its own process.

Result on this Mac (8 s per phase, tokens per second): see `docs/parity-workstreams/receipts/p10-owner-20261031/row2158/measurement.json`.
A first threaded variant was confounded by the Python interpreter lock and is kept as `measurement-threaded-confounded.json`.

## Not run

Long-context prefill on a real 27B model, M5 hardware, a Swift/Metal implementation, Core ML
placement verification (Core ML may place layers on GPU/CPU instead of the Neural Engine).

## Follow-up: Contention-Gated Hybrid ANE + GPU Pipeline

The naive un-gated split prefill measured above stays unshipped. The follow-up architecture in
`specs/hybrid-ane-gpu-acceleration.md` replaces blind split prefill with a paired DRAM-contention
admission gate (`HybridANEGPUContentionGate`, requiring ≥ +3% measured paired speedup before enabling
hybrid execution), serialized Core ML ANE FFN execution overlapped with Metal GPU mixers over
zero-copy `IOSurface` buffers, an FP8 (`e4m3fn`) Value Island with multi-head GQA shared KV reads,
16 KB threadgroup-coalesced `Q·K` write-back, and power-policy-governed GPU clock keep-alive.
