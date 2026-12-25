# Optimized Remote Engines on NVIDIA, AMD, and Edge Hardware (row 3011)

> **Status:** Pure-CPU device-class profile selection, private-network confinement, and loopback stub benchmarking implemented in `@orvlet/shared/remote-engine-profiles`. Live on-hardware benchmark receipts per reachable device class remain a separate runtime gate.

## 1. Scope & Network Confinement

Orvlet on macOS connects to a user-owned local-network model server (`orvlet-engine`, `llama.cpp`, or `vLLM`) running on another machine on the user's private network and selects tuned inference parameters per hardware device class.

- **Nothing leaves the user's network:** `isPrivateNetworkOrigin(url)` admits only `localhost` / `127.0.0.0/8` / `::1`, RFC 1918 IPv4 (`10/8`, `172.16/12`, `192.168/16`), Tailscale CGNAT (`100.64.0.0/10`), link-local (`169.254/16`, `fe80::/10`), ULA IPv6 (`fc00::/7`), and `.local` / single-label LAN hostnames. Public internet hosts and credentialed URLs are refused fail-closed.
- **No hidden network retries or auto-provisioning:** Connecting and benchmarking happen only on explicit user action or test invocation.

## 2. Supported Remote Device Classes

| Device class | Hardware target | Acceleration | Tuned profile highlights |
| --- | --- | --- | --- |
| `rtx-5090` | NVIDIA GeForce RTX 5090 (32 GB) | `cuda` | CUDA graphs enabled, `fp4` (NVFP4/MXFP4) + `fp8` KV/fallback, FlashAttention, 65,536 ctx |
| `rtx-4090` | NVIDIA GeForce RTX 4090 (16–24 GB) | `cuda` | CUDA graphs enabled, `fp8` / `q4_k_m`, FlashAttention, `--ncmoe 24` on 16 GB laptop tier, 32,768 ctx |
| `rtx-6000-pro` | NVIDIA RTX PRO 6000 Blackwell (96 GB) | `cuda` | CUDA graphs enabled, `fp4` / `fp8`, FlashAttention, 131,072 ctx |
| `dgx-spark` | NVIDIA DGX Spark GB10 (128 GB unified) | `cuda` | CUDA graphs enabled, `fp4` (NVFP4 native), FlashAttention, 131,072 ctx |
| `strix-halo` | AMD Ryzen AI Max+ Strix Halo (64–128 GB unified) | `rocm` / `vulkan` | ROCm / Vulkan unified-memory path, `q4_k_m` + `q8_0` KV, FlashAttention, 65,536 ctx |
| `jetson` | NVIDIA Jetson Orin / Thor edge module | `cuda` | Conservative VRAM budget, `q4_k_m` / `q4_0`, 8,192 ctx, CUDA graphs off under tight memory |
| `raspberry-pi` | Raspberry Pi 5 / ARM64 SBC | `cpu-neon` | Small `q4_0` / `q2_k` quant, 4,096 ctx, 4 threads, zero GPU offload |
| `olares-one` | Olares One compact local AI workstation | `cuda` | CUDA graphs enabled, `fp8` / `q4_k_m`, FlashAttention, 32,768 ctx |
| `tiiny` | Tiiny AI Pocket / ultra-compact edge box | `cpu-neon` | Small `q4_0` / `q2_k` quant, 4,096 ctx, low batch/memory ceiling |

## 3. Classification, Profile Resolution, and Loopback Verification

- `classifyRemoteEngineDevice(probe)` maps observed remote hardware telemetry (GPU name, VRAM MiB, RAM MiB, CPU architecture, optional explicit hint) to one of the 9 device classes, returning `undefined` when unidentifiable rather than guessing silently.
- `resolveRemoteEngineProfile(deviceClass, backend, options)` produces both the tuned profile (CLI flags, OpenAI-compatible request options, quantization/context ceilings, and CUDA/ROCm/Vulkan acceleration toggles) and the untuned baseline profile for A/B comparison.
- **KV cache types per backend.** llama.cpp has no `fp8` KV cache (`-ctk`/`-ctv` accept `f32`, `f16`, `bf16`, `q8_0`, `q4_0`, `q4_1`, `iq4_nl`, `q5_0`, `q5_1`; `llama-server -ctk fp8` exits with "Unsupported cache type: fp8", checked on Windows 11 with an LM Studio llama.cpp build on 2026-12-11). A device class whose KV cache is `fp8` therefore gets `q8_0` (the 8-bit llama.cpp cache) in its llama.cpp flags and in the llama.cpp profile's `kvCacheType`; vLLM keeps `--kv-cache-dtype fp8`. Verification: `tests/remote-engine-profiles.row3011.test.ts` checks every device class's llama.cpp `-ctk`/`-ctv` against that list.
- `benchmarkRemoteEngineProfile(baseUrl, deviceClass, backend, options)` enforces `isPrivateNetworkOrigin(baseUrl)`, executes matched untuned-default vs tuned-profile requests against the target endpoint (or loopback stub in offline tests), and reports `defaultMs`, `tunedMs`, `speedupRatio`, and `beatsDefault`. **Known limit (2026-12-11):** the tuned profile's `requestOptions` are labels sent in an `extra_body` field that llama.cpp, vLLM and Ollama ignore, and the tuning itself is the server's launch flags (`cliFlags`), so against a real engine both timed requests are the same request; it also times one request per profile with the default first and no warm-up, so a cold model load counts against the default. Its result is meaningful only against the loopback stub. A live qualification launches the engine twice with the same model and prompt, once with the baseline `cliFlags` and once with the tuned ones, discards a warm-up request on each, and compares the median of several timed runs.

## 4. Verification

- Pure-CPU unit and loopback-stub tests: `tests/remote-engine-profiles.row3011.test.ts`.
- Live hardware qualification: execute `benchmarkRemoteEngineProfile` against each reachable LAN device class and record a dated receipt.
