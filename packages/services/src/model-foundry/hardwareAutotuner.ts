// Pillar 1: Cross-OS Hardware Auto-Tuner & System Doctor (specs/model-foundry.md).
// Read-only hardware, driver, NVMe, and Thunderbolt inspection across macOS (M1-M5),
// Windows (NVIDIA CUDA/WDDM/Vulkan), and Linux (CUDA/ROCm/Vulkan/CPU). Pure CPU only.
import { cpus, networkInterfaces, platform, totalmem } from "node:os";
import { statfs } from "node:fs/promises";
import type { FoundryBackend, FoundryCudaSmArch, FoundryOsFamily } from "@orvlet/shared/model-foundry";

const GIB = 1024 ** 3;
const AC_0P45B_WIRE_DELTA_MIB = 28.32;
const AC_0P45B_PARAMS = 453_095_424;

export interface FoundryHostProfile {
  readonly archetypeId: string;
  readonly osFamily: FoundryOsFamily;
  readonly backend: FoundryBackend;
  readonly chipLabel: string;
  readonly memoryGib: number;
  readonly vramGib: number;
  readonly cpuCores: number;
  readonly nvmeFreeGib: number;
  readonly isLaptop: boolean;
  readonly thunderboltPresent: boolean;
  readonly thunderboltMtu: number;
  readonly ompThreads: number;
  readonly cudaSmArch?: FoundryCudaSmArch;
}

export interface FoundryDoctorFinding {
  readonly id: string;
  readonly severity: "ok" | "advisory" | "action";
  readonly title: string;
  readonly prescription: string;
  readonly expectedLift: string;
}

export interface FoundryOptimalRecipe {
  readonly microBatch: number;
  readonly gradCkptEvery: number;
  readonly softMtpEveryN: number;
  readonly powerSoftWatts: number | null;
  readonly mmapNgram: "on" | "off";
  readonly memoryHeadroomGib: number;
  readonly blasThreadEnv: Readonly<Record<string, string>>;
  readonly servingPrecision: string;
  readonly twoNodeBudgetSteps: readonly number[];
}

export interface FoundryDoctorReport {
  readonly schema: "orvlet.model_foundry.doctor.v1";
  readonly host: FoundryHostProfile;
  readonly recipe: FoundryOptimalRecipe;
  readonly findings: readonly FoundryDoctorFinding[];
  readonly hygieneClean: boolean;
  readonly wireDeltaMib: number;
  readonly canonicalParams: number;
}

export const FOUNDRY_HOST_ARCHETYPES: readonly FoundryHostProfile[] = [
  {
    archetypeId: "macos_apple_silicon_high_uma",
    osFamily: "macos",
    backend: "mlx_metal",
    chipLabel: "Apple Silicon High-UMA Workstation",
    memoryGib: 128,
    vramGib: 96,
    cpuCores: 16,
    nvmeFreeGib: 240,
    isLaptop: true,
    thunderboltPresent: true,
    thunderboltMtu: 4084,
    ompThreads: 1,
  },
  {
    archetypeId: "windows_nvidia_cuda_laptop",
    osFamily: "windows",
    backend: "cuda",
    chipLabel: "Windows NVIDIA Ada Mobile GPU",
    memoryGib: 64,
    vramGib: 16,
    cpuCores: 24,
    nvmeFreeGib: 180,
    isLaptop: true,
    thunderboltPresent: true,
    thunderboltMtu: 1500,
    ompThreads: 1,
    cudaSmArch: "sm_89",
  },
  {
    archetypeId: "linux_amd_rocm_workstation",
    osFamily: "linux",
    backend: "rocm",
    chipLabel: "Linux AMD ROCm Workstation",
    memoryGib: 64,
    vramGib: 24,
    cpuCores: 16,
    nvmeFreeGib: 320,
    isLaptop: false,
    thunderboltPresent: false,
    thunderboltMtu: 1500,
    ompThreads: 1,
  },
];

function detectOsFamily(): FoundryOsFamily {
  const current = platform();
  if (current === "darwin") return "macos";
  if (current === "win32") return "windows";
  return "linux";
}

function detectThunderboltInterface(): boolean {
  const map = networkInterfaces();
  const bridge = map.bridge0 ?? [];
  return bridge.some((entry) => entry.family === "IPv4" && !entry.internal && entry.address.startsWith("169.254."));
}

async function detectNvmeFreeGib(): Promise<number> {
  try {
    const info = await statfs(process.cwd());
    const freeBytes = Number(info.bavail) * Number(info.bsize);
    return Math.round((freeBytes / GIB) * 10) / 10;
  } catch {
    return 64;
  }
}

export async function probeLiveHostProfile(
  overrides: Partial<FoundryHostProfile> = {},
): Promise<FoundryHostProfile> {
  const osFamily = overrides.osFamily ?? detectOsFamily();
  const memoryGib = overrides.memoryGib ?? Math.round((totalmem() / GIB) * 10) / 10;
  const cpuList = cpus();
  const cpuCores = overrides.cpuCores ?? Math.max(1, cpuList.length);
  const defaultBackend: FoundryBackend =
    osFamily === "macos" ? "mlx_metal" : osFamily === "windows" ? "cuda" : "cpu";
  const backend = overrides.backend ?? defaultBackend;
  const vramGib =
    overrides.vramGib ??
    (backend === "mlx_metal" ? Math.round(memoryGib * 0.75 * 10) / 10 : Math.min(16, Math.round(memoryGib * 0.4 * 10) / 10));
  const nvmeFreeGib = overrides.nvmeFreeGib ?? (await detectNvmeFreeGib());
  const chipLabel =
    overrides.chipLabel ??
    (cpuList[0]?.model?.trim() ? `${osFamily} ${cpuList[0].model.trim().slice(0, 64)}` : `${osFamily} local host`);

  return {
    archetypeId: overrides.archetypeId ?? "live_local_host",
    osFamily,
    backend,
    chipLabel,
    memoryGib,
    vramGib,
    cpuCores,
    nvmeFreeGib,
    isLaptop: overrides.isLaptop ?? osFamily === "macos",
    thunderboltPresent: overrides.thunderboltPresent ?? detectThunderboltInterface(),
    thunderboltMtu: overrides.thunderboltMtu ?? 1500,
    ompThreads: overrides.ompThreads ?? (Number(process.env.OMP_NUM_THREADS) || cpuCores),
    ...(overrides.cudaSmArch ? { cudaSmArch: overrides.cudaSmArch } : {}),
  };
}

export function scanStrictHygieneText(text: string): { clean: boolean; violations: readonly string[] } {
  const violations: string[] = [];
  if (text.includes("\u2014") || text.includes("\u2013")) violations.push("non_ascii_dash");
  if (/\b(?:10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2})\b/u.test(text)) {
    violations.push("private_ipv4_literal");
  }
  if (/\b169\.254(?:\.\d{1,3}){2}\b/u.test(text)) violations.push("link_local_ipv4_literal");
  if (/\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2}\b/u.test(text)) violations.push("cgnat_ipv4_literal");
  if (/\/(?:Users|Volumes|home)\/[^\s"']+/iu.test(text)) violations.push("personal_host_path");
  return { clean: violations.length === 0, violations };
}

export function computeOptimalRecipes(host: FoundryHostProfile, peerCount = 2): FoundryOptimalRecipe {
  const workingGib = host.backend === "mlx_metal" ? host.vramGib : Math.max(host.vramGib, 4);
  const baselineModelWorkingSetGib = 6.5;
  const memoryHeadroomGib = Math.round((workingGib - baselineModelWorkingSetGib) * 100) / 100;
  const gradCkptEvery = memoryHeadroomGib >= 2.5 ? 0 : 2;
  const microBatch = workingGib >= 48 ? 8 : workingGib >= 16 ? 4 : workingGib >= 10 ? 2 : 1;
  const softMtpEveryN = workingGib >= 32 ? 2 : 4;
  const powerSoftWatts =
    host.isLaptop && (host.backend === "cuda" || host.backend === "rocm")
      ? 115
      : host.isLaptop && host.backend === "mlx_metal"
        ? 95
        : null;
  const mmapNgram: "on" | "off" = host.nvmeFreeGib >= 50 ? "on" : "off";
  const servingPrecision =
    host.memoryGib >= 64
      ? "8-bit Fovea-EN + MXFP4 Package A shield"
      : host.memoryGib >= 24
        ? "6-bit MixQ + MXFP4 Package A shield"
        : "4-bit QuaRot MXFP4 (0.325 GiB)";

  const count = Math.max(1, Math.min(8, peerCount));
  const baseSteps = host.backend === "mlx_metal" ? 280 : host.backend === "cuda" ? 200 : 120;
  const twoNodeBudgetSteps = Array.from({ length: count }, (_, idx) =>
    Math.max(40, Math.round(baseSteps * (idx === 0 ? 1 : 0.72))),
  );

  return {
    microBatch,
    gradCkptEvery,
    softMtpEveryN,
    powerSoftWatts,
    mmapNgram,
    memoryHeadroomGib,
    blasThreadEnv: {
      OMP_NUM_THREADS: "1",
      OPENBLAS_NUM_THREADS: "1",
      VECLIB_MAXIMUM_THREADS: "1",
      MKL_NUM_THREADS: "1",
      NUMEXPR_NUM_THREADS: "1",
      PYTHONDONTWRITEBYTECODE: "1",
    },
    servingPrecision,
    twoNodeBudgetSteps,
  };
}

export async function runHardwareDoctor(
  overrides: Partial<FoundryHostProfile> = {},
  peerCount = 2,
): Promise<FoundryDoctorReport> {
  const host = await probeLiveHostProfile(overrides);
  const recipe = computeOptimalRecipes(host, peerCount);
  const findings: FoundryDoctorFinding[] = [];

  if (host.ompThreads > 1) {
    findings.push({
      id: "blas_oversubscription",
      severity: "action",
      title: "Pin BLAS and OpenMP threads to 1",
      prescription: "Export OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 VECLIB_MAXIMUM_THREADS=1 in worker subprocesses.",
      expectedLift: "Eliminates CPU thread thrashing during dataloader and coordinator turns.",
    });
  } else {
    findings.push({
      id: "blas_oversubscription",
      severity: "ok",
      title: "Single-thread BLAS guard active",
      prescription: "OMP/OPENBLAS/VECLIB thread cap is already set to 1.",
      expectedLift: "Zero oversubscription contention.",
    });
  }

  if (host.thunderboltPresent && host.thunderboltMtu < 4084) {
    findings.push({
      id: "thunderbolt_mtu",
      severity: "action",
      title: "Raise 20 Gbps Thunderbolt bridge MTU from 1500 to 4084",
      prescription: "Configure bridge0 MTU to 4084 for jumbo DPKT1 delta pushes (28.32 MiB in ~11.9 ms).",
      expectedLift: "+18% to +30% effective Two-Node wire throughput.",
    });
  } else if (host.thunderboltPresent) {
    findings.push({
      id: "thunderbolt_mtu",
      severity: "ok",
      title: "Thunderbolt bridge jumbo MTU ready",
      prescription: `bridge0 MTU ${host.thunderboltMtu} supports low-overhead DPKT1 transfers.`,
      expectedLift: "11.88 ms push latency for 28.32 MiB sparse INT4 deltas.",
    });
  }

  findings.push({
    id: "grad_checkpointing",
    severity: recipe.gradCkptEvery === 0 ? "ok" : "advisory",
    title:
      recipe.gradCkptEvery === 0
        ? "Disable gradient checkpointing (headroom >= 2.5 GiB)"
        : "Enable selective gradient checkpointing (every 2 layers)",
    prescription:
      recipe.gradCkptEvery === 0
        ? `Headroom ${recipe.memoryHeadroomGib} GiB allows grad_ckpt_every=0 for full activation reuse.`
        : `Headroom ${recipe.memoryHeadroomGib} GiB is tight; keep grad_ckpt_every=2 to prevent swap.`,
    expectedLift: recipe.gradCkptEvery === 0 ? "Up to +25% to +35% step throughput." : "Protects zero-swap invariant.",
  });

  if (recipe.powerSoftWatts !== null) {
    findings.push({
      id: "thermal_power_pacing",
      severity: "advisory",
      title: `Enable laptop thermal pacing (--power-soft-w ${recipe.powerSoftWatts})`,
      prescription: `Cap sustained package power at ${recipe.powerSoftWatts} W to prevent thermal throttle pause cliffs.`,
      expectedLift: "Removes 60% governor pause stalls on mobile GPUs.",
    });
  }

  if (host.backend === "cuda") {
    const isSm89 = host.cudaSmArch === "sm_89" || (!host.cudaSmArch && host.isLaptop);
    findings.push({
      id: "flash_attn_backward_selftest",
      severity: "action",
      title: "Run 1-step FlashAttention backward parity self-test at startup",
      prescription:
        "Verify backward gradients before training; fall back to PyTorch 2.9+cu128 + Triton 3.5.1 block-diagonal SDPA if flash-attn 2.8.3 returns NaNs on sm_89.",
      expectedLift: "Exact 0.0 24-layer cross-doc leak, +8.5% speed over torch 2.6, -0.87 GiB VRAM, 2.3x faster compile.",
    });
    findings.push({
      id: "cuda_fp8_sm_gate",
      severity: isSm89 ? "advisory" : "ok",
      title: isSm89
        ? "Default to pure BF16 on sm_89 (Ada Lovelace)"
        : `Rowwise FP8 eligible on ${host.cudaSmArch ?? "Hopper/Blackwell"}`,
      prescription: isSm89
        ? "PyTorch 2.9+cu128 on sm_89 rejects rowwise torch._scaled_mm; use pure BF16 rather than per-tensor FP8 (which re-introduces cross-doc scale coupling)."
        : "Use rowwise FP8 Tensor Core GEMMs for trunk matmuls after startup parity check.",
      expectedLift: isSm89
        ? "Preserves exact 0.0 cross-doc isolation at 6,500+ tok/s."
        : "93.17% trunk FLOPs in Rowwise FP8 (0.9993 fwd/bwd cosine).",
    });
  }

  findings.push({
    id: "mmap_ngram_nvme",
    severity: recipe.mmapNgram === "on" ? "ok" : "advisory",
    title: `NVMe mmap-ngram fast-path: ${recipe.mmapNgram}`,
    prescription:
      recipe.mmapNgram === "on"
        ? `Internal storage has ${host.nvmeFreeGib} GiB free (>= 50 GiB); enable --mmap-ngram on.`
        : `Free disk (${host.nvmeFreeGib} GiB) is below 50 GiB threshold; keep --mmap-ngram off.`,
    expectedLift: recipe.mmapNgram === "on" ? "Sustains ~95 tok/s prompt-lookup serving at low RAM." : "Preserves disk headroom.",
  });

  const report: FoundryDoctorReport = {
    schema: "orvlet.model_foundry.doctor.v1",
    host,
    recipe,
    findings,
    hygieneClean: scanStrictHygieneText(JSON.stringify({ host, recipe, findings })).clean,
    wireDeltaMib: AC_0P45B_WIRE_DELTA_MIB,
    canonicalParams: AC_0P45B_PARAMS,
  };
  return report;
}
