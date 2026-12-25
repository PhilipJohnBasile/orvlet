// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Optimized remote engine profiles for NVIDIA, AMD, and edge hardware on the user's LAN
 * (row 3011, specs/remote-engine-hardware-profiles.md). Pure domain + optional fetch-injected benchmark.
 */

export type RemoteEngineDeviceClass =
  | "rtx-5090"
  | "rtx-4090"
  | "rtx-6000-pro"
  | "dgx-spark"
  | "strix-halo"
  | "jetson"
  | "raspberry-pi"
  | "olares-one"
  | "tiiny";

export type RemoteEngineBackend = "orvlet-engine" | "llama.cpp" | "vllm";
export type RemoteEngineAccel = "cuda" | "rocm" | "vulkan" | "cpu-neon";
export type RemoteEnginePrecision = "fp4" | "fp8" | "q4_k_m" | "q4_0" | "q2_k";

export interface RemoteEngineDeviceSpec {
  readonly deviceClass: RemoteEngineDeviceClass;
  readonly displayName: string;
  readonly vendor: "nvidia" | "amd" | "arm" | "edge";
  readonly acceleration: RemoteEngineAccel;
  readonly fallbackAcceleration?: RemoteEngineAccel;
  readonly cudaGraphs: boolean;
  readonly preferredPrecision: RemoteEnginePrecision;
  readonly kvCacheType: "fp8" | "q8_0" | "f16";
  readonly flashAttention: boolean;
  readonly maxContextTokens: number;
  readonly typicalVramGiB: number;
  readonly defaultNcmoe?: number;
  readonly maxBatchSize: number;
  readonly notes: string;
}

export const REMOTE_ENGINE_DEVICE_SPECS: Readonly<Record<RemoteEngineDeviceClass, RemoteEngineDeviceSpec>> = {
  "rtx-5090": {
    deviceClass: "rtx-5090",
    displayName: "NVIDIA GeForce RTX 5090 (32 GB)",
    vendor: "nvidia",
    acceleration: "cuda",
    cudaGraphs: true,
    preferredPrecision: "fp4",
    kvCacheType: "fp8",
    flashAttention: true,
    maxContextTokens: 65_536,
    typicalVramGiB: 32,
    maxBatchSize: 8,
    notes: "Blackwell native NVFP4/FP8 with CUDA graphs and FlashAttention.",
  },
  "rtx-4090": {
    deviceClass: "rtx-4090",
    displayName: "NVIDIA GeForce RTX 4090 (16–24 GB)",
    vendor: "nvidia",
    acceleration: "cuda",
    cudaGraphs: true,
    preferredPrecision: "fp8",
    kvCacheType: "fp8",
    flashAttention: true,
    maxContextTokens: 32_768,
    typicalVramGiB: 16,
    defaultNcmoe: 24,
    maxBatchSize: 4,
    notes: "Ada FP8/Q4_K_M with CUDA graphs, FlashAttention, and laptop 16 GB MoE offload ceiling.",
  },
  "rtx-6000-pro": {
    deviceClass: "rtx-6000-pro",
    displayName: "NVIDIA RTX PRO 6000 Blackwell (96 GB)",
    vendor: "nvidia",
    acceleration: "cuda",
    cudaGraphs: true,
    preferredPrecision: "fp4",
    kvCacheType: "fp8",
    flashAttention: true,
    maxContextTokens: 131_072,
    typicalVramGiB: 96,
    maxBatchSize: 16,
    notes: "Workstation 96 GB Blackwell FP4/FP8 with long-context CUDA graphs.",
  },
  "dgx-spark": {
    deviceClass: "dgx-spark",
    displayName: "NVIDIA DGX Spark (GB10 128 GB UMA)",
    vendor: "nvidia",
    acceleration: "cuda",
    cudaGraphs: true,
    preferredPrecision: "fp4",
    kvCacheType: "fp8",
    flashAttention: true,
    maxContextTokens: 131_072,
    typicalVramGiB: 128,
    maxBatchSize: 8,
    notes: "Grace-Blackwell 128 GB unified memory tuned for NVFP4 + CUDA graphs.",
  },
  "strix-halo": {
    deviceClass: "strix-halo",
    displayName: "AMD Ryzen AI Max+ Strix Halo (Unified)",
    vendor: "amd",
    acceleration: "rocm",
    fallbackAcceleration: "vulkan",
    cudaGraphs: false,
    preferredPrecision: "q4_k_m",
    kvCacheType: "q8_0",
    flashAttention: true,
    maxContextTokens: 65_536,
    typicalVramGiB: 96,
    maxBatchSize: 4,
    notes: "ROCm primary with Vulkan fallback across large unified memory pools.",
  },
  jetson: {
    deviceClass: "jetson",
    displayName: "NVIDIA Jetson (Orin / Thor Edge)",
    vendor: "nvidia",
    acceleration: "cuda",
    cudaGraphs: false,
    preferredPrecision: "q4_k_m",
    kvCacheType: "q8_0",
    flashAttention: true,
    maxContextTokens: 8_192,
    typicalVramGiB: 8,
    maxBatchSize: 2,
    notes: "Bounded unified edge memory: small quant, 8K context cap, conservative batching.",
  },
  "raspberry-pi": {
    deviceClass: "raspberry-pi",
    displayName: "Raspberry Pi 5 / ARM64 SBC",
    vendor: "arm",
    acceleration: "cpu-neon",
    cudaGraphs: false,
    preferredPrecision: "q4_0",
    kvCacheType: "q8_0",
    flashAttention: false,
    maxContextTokens: 4_096,
    typicalVramGiB: 0,
    maxBatchSize: 1,
    notes: "CPU NEON-only small quant (Q4_0/Q2_K) with 4K context ceiling.",
  },
  "olares-one": {
    deviceClass: "olares-one",
    displayName: "Olares One Local AI Box",
    vendor: "edge",
    acceleration: "cuda",
    cudaGraphs: true,
    preferredPrecision: "fp8",
    kvCacheType: "fp8",
    flashAttention: true,
    maxContextTokens: 32_768,
    typicalVramGiB: 24,
    maxBatchSize: 4,
    notes: "Compact local GPU appliance tuned for FP8/Q4_K_M with CUDA graphs.",
  },
  tiiny: {
    deviceClass: "tiiny",
    displayName: "Tiiny Pocket Edge Appliance",
    vendor: "edge",
    acceleration: "cpu-neon",
    cudaGraphs: false,
    preferredPrecision: "q4_0",
    kvCacheType: "q8_0",
    flashAttention: false,
    maxContextTokens: 4_096,
    typicalVramGiB: 0,
    maxBatchSize: 1,
    notes: "Ultra-compact low-power edge box: compact quant and 4K context ceiling.",
  },
} as const;

export const REMOTE_ENGINE_DEVICE_CLASSES = Object.keys(REMOTE_ENGINE_DEVICE_SPECS) as readonly RemoteEngineDeviceClass[];

export interface RemoteHardwareProbe {
  readonly gpuName?: string;
  readonly deviceHint?: string;
  readonly vramMiB?: number;
  readonly ramMiB?: number;
  readonly cpuArch?: string;
}

/** Deterministic device-class classifier from remote hardware telemetry; returns undefined when unknown. */
export function classifyRemoteEngineDevice(probe: RemoteHardwareProbe): RemoteEngineDeviceClass | undefined {
  const haystack = `${probe.deviceHint ?? ""} ${probe.gpuName ?? ""}`.toLowerCase();
  if (/\b(?:dgx[\s_-]?spark|gb10)\b/u.test(haystack)) return "dgx-spark";
  if (/\b(?:rtx[\s_-]?(?:pro[\s_-]?)?6000|blackwell[\s_-]?6000)\b/u.test(haystack)) return "rtx-6000-pro";
  if (/\brtx[\s_-]?5090\b/u.test(haystack)) return "rtx-5090";
  if (/\brtx[\s_-]?4090\b/u.test(haystack)) return "rtx-4090";
  if (/\b(?:strix[\s_-]?halo|radeon[\s_-]?8060s|ai[\s_-]?max\+?\s*395)\b/u.test(haystack)) return "strix-halo";
  if (/\b(?:jetson|orin|tegra)\b/u.test(haystack)) return "jetson";
  if (/\bolares[\s_-]?one\b/u.test(haystack)) return "olares-one";
  if (/\btiiny\b/u.test(haystack)) return "tiiny";
  if (/\b(?:raspberry[\s_-]?pi|rpi\s*[45]|bcm2712)\b/u.test(haystack)) return "raspberry-pi";
  return undefined;
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 127 || a === 10) return true;
  if (a === 172 && b! >= 16 && b! <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b! >= 64 && b! <= 127) return true; // Tailscale CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true;
  return false;
}

/** Fail-closed network guard: admits only loopback, RFC1918 LAN, Tailscale, link-local, or local mDNS hosts. */
export function isPrivateNetworkOrigin(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (!host) return false;
  if (host === "localhost" || host === "::1" || host.endsWith(".local") || host.endsWith(".lan")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/u.test(host)) return isPrivateIpv4(host);
  if (host.includes(":")) return /^(?:fc|fd|fe80:)/iu.test(host);
  return !host.includes("."); // single-label LAN hostname only
}

export interface RemoteEngineTunedProfile {
  readonly deviceClass: RemoteEngineDeviceClass;
  readonly backend: RemoteEngineBackend;
  readonly tuned: boolean;
  readonly acceleration: RemoteEngineAccel;
  readonly precision: RemoteEnginePrecision;
  readonly cudaGraphs: boolean;
  readonly flashAttention: boolean;
  readonly kvCacheType: "fp8" | "q8_0" | "f16";
  readonly maxContextTokens: number;
  readonly gpuLayers: number | "all";
  readonly ncmoe?: number;
  readonly cliFlags: readonly string[];
  readonly requestOptions: Readonly<Record<string, string | number | boolean>>;
}

export interface ResolveRemoteProfileOptions {
  readonly preferVulkanOnAmd?: boolean;
  readonly vramGiBOverride?: number;
}

/** Builds a deterministic tuned profile (plus untuned default baseline) for a remote device class and backend. */
export function resolveRemoteEngineProfile(
  deviceClass: RemoteEngineDeviceClass,
  backend: RemoteEngineBackend,
  options: ResolveRemoteProfileOptions = {},
): { readonly tuned: RemoteEngineTunedProfile; readonly baseline: RemoteEngineTunedProfile } {
  const spec = REMOTE_ENGINE_DEVICE_SPECS[deviceClass];
  const accel: RemoteEngineAccel =
    spec.vendor === "amd" && options.preferVulkanOnAmd && spec.fallbackAcceleration
      ? spec.fallbackAcceleration
      : spec.acceleration;
  const vramGiB = options.vramGiBOverride ?? spec.typicalVramGiB;
  const gpuLayers: number | "all" = accel === "cpu-neon" ? 0 : "all";
  const ncmoe = deviceClass === "rtx-4090" && vramGiB <= 16 ? (spec.defaultNcmoe ?? 24) : undefined;

  // llama.cpp has no fp8 KV cache (its -ctk/-ctv types are f32, f16, bf16, q8_0, q4_0, q4_1,
  // iq4_nl, q5_0, q5_1); its 8-bit cache is q8_0. vLLM keeps fp8.
  const kvCacheType: RemoteEngineTunedProfile["kvCacheType"] =
    backend === "llama.cpp" && spec.kvCacheType === "fp8" ? "q8_0" : spec.kvCacheType;
  const cliFlags: string[] = [];
  if (backend === "llama.cpp") {
    cliFlags.push("-c", String(spec.maxContextTokens), "-ngl", gpuLayers === "all" ? "999" : "0");
    if (spec.flashAttention) cliFlags.push("-fa", "on");
    cliFlags.push("-ctk", kvCacheType, "-ctv", kvCacheType);
    if (ncmoe !== undefined) cliFlags.push("--n-cpu-moe", String(ncmoe));
    if (accel === "vulkan") cliFlags.push("--device", "Vulkan0");
    if (accel === "cpu-neon") cliFlags.push("-t", "4", "-b", "256");
  } else if (backend === "vllm") {
    cliFlags.push("--max-model-len", String(spec.maxContextTokens), "--kv-cache-dtype", spec.kvCacheType === "fp8" ? "fp8" : "auto");
    if (spec.preferredPrecision === "fp4" || spec.preferredPrecision === "fp8") cliFlags.push("--quantization", spec.preferredPrecision);
    if (!spec.cudaGraphs) cliFlags.push("--enforce-eager");
  } else {
    cliFlags.push("--profile", "tuned", "--device-class", deviceClass, "--accel", accel, "--max-context", String(spec.maxContextTokens));
    if (spec.cudaGraphs) cliFlags.push("--cuda-graphs");
    if (spec.flashAttention) cliFlags.push("--flash-attention");
  }

  const tuned: RemoteEngineTunedProfile = {
    deviceClass,
    backend,
    tuned: true,
    acceleration: accel,
    precision: spec.preferredPrecision,
    cudaGraphs: spec.cudaGraphs,
    flashAttention: spec.flashAttention,
    kvCacheType,
    maxContextTokens: spec.maxContextTokens,
    gpuLayers,
    ...(ncmoe !== undefined ? { ncmoe } : {}),
    cliFlags,
    requestOptions: {
      orvlet_profile: "tuned",
      orvlet_device_class: deviceClass,
      orvlet_accel: accel,
      orvlet_precision: spec.preferredPrecision,
      orvlet_cuda_graphs: spec.cudaGraphs,
      orvlet_flash_attention: spec.flashAttention,
      orvlet_max_context: spec.maxContextTokens,
    },
  };

  const baseline: RemoteEngineTunedProfile = {
    deviceClass,
    backend,
    tuned: false,
    acceleration: accel === "cpu-neon" ? "cpu-neon" : accel,
    precision: "q4_k_m",
    cudaGraphs: false,
    flashAttention: false,
    kvCacheType: "f16",
    maxContextTokens: Math.min(4_096, spec.maxContextTokens),
    gpuLayers: 0,
    cliFlags: backend === "vllm" ? ["--enforce-eager"] : [],
    requestOptions: {
      orvlet_profile: "default",
      orvlet_device_class: deviceClass,
    },
  };

  return { tuned, baseline };
}

export interface RemoteProfileBenchmarkResult {
  readonly deviceClass: RemoteEngineDeviceClass;
  readonly backend: RemoteEngineBackend;
  readonly origin: string;
  readonly defaultMs: number;
  readonly tunedMs: number;
  readonly speedupRatio: number;
  readonly beatsDefault: boolean;
}

/**
 * Benchmarks tuned vs default remote profile over a private-network OpenAI-compatible endpoint
 * (or local loopback stub). Refuses public internet origins fail-closed.
 */
export async function benchmarkRemoteEngineProfile(
  baseUrl: string,
  deviceClass: RemoteEngineDeviceClass,
  backend: RemoteEngineBackend,
  options: { fetchImpl?: typeof fetch; model?: string; prompt?: string; nowMs?: () => number } = {},
): Promise<RemoteProfileBenchmarkResult> {
  if (!isPrivateNetworkOrigin(baseUrl)) {
    throw new Error(`Refused non-private remote engine origin: ${baseUrl}`);
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const nowMs = options.nowMs ?? (() => performance.now());
  const origin = new URL(baseUrl).origin;
  const endpoint = `${baseUrl.replace(/\/+$/u, "")}/chat/completions`;
  const { tuned, baseline } = resolveRemoteEngineProfile(deviceClass, backend);
  const model = options.model ?? "remote-bench-model";
  const prompt = options.prompt ?? "Return the integer 42.";

  const runOnce = async (profile: RemoteEngineTunedProfile): Promise<number> => {
    const t0 = nowMs();
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 16,
        messages: [{ role: "user", content: prompt }],
        extra_body: profile.requestOptions,
      }),
    });
    if (!res.ok) throw new Error(`Remote benchmark failed (${res.status}) for ${profile.tuned ? "tuned" : "default"} profile.`);
    const json = (await res.json()) as { timings?: { total_ms?: number } };
    const elapsed = nowMs() - t0;
    return typeof json.timings?.total_ms === "number" && json.timings.total_ms > 0 ? json.timings.total_ms : Math.max(0.01, elapsed);
  };

  const defaultMs = await runOnce(baseline);
  const tunedMs = await runOnce(tuned);
  const speedupRatio = Number((defaultMs / tunedMs).toFixed(3));
  return {
    deviceClass,
    backend,
    origin,
    defaultMs,
    tunedMs,
    speedupRatio,
    beatsDefault: tunedMs < defaultMs,
  };
}
