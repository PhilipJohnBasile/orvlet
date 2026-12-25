// Orvlet Sovereign Model Foundry facade (specs/model-foundry.md).
// Single pure-CPU authority for all nine Foundry pillars, consumed by Desktop Main IPC
// (`trainAndExport`), Model Studio UI (via IPC), and Orvlet CLI. Never touches GPU/MLX/Torch.
import type {
  FoundryPillarSummary,
  ModelFoundryAction,
  ModelFoundryResponse,
} from "@orvlet/shared/model-foundry";
import { runHardwareDoctor } from "./hardwareAutotuner.js";
import { runDecontaminationFirewall } from "./deconFirewall.js";
import { buildPretrainingCorePlan } from "./pretrainingCore.js";
import { simulateDilocoRound } from "./dilocoCoordinator.js";
import { runDistillationStudio } from "./distillationStudio.js";
import { runPosttrainRlvrCheck } from "./posttrainRlvr.js";
import { planProgressiveUpcycle } from "./progressiveUpcycler.js";
import { buildCrossOsRuntimeExport } from "./quantExportRuntime.js";
import { runFoundryEvaluation } from "./ttcCartridgeVerify.js";

export * from "./hardwareAutotuner.js";
export * from "./deconFirewall.js";
export * from "./pretrainingCore.js";
export * from "./flashAttnParity.js";
export * from "./dilocoCoordinator.js";
export * from "./distillationStudio.js";
export * from "./posttrainRlvr.js";
export * from "./progressiveUpcycler.js";
export * from "./quantExportRuntime.js";
export * from "./ttcCartridgeVerify.js";
export * from "./tensorDeltaSync.js";
export * from "./hubSafetensorsDelta.js";
export * from "./hubModelVaultSync.js";
export * from "./mtplxAndFrontierPack.js";
export * from "./fourWaySafetensorsWriter.js";

export const FOUNDRY_PILLAR_CATALOG: readonly FoundryPillarSummary[] = [
  {
    id: "doctor",
    title: "Cross-OS Hardware Auto-Tuner & Doctor",
    subtitle: "macOS M1-M5, Windows NVIDIA CUDA/Vulkan, Linux CUDA/ROCm/CPU",
    pureCpuReady: true,
    highlights: ["grad_ckpt_every=0 headroom guard", "20 Gbps Thunderbolt MTU 4084", "OMP/OPENBLAS=1 guard"],
  },
  {
    id: "decon",
    title: "4-Layer 10-Suite Decontamination Firewall",
    subtitle: "13-gram word/code + alpha-AST + canonical JSON + 6 dense val buckets",
    pureCpuReady: true,
    highlights: ["Monster doc > 8,192 tok trim", "Zlib entropy & autogen purge", "35% PSM/SPM FIM"],
  },
  {
    id: "pretrain",
    title: "Sovereign From-Scratch Pretraining Core",
    subtitle: "Step-0 init guard, 24-layer 0.0 cross-doc isolation, Cautious Muon + Metal 4 / FP8",
    pureCpuReady: true,
    highlights: ["embed_scale=1.0 std=0.02 guard", "KDA+ + GQA block-diagonal 0.0 leak", "Stacked BF16 NS5 + MXFP4 STE QAT"],
  },
  {
    id: "diloco",
    title: "20 Gbps Two-Node & 2..8-Node Cross-OS DiLoCo",
    subtitle: "EFSubspaceSparseINT4 61x codec, DPKT1/DPKT1Z dual-HMAC, Byzantine 422 quarantine",
    pureCpuReady: true,
    highlights: ["11.88 ms @ 20 Gbps wire push", "Round-1 Warmup -> Damped Nesterov", "Quorum + GET /theta_latest"],
  },
  {
    id: "distill",
    title: "Sovereign Knowledge Distillation Studio",
    subtitle: "ACKD1 sparse Top-K shards, Skew-JSD, Reverse-KL, ULD Wasserstein",
    pureCpuReady: true,
    highlights: ["1,414x sparse logit compression", "Exact byte-span ULD alignment", "<= 384-tok concise-CoT filter"],
  },
  {
    id: "posttrain",
    title: "Nonce-Hardened Post-Training & Self-Play RLVR",
    subtitle: "3-stage SFT + 128-bit stdout-nonce 7-lang verifiers + GSPO/ReST-EM/DPO",
    pureCpuReady: true,
    highlights: ["Blocks 100% os._exit(0) forgery", "batch=64 ReST-EM + GSPO", "Soft-MTP 4-head re-sync + 316-tensor soup"],
  },
  {
    id: "upcycle",
    title: "Zero-Loss Progressive Upcycler",
    subtitle: "HyperCloning + Llama-Pro zero-init + Sparse MoE exactness pre-check",
    pureCpuReady: true,
    highlights: ["Catches GQA / head_dim mismatch", "Step-0 CE delta <= 1e-6", "159-433 MiB streaming RSS"],
  },
  {
    id: "export",
    title: "QuaRot MXFP4, 32K/128K YaRN & Cross-OS Export",
    subtitle: "FWHT R1+R4, Package A shield, SDK 27.0 Metal 4 CLI, SSE Server, C++20 SIMD",
    pureCpuReady: true,
    highlights: ["+3.24 dB SQNR lift", "0.428 GiB @ 32K / 0.727 GiB @ 128K", "427 KiB zero-dep C++20 SIMD"],
  },
  {
    id: "evaluate",
    title: "Adaptive Bo8 + 18-Cartridge InfLoRA + GGUF v3",
    subtitle: "Sub-ms Top-2 routing, pure-CPU GGUF v3 LoRA, symbol graph, McNemar/Wilson CI",
    pureCpuReady: true,
    highlights: ["18 orthogonal InfLoRA banks", "0.0 F32 parity GGUF v3 export", "Exact paired McNemar + Wilson CI"],
  },
];

export async function executeModelFoundryAction(
  action: ModelFoundryAction,
): Promise<ModelFoundryResponse> {
  const computedAt = new Date().toISOString();

  switch (action.kind) {
    case "overview":
      return {
        schema: "orvlet.model_foundry.v1",
        action: "overview",
        pureCpuOnly: true,
        gpuTouched: false,
        computedAt,
        summary: "Orvlet Sovereign Model Foundry ready (9 pure-CPU pillars active, 0 GPU touched).",
        passed: true,
        pillars: FOUNDRY_PILLAR_CATALOG,
        payload: { pillarCount: FOUNDRY_PILLAR_CATALOG.length },
      };

    case "doctor": {
      const report = await runHardwareDoctor(action.host ?? {}, action.peerCount);
      return {
        schema: "orvlet.model_foundry.v1",
        action: "doctor",
        pureCpuOnly: true,
        gpuTouched: false,
        computedAt,
        summary: `Doctor probed ${report.host.chipLabel} (${report.host.backend}): micro_batch=${report.recipe.microBatch}, grad_ckpt_every=${report.recipe.gradCkptEvery}, mmap_ngram=${report.recipe.mmapNgram}.`,
        passed: report.hygieneClean,
        payload: report as unknown as Record<string, unknown>,
      };
    }

    case "decon": {
      const report = runDecontaminationFirewall({
        documents: action.documents,
        benchmarks: action.benchmarks,
        maxDocTokens: action.maxDocTokens,
        fimRate: action.fimRate,
        seed: action.seed,
      });
      return {
        schema: "orvlet.model_foundry.v1",
        action: "decon",
        pureCpuOnly: true,
        gpuTouched: false,
        computedAt,
        summary: `Decon firewall: ${report.cleanDocs}/${report.inputDocs} clean, ${report.purgedContaminated} contaminated purged, ${report.bucketOverlapCount} bucket overlap.`,
        passed: report.bucketOverlapCount === 0,
        payload: report as unknown as Record<string, unknown>,
      };
    }

    case "pretrain": {
      const plan = buildPretrainingCorePlan({
        targetBackend: action.targetBackend,
        ...(action.cudaSmArch !== undefined ? { cudaSmArch: action.cudaSmArch } : {}),
        layers: action.layers,
        embedScale: action.embedScale,
        initStd: action.initStd,
        softMtpEveryN: action.softMtpEveryN,
        sampleDocLengths: action.sampleDocLengths,
        ...(action.laptopPowerSoftW !== undefined ? { laptopPowerSoftW: action.laptopPowerSoftW } : {}),
      });
      const passed = plan.step0Audit.passed && plan.crossDocIsolation.exactIsolationVerified;
      return {
        schema: "orvlet.model_foundry.v1",
        action: "pretrain",
        pureCpuOnly: true,
        gpuTouched: false,
        computedAt,
        summary: `Pretraining core (${plan.targetBackend}, ${plan.layers}L): Step-0 guard ${plan.step0Audit.passed ? "PASS" : "FAIL"}, cross-doc leak ${plan.crossDocIsolation.maxCrossDocLeak}.`,
        passed,
        payload: plan as unknown as Record<string, unknown>,
      };
    }

    case "diloco": {
      const report = simulateDilocoRound({
        nodes: action.nodes,
        roundIndex: action.roundIndex,
        targetRoundSeconds: action.targetRoundSeconds,
        compression: action.compression,
        prevValCe: action.prevValCe,
        candidateValCe: action.candidateValCe,
      });
      return {
        schema: "orvlet.model_foundry.v1",
        action: "diloco",
        pureCpuOnly: true,
        gpuTouched: false,
        computedAt,
        summary: `DiLoCo R${report.roundIndex} (${report.outerOptimizer.phase}): ${report.acceptedNodes} accepted, ${report.quarantinedNodes} quarantined (422), wire ${report.wireEnvelope} verified=${report.wirePacketVerified}.`,
        passed: report.wirePacketVerified && report.quorumMet,
        payload: report as unknown as Record<string, unknown>,
      };
    }

    case "distill": {
      const report = runDistillationStudio({
        loss: action.loss,
        beta: action.beta,
        temperature: action.temperature,
        alphaKd: action.alphaKd,
        topK: action.topK,
        vocabSize: action.vocabSize,
        maxThinkTokens: action.maxThinkTokens,
        ...(action.sampleTrace !== undefined ? { sampleTrace: action.sampleTrace } : {}),
      });
      return {
        schema: "orvlet.model_foundry.v1",
        action: "distill",
        pureCpuOnly: true,
        gpuTouched: false,
        computedAt,
        summary: `Distillation (${report.loss}): ACKD1 ${report.ackd1Shard.compressionVsDenseFp16}x compression, Skew-JSD=${report.skewJsd}, curriculum=${report.curriculumAudit.passed ? "PASS" : "REJECT"}.`,
        passed: report.ackd1Shard.ok && report.curriculumAudit.passed,
        payload: report as unknown as Record<string, unknown>,
      };
    }

    case "posttrain": {
      const report = runPosttrainRlvrCheck({
        language: action.language,
        ...(action.candidateOutput !== undefined ? { candidateOutput: action.candidateOutput } : {}),
        simulateEarlyExitForgery: action.simulateEarlyExitForgery,
        batchSize: action.batchSize,
        soupAlpha: action.soupAlpha,
        ...(action.factoryGates !== undefined ? { factoryGates: action.factoryGates } : {}),
      });
      const gatesPassed = report.factoryGates?.passed ?? true;
      const gateTag = report.factoryGates ? `, factoryGates=${gatesPassed ? "PASS" : `FAIL(${report.factoryGates.failures.length})`}` : "";
      return {
        schema: "orvlet.model_foundry.v1",
        action: "posttrain",
        pureCpuOnly: true,
        gpuTouched: false,
        computedAt,
        summary: `Post-train RLVR (${report.stageB.language}): nonce verified=${report.stageB.verification.verified}, forgery blocked=${report.stageB.forgeryTestBlocked}, GSPO=${report.stageB.gspoClippedObjective}${gateTag}.`,
        passed: report.stageB.forgeryTestBlocked && report.stageC.failClosedSchemaMatch && gatesPassed,
        payload: report as unknown as Record<string, unknown>,
      };
    }

    case "upcycle": {
      const report = planProgressiveUpcycle({
        source: action.source,
        target: action.target,
        mode: action.mode,
      });
      return {
        schema: "orvlet.model_foundry.v1",
        action: "upcycle",
        pureCpuOnly: true,
        gpuTouched: false,
        computedAt,
        summary: `Progressive upcycle (${report.mode}): exact step-0 ${report.exactStep0Feasible ? "FEASIBLE" : `BLOCKED (${report.blockers.length} blockers)`}, ${report.estimatedSourceParamsM}M -> ${report.estimatedTargetParamsM}M.`,
        passed: report.exactStep0Feasible,
        payload: report as unknown as Record<string, unknown>,
      };
    }

    case "export": {
      const report = buildCrossOsRuntimeExport({
        runtime: action.runtime,
        targetContext: action.targetContext,
        useQuarotHadamard: action.useQuarotHadamard,
        packageAShield: action.packageAShield,
        kvQuant: action.kvQuant,
        autoK: action.autoK,
        jsonMode: action.jsonMode,
        ...(action.mixqKl !== undefined ? { mixqKl: action.mixqKl } : {}),
        ...(action.fourWayShards !== undefined ? { fourWayShards: action.fourWayShards } : {}),
        ...(action.compressionGate !== undefined ? { compressionGate: action.compressionGate } : {}),
        ...(action.spdxProvenance !== undefined ? { spdxProvenance: action.spdxProvenance } : {}),
        ...(action.packagerSelfTest !== undefined ? { packagerSelfTest: action.packagerSelfTest } : {}),
      });
      const gatesPassed = report.factoryGates?.passed ?? true;
      const mixqTag = report.mixqKlCard
        ? `, MixQ KL=${report.mixqKlCard.receipt.meanKlDivergence} (top1=${report.mixqKlCard.receipt.top1AgreementPct}%)`
        : "";
      const shardTag = report.fourWayShardPlan
        ? `, 4-way UMA saved=${report.fourWayShardPlan.textOnlyUmaSavedGib} GiB`
        : "";
      return {
        schema: "orvlet.model_foundry.v1",
        action: "export",
        pureCpuOnly: true,
        gpuTouched: false,
        computedAt,
        summary: `Export (${report.runtime}, ${action.targetContext}): QuaRot SQNR lift ${report.quarotMxfp4.sqnrLiftDb} dB, total RAM ${report.yarn.totalRamGib} GiB${mixqTag}${shardTag}.`,
        passed: report.quarotMxfp4.fwhtInvarianceMaxError < 1e-12 && gatesPassed,
        payload: report as unknown as Record<string, unknown>,
      };
    }

    case "evaluate": {
      const report = runFoundryEvaluation({
        prompt: action.prompt,
        filePaths: action.filePaths,
        ggufDtype: action.ggufDtype,
        baselinePasses: action.baselinePasses,
        candidatePasses: action.candidatePasses,
        ...(action.sampleSource !== undefined ? { sampleSource: action.sampleSource } : {}),
      });
      return {
        schema: "orvlet.model_foundry.v1",
        action: "evaluate",
        pureCpuOnly: true,
        gpuTouched: false,
        computedAt,
        summary: `Evaluate: routed [${report.top2Routing.map((r) => r.id).join(" + ")}], GGUF v3 F32 err=${report.ggufV3Export.compositeMaxAbsError}, McNemar p=${report.scorecard.exactMcNemarP}.`,
        passed: report.ggufV3Export.ok,
        payload: report as unknown as Record<string, unknown>,
      };
    }
  }
}
