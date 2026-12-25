# Apple Silicon Unified Memory Bandwidth & GEMM Profiler Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## 1. Overview
The Apple Silicon Unified Memory Bandwidth & GEMM Profiler provides real-time telemetry on unified memory bandwidth saturation (GB/s) against theoretical hardware ceilings on M-series chips (M1–M5 Max/Ultra). It also validates whether local model inference is dispatching through optimal hardware GEMM/QMM matrix acceleration paths or experiencing a 3x–4x dispatch cliff.

## 2. Requirements
1. **Chip-Aware Ceilings**:
   - Determine theoretical memory bandwidth based on Apple Silicon chip family (e.g. 614 GB/s for M5/M4 Max, 400 GB/s for M1/M2/M3 Max, 800 GB/s for Ultras).
2. **Saturation & Bottleneck Classification**:
   - Compute `saturationPercent = (currentTotalGBs / theoreticalMaxBandwidthGBs) * 100`.
   - Classify bottleneck:
     - `memory-bandwidth-bound`: saturation > 70% during generation.
     - `compute-bound`: high GPU utilization with low bandwidth saturation (< 40%).
     - `idle`: minimal throughput.
3. **GEMM Dispatch Path Verification**:
   - Verify that Metal QMM and gather operations utilize the optimal M-series hardware acceleration paths rather than fallback scalar loops.

## Metal 4 and GPU-buffer file reads

When `ORVLET_ENGINE_METAL4_BANDWIDTH=1`, the bandwidth probe may use Metal 4 on macOS 26+
with a device that reports the Metal 4 family. It submits the identical kernel and uses command
feedback GPU timestamps for the same units. Missing capability, setup failure, execution error,
or invalid timing falls back to conventional Metal, then the existing CPU fallback. The path is
local to the synthetic reference probe and retains its existing reservation and turn.

The engine's opt-in file-to-buffer loader (`ORVLET_ENGINE_METAL_IO=1`) attempts an uncompressed
Metal I/O command for a validated range of a stable local regular file. It permits one in-flight
read per loader and at most 64 MiB per read. The caller owns file immutability and its buffer
budget. The loader publishes a new shared buffer only after successful completion, or overwrites
the full requested range with a positional POSIX read after an unavailable or failed Metal I/O
attempt. Invalid ranges and short POSIX reads fail explicitly. The loader does not change model
loading or its existing verification.
