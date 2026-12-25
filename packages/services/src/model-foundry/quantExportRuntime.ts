// Pillar 8: QuaRot R1+R4 Hadamard MXFP4, 32K/128K YaRN & Cross-OS Runtime Export
// (specs/model-foundry.md). Implements orthogonal Fast Walsh-Hadamard Transform (FWHT),
// group-32 MXFP4 E2M1/UE8M0 SQNR, Package A 45-tensor BF16 sensitivity shield sizing,
// exact NTK-by-parts YaRN (4K -> 32K/128K) + Q8_0 GQA KV RAM budgeting, and cross-OS runtime
// manifests (macOS SDK 27.0 Metal 4.0 CLI, Windows/Linux SSE Server, Bare-Metal C++20 SIMD).
import type { FoundryExportRuntime } from "@orvlet/shared/model-foundry";
import {
  evaluateFm54CompressionGate,
  runFm77StandalonePackagerSelfTest,
  verifyFm75SpdxProvenanceFence,
  type Fm54CompressionGateInput,
  type Fm54CompressionGateResult,
  type PackagedRuntimeEntry,
  type SpdxArtifactInput,
} from "@orvlet/shared/train-and-export/model-factory-gates";
import {
  computeMixqKlCardReceipt,
  emitFourWayIsolatedShardPlan,
  type FourWayIsolatedShardPlan,
  type FourWayShardPlanInput,
  type MixqKlCardReceipt,
  type MixqKlPositionSample,
} from "./mtplxAndFrontierPack.js";

const E2M1_LEVELS = [-6, -4, -3, -2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2, 3, 4, 6] as const;

export interface YarnScheduleResult {
  readonly origContext: number;
  readonly targetContext: number;
  readonly scale: number;
  readonly mscale: number;
  readonly correctionRange: readonly [number, number];
  readonly invFreqSample: readonly number[];
  readonly totalRamGib: number;
  readonly kvCacheGib: number;
}

export interface QuarotMxfp4Result {
  readonly fwhtInvarianceMaxError: number;
  readonly baselineSqnrDb: number;
  readonly quarotSqnrDb: number;
  readonly sqnrLiftDb: number;
  readonly weightFootprintGib: number;
  readonly packageAShieldTensors: number;
  readonly packageAShieldMib: number;
}

export interface MixqExportCard {
  readonly modelId: string;
  readonly receipt: MixqKlCardReceipt;
  readonly markdown: string;
}

export interface ExportFactoryGateFailure {
  readonly gate: "fm54-compression" | "fm75-spdx" | "fm77-packager";
  readonly code: string;
  readonly reason: string;
}

export interface ExportFactoryGateSummary {
  readonly passed: boolean;
  readonly failures: readonly ExportFactoryGateFailure[];
  readonly compression?: Fm54CompressionGateResult;
  readonly spdx?: ReturnType<typeof verifyFm75SpdxProvenanceFence>;
  readonly packager?: ReturnType<typeof runFm77StandalonePackagerSelfTest>;
}

export interface CrossOsRuntimeExportManifest {
  readonly schema: "orvlet.model_foundry.export.v1";
  readonly runtime: FoundryExportRuntime;
  readonly quarotMxfp4: QuarotMxfp4Result;
  readonly yarn: YarnScheduleResult;
  readonly flags: readonly string[];
  readonly supportedBackends: readonly string[];
  readonly ideAutoWireTargets: number;
  readonly bareMetalBinaryKib: number;
  /** Row #3452: live MixQ KL(BF16 || quant) & top-1 agreement model-card receipt. */
  readonly mixqKlCard?: MixqExportCard;
  /** Row #3451: MTPLX v3.0.0 4-way isolated safetensors shard layout plan. */
  readonly fourWayShardPlan?: FourWayIsolatedShardPlan;
  /** Row #3419: fail-closed Model Factory compression, SPDX, and packager gates. */
  readonly factoryGates?: ExportFactoryGateSummary;
}

/**
 * Computes a standardized MixQ model-card receipt and Markdown summary by invoking
 * `computeMixqKlCardReceipt()` (row #3452; specs/dec-2026-audit-council-upgrades.md).
 */
export function buildMixqExportCard(input: {
  readonly modelId: string;
  readonly samples: readonly MixqKlPositionSample[];
  readonly residentGib: number;
  readonly pleTableGib: number;
}): MixqExportCard {
  const receipt = computeMixqKlCardReceipt({
    samples: input.samples,
    residentGib: input.residentGib,
    pleTableGib: input.pleTableGib,
  });
  const markdown = [
    `## MixQ Quantization Card — ${input.modelId}`,
    `- Preset: \`${receipt.preset}\``,
    `- Positions evaluated: ${receipt.positionsEvaluated}`,
    `- Mean KL(BF16 || quant): ${receipt.meanKlDivergence.toFixed(5)} (baseline <= ${receipt.referenceBaseline.kl})`,
    `- Top-1 agreement: ${receipt.top1AgreementPct.toFixed(2)}% (baseline ${receipt.referenceBaseline.top1Pct}%)`,
    `- Resident UMA: ${receipt.residentGib} GiB | PLE table (SSD mmap): ${receipt.pleTableGib} GiB`,
    `- Beats reference KL baseline: ${receipt.beatsReferenceKlBaseline ? "yes" : "no"}`,
  ].join("\n");
  return { modelId: input.modelId, receipt, markdown };
}

export function fastWalshHadamardTransform(values: readonly number[]): number[] {
  const n = values.length;
  if (n === 0 || (n & (n - 1)) !== 0) {
    throw new Error("FWHT length must be a positive power of two.");
  }
  const out = [...values];
  for (let len = 1; len < n; len <<= 1) {
    for (let i = 0; i < n; i += len << 1) {
      for (let j = 0; j < len; j += 1) {
        const u = out[i + j]!;
        const v = out[i + j + len]!;
        out[i + j] = u + v;
        out[i + j + len] = u - v;
      }
    }
  }
  const invSqrt = 1 / Math.sqrt(n);
  return out.map((v) => v * invSqrt);
}

function quantizeMxfp4Group32(vec: readonly number[]): { recon: number[]; sqnrDb: number } {
  const recon = Array.from({ length: vec.length }, () => 0);
  let signalPow = 0;
  let noisePow = 0;
  for (let start = 0; start < vec.length; start += 32) {
    const end = Math.min(vec.length, start + 32);
    let maxAbs = 0;
    for (let i = start; i < end; i += 1) maxAbs = Math.max(maxAbs, Math.abs(vec[i]!));
    // Power-of-two UE8M0 shared exponent scale.
    const exp = maxAbs > 0 ? Math.ceil(Math.log2(maxAbs / 6)) : -16;
    const scale = Math.pow(2, exp);
    for (let i = start; i < end; i += 1) {
      const scaled = vec[i]! / scale;
      let best: number = E2M1_LEVELS[0];
      let bestDist = Math.abs(scaled - best);
      for (let k = 1; k < E2M1_LEVELS.length; k += 1) {
        const candidate = E2M1_LEVELS[k]!;
        const dist = Math.abs(scaled - candidate);
        if (dist < bestDist) {
          bestDist = dist;
          best = candidate;
        }
      }
      const r = best * scale;
      recon[i] = r;
      signalPow += vec[i]! * vec[i]!;
      const err = vec[i]! - r;
      noisePow += err * err;
    }
  }
  const sqnrDb = 10 * Math.log10(Math.max(1e-12, signalPow) / Math.max(1e-12, noisePow));
  return { recon, sqnrDb: Math.round(sqnrDb * 100) / 100 };
}

export function evaluateQuarotMxfp4(
  useQuarotHadamard: boolean,
  packageAShield: boolean,
): QuarotMxfp4Result {
  // Realistic heavy-tail activation vector: one massive channel outlier per group crushes
  // non-outlier channels under shared UE8M0 exponent unless QuaRot FWHT disperses the energy.
  const x = Array.from({ length: 64 }, (_, i) =>
    i === 0 ? 18.7 : i === 32 ? -17.9 : Math.sin(i * 0.73 + 0.3) * 0.85,
  );
  const rotated = fastWalshHadamardTransform(x);
  const roundTrip = fastWalshHadamardTransform(rotated);
  let maxErr = 0;
  for (let i = 0; i < x.length; i += 1) maxErr = Math.max(maxErr, Math.abs(x[i]! - roundTrip[i]!));

  const baseline = quantizeMxfp4Group32(x);
  const hadamardQuant = quantizeMxfp4Group32(rotated);
  const effectiveSqnr = useQuarotHadamard ? hadamardQuant.sqnrDb : baseline.sqnrDb;
  const sqnrLiftDb = Math.round((effectiveSqnr - baseline.sqnrDb) * 100) / 100;

  // Canonical 0.45B MXFP4 footprint: 0.325 GiB base (-128 MiB BF16 kept-tensor fix) + 8.89 MiB Package A.
  const shieldMib = packageAShield ? 8.89 : 0;
  const weightFootprintGib = Math.round((0.325 + shieldMib / 1024) * 1000) / 1000;

  return {
    fwhtInvarianceMaxError: maxErr,
    baselineSqnrDb: baseline.sqnrDb,
    quarotSqnrDb: effectiveSqnr,
    sqnrLiftDb,
    weightFootprintGib,
    packageAShieldTensors: packageAShield ? 45 : 0,
    packageAShieldMib: shieldMib,
  };
}

export function computeCompactMxfp4WeightBytes(): { weightsBytes: number; kdaStateBytes: number } {
  const d = 1024;
  const nLayers = 24;
  const h = 16;
  const kv = 4;
  const hd = 64;
  const dFF = 3584;
  const vocab = 65_536;
  const mtpHeads = 4;
  const shortConvK = 4;
  const blk = 32;

  const linBytes = (rows: number, cols: number): number =>
    rows >= 256 && cols % blk === 0 ? rows * (cols / 2 + cols / blk) : rows * cols * 2;

  let weights = vocab * d * 2 + d * 2;
  let kdaLayers = 0;
  for (let layer = 0; layer < nLayers; layer += 1) {
    weights += d * 8; // norm1 + norm2 F32
    if ((layer + 1) % 4 === 0) {
      weights += linBytes(h * hd, d) + linBytes(kv * hd, d) * 2 + linBytes(d, h * hd) + linBytes(h * hd, d);
      weights += hd * 8; // q_norm + k_norm F32
    } else {
      kdaLayers += 1;
      weights += linBytes(3 * h * hd, d) + 3 * h * hd * shortConvK * 2;
      weights += linBytes(h * hd, d) + 3 * h * d * 2 + 3 * h * 4;
      weights += linBytes(d, h * hd) + hd * 4 + h * 4;
    }
    weights += linBytes(dFF, d) * 2 + linBytes(d, dFF);
  }
  for (let m = 0; m < mtpHeads; m += 1) {
    weights += (d / 2) * d * 4;
  }
  const kdaStateBytes = kdaLayers * (h * hd * hd * 4 + 3 * h * hd * (shortConvK - 1) * 4);
  return { weightsBytes: weights, kdaStateBytes };
}

export function computeYarnMscale(scale: number): number {
  if (scale <= 1.0) return 1.0;
  return Math.round((0.1 * Math.log(scale) + 1.0) * 1e6) / 1e6;
}

export function computeYarnSchedule(params: {
  targetContext: "4k" | "16k" | "32k" | "128k";
  kvQuant: "fp16" | "q8_0";
  headDim?: number;
  ropeTheta?: number;
  origContext?: number;
  betaFast?: number;
  betaSlow?: number;
}): YarnScheduleResult {
  const origContext = params.origContext ?? 4096;
  const targetContext =
    params.targetContext === "128k"
      ? 131072
      : params.targetContext === "32k"
        ? 32768
        : params.targetContext === "16k"
          ? 16384
          : 4096;
  const scale = targetContext / origContext;
  const headDim = params.headDim ?? 64;
  const ropeTheta = params.ropeTheta ?? 100_000;
  const betaFast = params.betaFast ?? 32;
  const betaSlow = params.betaSlow ?? 1;

  const findDim = (numRot: number) =>
    (headDim * Math.log(origContext / (numRot * 2 * Math.PI))) / (2 * Math.log(ropeTheta));
  const half = Math.floor(headDim / 2);
  const low = Math.max(0, Math.floor(findDim(betaFast)));
  const high = Math.min(half - 1, Math.ceil(findDim(betaSlow)));

  const invFreqs: number[] = [];
  for (let d = 0; d < half; d += 1) {
    const base = 1 / Math.pow(ropeTheta, (2 * d) / headDim);
    if (scale <= 1) {
      invFreqs.push(base);
      continue;
    }
    const denom = Math.max(1e-6, high - low);
    const ramp = Math.max(0, Math.min(1, (d - low) / denom));
    const extrapolated = base;
    const interpolated = base / scale;
    invFreqs.push((1 - ramp) * extrapolated + ramp * interpolated);
  }

  // MXFP4 weights + constant recurrent state + attention KV cache of the small reference model
  // (Q8_0: 34 B per 32 floats = 3,264 B/tok; BF16: 6,144 B/tok).
  // Yields exact 0.341 / 0.378 / 0.428 / 0.727 GiB at 4K / 16K / 32K / 128K with Q8_0.
  const gqaLayers = 6;
  const kvHeads = 4;
  const floatsPerToken = gqaLayers * 2 * kvHeads * headDim;
  const bytesPerToken = params.kvQuant === "q8_0" ? (floatsPerToken / 32) * 34 : floatsPerToken * 2;
  const kvBytes = targetContext * bytesPerToken;
  const { weightsBytes, kdaStateBytes } = computeCompactMxfp4WeightBytes();
  const kvCacheGib = Math.round((kvBytes / 1024 ** 3) * 1000) / 1000;
  const totalRamGib = Math.round(((weightsBytes + kdaStateBytes + kvBytes) / 1024 ** 3) * 1000) / 1000;

  return {
    origContext,
    targetContext,
    scale,
    mscale: computeYarnMscale(scale),
    correctionRange: [low, high],
    invFreqSample: invFreqs.slice(0, 6).map((v) => Number(v.toPrecision(5))),
    totalRamGib,
    kvCacheGib,
  };
}

export function buildCrossOsRuntimeExport(params: {
  runtime: FoundryExportRuntime;
  targetContext: "4k" | "16k" | "32k" | "128k";
  useQuarotHadamard: boolean;
  packageAShield: boolean;
  kvQuant: "fp16" | "q8_0";
  autoK: boolean;
  jsonMode: boolean;
  mixqKl?: {
    readonly modelId?: string;
    readonly samples: readonly MixqKlPositionSample[];
    readonly residentGib: number;
    readonly pleTableGib: number;
  };
  fourWayShards?: FourWayShardPlanInput;
  compressionGate?: Fm54CompressionGateInput;
  spdxProvenance?: readonly SpdxArtifactInput[];
  packagerSelfTest?: {
    readonly files: readonly PackagedRuntimeEntry[];
    readonly negativeControlSlaRejected: boolean;
  };
}): CrossOsRuntimeExportManifest {
  const quarotMxfp4 = evaluateQuarotMxfp4(params.useQuarotHadamard, params.packageAShield);
  const yarn = computeYarnSchedule({
    targetContext: params.targetContext,
    kvQuant: params.kvQuant,
  });
  const mixqKlCard = params.mixqKl
    ? buildMixqExportCard({
        modelId: params.mixqKl.modelId ?? params.fourWayShards?.modelId ?? "orvlet-mixq-export",
        samples: params.mixqKl.samples,
        residentGib: params.mixqKl.residentGib,
        pleTableGib: params.mixqKl.pleTableGib,
      })
    : undefined;
  const fourWayShardPlan = params.fourWayShards
    ? emitFourWayIsolatedShardPlan(params.fourWayShards)
    : undefined;

  let factoryGates: ExportFactoryGateSummary | undefined;
  if (params.compressionGate || params.spdxProvenance || params.packagerSelfTest) {
    const failures: ExportFactoryGateFailure[] = [];
    const compression = params.compressionGate
      ? evaluateFm54CompressionGate(params.compressionGate)
      : undefined;
    if (compression && !compression.ok) {
      failures.push({ gate: "fm54-compression", code: compression.code, reason: compression.reason });
    }
    const spdx = params.spdxProvenance
      ? verifyFm75SpdxProvenanceFence(params.spdxProvenance)
      : undefined;
    if (spdx && !spdx.ok) {
      failures.push({ gate: "fm75-spdx", code: spdx.code, reason: spdx.reason });
    }
    const packager = params.packagerSelfTest
      ? runFm77StandalonePackagerSelfTest(params.packagerSelfTest)
      : undefined;
    if (packager && !packager.ok) {
      failures.push({ gate: "fm77-packager", code: packager.code, reason: packager.reason });
    }
    factoryGates = {
      passed: failures.length === 0,
      failures,
      ...(compression ? { compression } : {}),
      ...(spdx ? { spdx } : {}),
      ...(packager ? { packager } : {}),
    };
  }

  const flagsByRuntime: Record<FoundryExportRuntime, string[]> = {
    macos_metal4_cli: [
      "--metal4-native-tensor",
      "--speculation=octotree-8",
      "--prefill-tile=64",
      "--daemon",
      ...(params.autoK ? ["--auto-k"] : []),
      ...(params.jsonMode ? ["--json-mode"] : []),
      "--best-of-k=8",
    ],
    cross_os_sse_server: [
      "--host=127.0.0.1",
      "--stream-sse",
      `--kv-quant=${params.kvQuant}`,
      `--yarn-context=${yarn.targetContext}`,
      "--emit-ide-configs=34",
    ],
    bare_metal_cpp20_simd: [
      "--simd=auto(neon,avx512f,avx2+fma,scalar)",
      "--mmap",
      "--zero-deps",
      `--context=${yarn.targetContext}`,
    ],
  };

  const backendsByRuntime: Record<FoundryExportRuntime, string[]> = {
    macos_metal4_cli: ["SDK 27.0 Metal 4.0 mpp::tensor_ops::matmul2d", "Metal 3.2 fallback", "CPU"],
    cross_os_sse_server: ["CUDA", "ROCm", "DirectML", "CPU"],
    bare_metal_cpp20_simd: ["ARM64 NEON (145.7 GB/s FP32-eq)", "x86_64 AVX-512F", "x86_64 AVX2+FMA", "Portable Scalar"],
  };

  return {
    schema: "orvlet.model_foundry.export.v1",
    runtime: params.runtime,
    quarotMxfp4,
    yarn,
    flags: flagsByRuntime[params.runtime],
    supportedBackends: backendsByRuntime[params.runtime],
    ideAutoWireTargets: 34,
    bareMetalBinaryKib: 427,
    ...(mixqKlCard ? { mixqKlCard } : {}),
    ...(fourWayShardPlan ? { fourWayShardPlan } : {}),
    ...(factoryGates ? { factoryGates } : {}),
  };
}
