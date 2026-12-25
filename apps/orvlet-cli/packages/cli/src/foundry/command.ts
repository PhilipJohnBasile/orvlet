// Pure-CPU CLI entrypoint for `orvlet foundry <subcommand>` (specs/model-foundry.md).
import { modelFoundryActionSchema, type ModelFoundryAction } from "@orvlet/shared/model-foundry";
import { executeModelFoundryAction } from "@orvlet/services/model-foundry";

const DEFAULT_ACTIONS: Readonly<Record<string, ModelFoundryAction>> = {
  overview: { kind: "overview" },
  doctor: { kind: "doctor", peerCount: 2 },
  decon: {
    kind: "decon",
    documents: [
      "export function add(a: number, b: number): number { return a + b; }",
      "kernel void kda_plus_fused(device float* out [[buffer(0)]]) { out[0] = 1.0f; }",
    ],
    benchmarks: [],
    maxDocTokens: 8192,
    fimRate: 0.35,
    seed: 20261209,
  },
  pretrain: {
    kind: "pretrain",
    targetBackend: "mlx_metal",
    layers: 24,
    embedScale: 1.0,
    initStd: 0.02,
    softMtpEveryN: 2,
    sampleDocLengths: [6, 5, 7],
  },
  diloco: {
    kind: "diloco",
    nodes: [
      { nodeId: "mac-node", osFamily: "macos", backend: "mlx_metal", stepSeconds: 1.8, linkGbps: 20, online: true, normRatio: 1.0, hasNonFinite: false },
      { nodeId: "win-cuda-node", osFamily: "windows", backend: "cuda", stepSeconds: 2.4, linkGbps: 20, online: true, normRatio: 1.1, hasNonFinite: false },
    ],
    roundIndex: 1,
    targetRoundSeconds: 540,
    compression: "none",
    prevValCe: 5.8,
    candidateValCe: 5.74,
  },
  distill: {
    kind: "distill",
    loss: "skew_jsd",
    beta: 0.1,
    temperature: 1.5,
    alphaKd: 0.5,
    topK: 32,
    vocabSize: 65536,
    maxThinkTokens: 384,
  },
  posttrain: {
    kind: "posttrain",
    language: "python",
    simulateEarlyExitForgery: false,
    batchSize: 64,
    soupAlpha: 0.5,
  },
  upcycle: {
    kind: "upcycle",
    mode: "hyperclone",
    source: { dModel: 1024, nLayers: 24, nHeads: 16, nKvHeads: 4, headDim: 64, dFf: 2816, vocabSize: 65536, mtpHeads: 4, shortConvK: 4, gqaOutputGate: true, nExperts: 0, dFfShared: 0, dFfExpert: 0 },
    target: { dModel: 2048, nLayers: 32, nHeads: 32, nKvHeads: 8, headDim: 64, dFf: 5632, vocabSize: 65536, mtpHeads: 4, shortConvK: 4, gqaOutputGate: true, nExperts: 0, dFfShared: 0, dFfExpert: 0 },
  },
  export: {
    kind: "export",
    runtime: "macos_metal4_cli",
    targetContext: "32k",
    useQuarotHadamard: true,
    packageAShield: true,
    kvQuant: "q8_0",
    autoK: true,
    jsonMode: false,
  },
  evaluate: {
    kind: "evaluate",
    prompt: "Optimize Swift 6 actor Metal 4 metallib kernel with GGUF v3 LoRA",
    filePaths: ["Sources/Kernel.swift", "Shaders/matmul.metal"],
    ggufDtype: "F32",
    baselinePasses: [true, false, false, false, false, true, true, true],
    candidatePasses: [true, true, true, true, true, true, true, true],
  },
};

export function isFoundryInvocation(argv: readonly string[]): boolean {
  return argv[0] === "foundry";
}

export async function runFoundryCommand(options: {
  argv: readonly string[];
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
}): Promise<number> {
  const sub = options.argv[0]?.trim() || "overview";
  const jsonFlagIndex = options.argv.indexOf("--json");
  let action: ModelFoundryAction | undefined;

  if (jsonFlagIndex >= 0 && options.argv[jsonFlagIndex + 1]) {
    const raw = JSON.parse(options.argv[jsonFlagIndex + 1]!) as unknown;
    const parsed = modelFoundryActionSchema.safeParse(raw);
    if (!parsed.success) {
      options.stderr.write(`Invalid foundry action JSON: ${parsed.error.message}\n`);
      return 2;
    }
    action = parsed.data;
  } else {
    action = DEFAULT_ACTIONS[sub];
  }

  if (!action) {
    options.stderr.write(
      `Unknown foundry command '${sub}'. Available: ${Object.keys(DEFAULT_ACTIONS).join(", ")}\n`,
    );
    return 2;
  }

  const response = await executeModelFoundryAction(action);
  options.stdout.write(`${JSON.stringify(response, null, 2)}\n`);
  return response.passed ? 0 : 1;
}
