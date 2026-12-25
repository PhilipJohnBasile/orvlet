/**
 * Model Studio -> Model Foundry panel (specs/model-foundry.md).
 * Runs all nine sovereign model-making pillars through Main (`trainAndExport`) on pure CPU:
 * Hardware Auto-Tuner & Doctor, 4-Layer Decon Firewall, Pretraining Core, 20 Gbps Two-Node &
 * 2..8-Node DiLoCo, ACKD1 Distillation, Nonce-Hardened RLVR, Zero-Loss Progressive Upcycler,
 * QuaRot MXFP4 + 32K/128K YaRN Export, and Bo8 + 18-Cartridge InfLoRA + GGUF v3 Evaluation.
 */
import { useCallback, useEffect, useState } from "react";
import type {
  FoundryPillarId,
  FoundryPillarSummary,
  ModelFoundryAction,
  ModelFoundryResponse,
} from "@orvlet/shared/train-and-export";
import { Button } from "@/components/ui/button.js";
import type { TrainCall } from "./trainCall.js";

function defaultActionForPillar(id: FoundryPillarId): ModelFoundryAction {
  switch (id) {
    case "doctor":
      return { kind: "doctor", peerCount: 2 };
    case "decon":
      return {
        kind: "decon",
        documents: [
          "export function safeSum(items: number[]): number { return items.reduce((a, b) => a + b, 0); }",
          "kernel void kda_plus_fused(device float* dst [[buffer(0)]]) { dst[0] = 0.0f; }",
          "{\"schema\": \"orvlet.clean.v1\", \"status\": \"verified\", \"bucket\": \"json\"}",
        ],
        benchmarks: [],
        maxDocTokens: 8192,
        fimRate: 0.35,
        seed: 20261209,
      };
    case "pretrain":
      return {
        kind: "pretrain",
        targetBackend: "mlx_metal",
        layers: 24,
        embedScale: 1.0,
        initStd: 0.02,
        softMtpEveryN: 2,
        sampleDocLengths: [6, 5, 7],
      };
    case "diloco":
      return {
        kind: "diloco",
        nodes: [
          { nodeId: "mac-node", osFamily: "macos", backend: "mlx_metal", stepSeconds: 1.8, linkGbps: 20, online: true, normRatio: 1.0, hasNonFinite: false },
          { nodeId: "win-cuda-node", osFamily: "windows", backend: "cuda", stepSeconds: 2.4, linkGbps: 20, online: true, normRatio: 1.05, hasNonFinite: false },
          { nodeId: "linux-rocm-node", osFamily: "linux", backend: "rocm", stepSeconds: 3.1, linkGbps: 10, online: true, normRatio: 0.95, hasNonFinite: false },
        ],
        roundIndex: 2,
        targetRoundSeconds: 540,
        compression: "zlib",
        prevValCe: 5.8,
        candidateValCe: 5.71,
      };
    case "distill":
      return {
        kind: "distill",
        loss: "skew_jsd",
        beta: 0.1,
        temperature: 1.5,
        alphaKd: 0.5,
        topK: 32,
        vocabSize: 65536,
        maxThinkTokens: 384,
      };
    case "posttrain":
      return {
        kind: "posttrain",
        language: "python",
        simulateEarlyExitForgery: false,
        batchSize: 64,
        soupAlpha: 0.5,
      };
    case "upcycle":
      return {
        kind: "upcycle",
        mode: "hyperclone",
        source: { dModel: 1024, nLayers: 24, nHeads: 16, nKvHeads: 4, headDim: 64, dFf: 2816, vocabSize: 65536, mtpHeads: 4, shortConvK: 4, gqaOutputGate: true, nExperts: 0, dFfShared: 0, dFfExpert: 0 },
        target: { dModel: 2048, nLayers: 32, nHeads: 32, nKvHeads: 8, headDim: 64, dFf: 5632, vocabSize: 65536, mtpHeads: 4, shortConvK: 4, gqaOutputGate: true, nExperts: 0, dFfShared: 0, dFfExpert: 0 },
      };
    case "export":
      return {
        kind: "export",
        runtime: "macos_metal4_cli",
        targetContext: "32k",
        useQuarotHadamard: true,
        packageAShield: true,
        kvQuant: "q8_0",
        autoK: true,
        jsonMode: false,
      };
    case "evaluate":
      return {
        kind: "evaluate",
        prompt: "Verify Swift 6 actor and Metal 4 tensor matmul with GGUF v3 LoRA",
        filePaths: ["Sources/Companion.swift", "Shaders/mxfp4.metal"],
        ggufDtype: "F32",
        baselinePasses: [true, true, false, false, false, false, false, true, true, true],
        candidatePasses: [true, true, true, true, true, true, true, true, true, true],
      };
  }
}

export function TrainFoundryPanel({ call }: { call: TrainCall }) {
  const [pillars, setPillars] = useState<readonly FoundryPillarSummary[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [results, setResults] = useState<Readonly<Record<string, ModelFoundryResponse>>>({});
  const [selectedId, setSelectedId] = useState<FoundryPillarId>("doctor");
  const [error, setError] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    try {
      const res = await call({ op: "modelFoundry", action: { kind: "overview" } });
      if (res.modelFoundry?.pillars) setPillars(res.modelFoundry.pillars);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load Model Foundry overview.");
    }
  }, [call]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const runPillar = useCallback(
    async (id: FoundryPillarId) => {
      setBusyId(id);
      setSelectedId(id);
      setError(null);
      try {
        const res = await call({ op: "modelFoundry", action: defaultActionForPillar(id) });
        if (res.modelFoundry) {
          setResults((prev) => ({ ...prev, [id]: res.modelFoundry! }));
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : `Foundry pillar '${id}' failed.`);
      } finally {
        setBusyId(null);
      }
    },
    [call],
  );

  const runAllChecks = useCallback(async () => {
    setBusyId("all");
    setError(null);
    try {
      for (const pillar of pillars) {
        const res = await call({ op: "modelFoundry", action: defaultActionForPillar(pillar.id) });
        if (res.modelFoundry) {
          setResults((prev) => ({ ...prev, [pillar.id]: res.modelFoundry! }));
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Model Foundry verification failed.");
    } finally {
      setBusyId(null);
    }
  }, [call, pillars]);

  const activeResult = results[selectedId];

  return (
    <section
      className="space-y-4 rounded-xl border border-border bg-surface p-4"
      data-testid="train-foundry-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-ui-lg font-medium text-foreground">Orvlet Sovereign Model Foundry</h2>
          <p className="text-ui-sm text-foreground-subtle">
            Cross-OS pretraining, 4-layer decon, 20 Gbps Two-Node DiLoCo, ACKD1 distillation,
            nonce RLVR, progressive upcycling, QuaRot MXFP4/YaRN export, and 18-cartridge evaluation
            (pure CPU inspection and verification).
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={busyId !== null || pillars.length === 0}
          data-testid="train-foundry-run-all"
          onClick={() => void runAllChecks()}
        >
          {busyId === "all" ? "Running all 9 pillars..." : "Verify all 9 pillars (CPU)"}
        </Button>
      </div>

      {error ? (
        <p role="alert" className="text-ui-sm text-destructive" data-testid="train-foundry-error">
          {error}
        </p>
      ) : null}

      <div className="grid gap-3 md:grid-cols-3">
        {pillars.map((pillar) => {
          const result = results[pillar.id];
          const isSelected = selectedId === pillar.id;
          return (
            <div
              key={pillar.id}
              className={`flex flex-col justify-between gap-2 rounded-lg border p-3 ${
                isSelected ? "border-foreground/40 bg-surface-subtle" : "border-border"
              }`}
              data-testid={`train-foundry-pillar-${pillar.id}`}
            >
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-ui-sm font-medium text-foreground">{pillar.title}</span>
                  {result ? (
                    <span
                      className={`text-ui-xs font-mono ${
                        result.passed ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"
                      }`}
                    >
                      {result.passed ? "PASS" : "CHECK"}
                    </span>
                  ) : null}
                </div>
                <p className="text-ui-xs text-foreground-subtle">{pillar.subtitle}</p>
                <ul className="space-y-0.5 pt-1 text-ui-xs text-foreground-subtle">
                  {pillar.highlights.map((item) => (
                    <li key={item}>- {item}</li>
                  ))}
                </ul>
              </div>
              <div className="flex items-center justify-between gap-2 pt-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busyId !== null}
                  data-testid={`train-foundry-run-${pillar.id}`}
                  onClick={() => void runPillar(pillar.id)}
                >
                  {busyId === pillar.id ? "Running..." : "Run check"}
                </Button>
                {result ? (
                  <button
                    type="button"
                    className="text-ui-xs text-foreground-subtle underline"
                    onClick={() => setSelectedId(pillar.id)}
                  >
                    Inspect
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>

      {activeResult ? (
        <div
          className="space-y-2 rounded-lg border border-border bg-surface-subtle p-3"
          data-testid="train-foundry-result"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-ui-sm font-medium text-foreground">{activeResult.summary}</span>
            <span className="font-mono text-ui-xs text-foreground-subtle">
              CPU-only | gpuTouched: false
            </span>
          </div>
          <pre className="max-h-72 overflow-auto rounded bg-background p-2 font-mono text-ui-xs text-foreground">
            {JSON.stringify(activeResult.payload, null, 2)}
          </pre>
        </div>
      ) : null}
    </section>
  );
}
