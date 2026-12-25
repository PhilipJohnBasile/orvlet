// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/trainAdapterEvaluationReports.v153-row1423.test.tsx
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, TrainingAdapterView, TrainingEvaluationReport, TrainingStateView } from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TrainingEvaluationReports } from "../src/settings/model-library/TrainingEvaluationReports.js";
import { TrainAdaptersCard } from "../src/settings/model-library/TrainAdaptersCard.js";
import { testDom } from "./domGlobals.js";

const report: TrainingEvaluationReport = {
  format: "orvlet.training-evaluation",
  version: 1,
  id: "12345678-1234-4234-9234-123456789abc",
  createdAt: Date.UTC(2026, 8, 30),
  trainingJobId: "tiny-adapter",
  trainingDatasetSHA256: "a".repeat(64),
  method: "sft",
  metric: { name: "sft-token-negative-log-likelihood", label: "Token negative log-likelihood", unit: "nats/token" },
  evaluation: {
    split: "test",
    splitSHA256: "b".repeat(64),
    splitRows: 20,
    evaluatedRows: 8,
    evaluatedRowsSHA256: "c".repeat(64),
    seed: null,
    settings: {
      maxSequenceLength: 2048,
      batchSize: 1,
      validationBatches: 8,
      dpoBeta: null,
      grpoGroupSize: null,
      grpoTemperature: null,
    },
    reason: null,
  },
  artifacts: {
    baseModel: { id: "mlx-community/tiny", sha256: "d".repeat(64), reason: null },
    adapter: { id: "tiny-adapter", sha256: "e".repeat(64), reason: null },
    fusedModel: { id: "tiny-fused", sha256: "f".repeat(64), reason: null },
  },
  measurements: {
    baseModel: { status: "measured", value: 2.5 },
    trainedAdapter: { status: "measured", value: 2.1 },
    reloadedFusedModel: { status: "missing", reason: "The reload failed." },
  },
  evidenceVerified: true,
};

const view: TrainingAdapterView = {
    record: {
      format: "orvlet.adapter",
      version: 1,
      id: "tiny-adapter",
      name: "tiny adapter",
      baseModel: "mlx-community/tiny",
      datasetName: "local dataset",
      datasetSHA256: "a".repeat(64),
      trainExamples: 12,
      validExamples: 4,
      hyperparameters: {
        method: "sft",
        sequencePacking: false,
        dpoBeta: 0.1,
        grpoGroupSize: 4,
        grpoTemperature: 0.7,
        grpoClipEpsilon: 0.2,
        grpoKlCoefficient: 0.04,
        grpoEpochs: 2,
        iterations: 100,
        batchSize: 1,
        learningRate: 0.0001,
        numLayers: 16,
        rank: 8,
        scale: 20,
        dropout: 0,
        maxSequenceLength: 2048,
        stepsPerEval: 50,
        validationBatches: 25,
        saveEvery: 50,
        gradientCheckpointing: false,
        maskPrompt: true,
        seed: 0,
      },
      iterations: 100,
      finalTrainLoss: 1.1,
      finalValidLoss: 1.2,
      peakMemoryBytes: null,
      trainedSeconds: null,
      tokensPerSecond: null,
      mlxLm: null,
      python: null,
      createdAt: 1,
      adapterSHA256: "e".repeat(64),
    },
    sizeBytes: 4096,
    path: "/adapters/tiny-adapter",
    evaluationReports: [report],
  };

test("Train → Adapters inspects report evidence and exports the selected report through saveFile", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const saves: Array<{ data: ArrayBuffer; suggestedName: string }> = [];
  const platform = {
    async saveFile(payload: { data: ArrayBuffer; suggestedName: string }) {
      saves.push(payload);
      return { success: true, path: "/tmp/tiny-fused-training-evaluation.json" };
    },
    onSettingsChanged: () => () => {},
  } as unknown as IPlatformService;
  const services = {
    settingService: { get: async () => ({}), update: async () => {} },
    providerSettingsService: {},
  } as unknown as IServiceAccessor;
  const state: TrainingStateView = {
    addon: { managed: false, managedPath: "/training/python" },
    jobs: [],
    adapters: [view, { ...view, record: { ...view.record, id: "legacy-adapter", name: "legacy adapter" }, evaluationReports: [] }],
    converterAvailable: false,
    engineAvailable: false,
    modelsDirectory: "/models",
  };

  try {
    await act(async () => root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <ServiceProvider services={services}>
            <TrainAdaptersCard state={state} models={[]} call={async () => ({ ok: true })} onReveal={() => {}} />
          </ServiceProvider>
        </PlatformProvider>
      </OrvletIntlProvider>,
    ));
    assert.match(container.textContent ?? "", /Artifact hashes verified/u);
    assert.match(container.textContent ?? "", /test split · 8 of 20 examples/u);
    assert.match(container.textContent ?? "", /The reload failed/u);
    assert.match(container.textContent ?? "", /No artifact-verified report yet/u, "adapters without reports remain clearly labeled");

    const reportSummary = container.querySelector<HTMLElement>("[data-testid='train-evaluation-report'] summary");
    assert.ok(reportSummary);
    await act(async () => reportSummary.click());
    const exportButton = container.querySelector<HTMLButtonElement>('[data-testid="train-evaluation-report-export"]');
    assert.ok(exportButton);
    await act(async () => exportButton.click());
    assert.equal(saves.length, 1);
    assert.equal(saves[0]?.suggestedName, "tiny-fused-training-evaluation.json");
    assert.deepEqual(JSON.parse(new TextDecoder().decode(saves[0]!.data)), report);
  } finally {
    await act(async () => root.unmount());
  }
});


test("adapter reports reject malformed and mismatched artifact evidence and disable unverified export", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let saves = 0;
  const platform = { saveFile: async () => { saves += 1; return { success: true }; } } as unknown as IPlatformService;
  try {
    for (const candidate of [
      { ...report, version: 99 },
      { ...report, artifacts: { ...report.artifacts, adapter: { ...report.artifacts.adapter, id: "other-adapter" } } },
      { ...report, artifacts: { ...report.artifacts, baseModel: { ...report.artifacts.baseModel, id: "other-base" } } },
      { ...report, artifacts: { ...report.artifacts, adapter: { ...report.artifacts.adapter, sha256: "0".repeat(64) } } },
      { ...report, trainingDatasetSHA256: "0".repeat(64) },
    ]) {
      await act(async () => root.render(<PlatformProvider platform={platform}><TrainingEvaluationReports view={{ ...view, evaluationReports: [candidate as TrainingEvaluationReport] }} /></PlatformProvider>));
      assert.equal(container.querySelector("[data-testid='train-evaluation-report']"), null);
      assert.match(container.textContent ?? "", /No artifact-verified report yet/u);
    }
    await act(async () => root.render(<PlatformProvider platform={platform}><TrainingEvaluationReports view={{ ...view, evaluationReports: [{ ...report, evidenceVerified: false }] }} /></PlatformProvider>));
    assert.match(container.textContent ?? "", /Artifact evidence unverified/u);
    const button = container.querySelector<HTMLButtonElement>("[data-testid='train-evaluation-report-export']")!;
    assert.equal(button.disabled, true);
    await act(async () => button.click());
    assert.equal(saves, 0);
  } finally {
    await act(async () => root.unmount());
  }
});

test("report export leaves cancellation quiet and reports a save failure without platform diagnostics", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let canceled = true;
  const platform = { saveFile: async () => ({ success: false, canceled }) } as unknown as IPlatformService;
  try {
    await act(async () => root.render(<PlatformProvider platform={platform}><TrainingEvaluationReports view={view} /></PlatformProvider>));
    const button = container.querySelector<HTMLButtonElement>("[data-testid='train-evaluation-report-export']")!;
    await act(async () => button.click());
    assert.equal(container.querySelector("[role='alert']"), null);
    canceled = false;
    await act(async () => button.click());
    assert.equal(container.querySelector("[role='alert']")?.textContent, "The report could not be saved.");
    assert.equal(button.disabled, false);
  } finally {
    await act(async () => root.unmount());
  }
});

test("report card shows component hashes against the base, greedy output equivalence and architecture support", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const group = (sha: string | null, files: string[] = []) => ({ sha256: sha, files, reason: sha ? null : "The model has no processor files." });
  const components = (head: string, tokenizer: string) => ({
    config: group("1".repeat(64), ["config.json"]),
    tokenizer: group(tokenizer, ["tokenizer.json"]),
    processor: group(null),
    generation: { ...group("3".repeat(64), ["generation_config.json"]), temperature: 0.6 },
    head: { sha256: head, tensors: ["model.embed_tokens.weight"], tied: true, reason: null },
  });
  const detailed: TrainingEvaluationReport = {
    ...report,
    components: { baseModel: components("4".repeat(64), "2".repeat(64)), fusedModel: components("4".repeat(64), "5".repeat(64)), adapterConfig: group("6".repeat(64), ["adapter_config.json"]) },
    outputEquivalence: { status: "measured", comparedPrompts: 4, identicalPrompts: 3, maxNewTokens: 32, temperature: 0, divergences: [{ prompt: 2, position: 7 }] },
    support: { modelType: "qwen3", architecture: "Qwen3ForCausalLM", training: "supported", trainingRuntime: "mlx-lm 0.31.3", inference: "model-library", ggufConversion: "eligible" },
  };
  const platform = { saveFile: async () => ({ success: true }) } as unknown as IPlatformService;
  try {
    await act(async () => root.render(<PlatformProvider platform={platform}><TrainingEvaluationReports view={{ ...view, evaluationReports: [detailed] }} /></PlatformProvider>));
    const text = container.textContent ?? "";
    assert.match(text, /identical for 3 of 4 prompts; differs at prompt 3 from token 8/u);
    assert.match(text, /temperature 0, up to 32 new tokens/u);
    assert.match(text, /Architecture: qwen3 \(Qwen3ForCausalLM\) · training supported by mlx-lm 0\.31\.3 · inference in the Model library · GGUF conversion eligible/u);
    assert.match(text, /Output head \(tied to embeddings\): same as base/u);
    assert.match(text, /Tokenizer: differs from base/u);
    assert.match(text, /Processor: absent: The model has no processor files\./u);
    assert.match(text, /Generation settings \(temperature 0\.6\): same as base/u);

    await act(async () => root.render(<PlatformProvider platform={platform}><TrainingEvaluationReports view={view} /></PlatformProvider>));
    const legacy = container.textContent ?? "";
    assert.match(legacy, /Greedy outputs after reload: not recorded/u, "reports written before the fields say so explicitly");
    assert.match(legacy, /Architecture support: not recorded/u);
    assert.match(legacy, /Component hashes: not recorded/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a GGUF export report shows the reloaded 16-bit GGUF's tensor, vocabulary, measurement and output checks", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const group = (sha: string | null, files: string[] = []) => ({ sha256: sha, files, reason: sha ? null : "The model has no processor files." });
  const base = {
    config: group("1".repeat(64), ["config.json"]),
    tokenizer: group("2".repeat(64), ["tokenizer.json"]),
    processor: group(null),
    generation: { ...group(null), reason: "The model has no generation_config.json.", temperature: null },
    head: { sha256: "4".repeat(64), tensors: ["model.embed_tokens.weight"], tied: true, reason: null },
  };
  const equivalence = { status: "measured", comparedPrompts: 4, identicalPrompts: 4, maxNewTokens: 32, temperature: 0, divergences: [] } as const;
  const gguf: TrainingEvaluationReport = {
    ...report,
    artifacts: { ...report.artifacts, fusedModel: { id: "tiny-gguf", sha256: "f".repeat(64), reason: null } },
    measurements: { ...report.measurements, reloadedFusedModel: { status: "missing", reason: "The Q4_K_M file was quantized from the reloaded 16-bit GGUF and was not reloaded itself." } },
    components: { baseModel: base, adapterConfig: group("6".repeat(64), ["adapter_config.json"]) },
    outputEquivalence: { status: "missing", reason: "The Q4_K_M file was quantized from the reloaded 16-bit GGUF and was not reloaded itself." },
    gguf: {
      quantization: "Q4_K_M",
      source: { id: "model-f16.gguf", sha256: "9".repeat(64), reason: null },
      tensors: { status: "measured", compared: 310, identical: 310, maxAbsDifference: 0 },
      tokenizer: { status: "measured", ggufTokens: 151936, vocabularyTokens: 151669, matching: 151669 },
      measurement: { status: "measured", value: 2.05 },
      outputEquivalence: equivalence,
    },
  };
  const platform = { saveFile: async () => ({ success: true }) } as unknown as IPlatformService;
  try {
    await act(async () => root.render(<PlatformProvider platform={platform}><TrainingEvaluationReports view={{ ...view, evaluationReports: [gguf] }} /></PlatformProvider>));
    const text = container.textContent ?? "";
    assert.match(text, /GGUF export \(Q4_K_M\); reloaded file: the converter's 16-bit GGUF/u);
    assert.match(text, /GGUF tensors: 310 of 310 identical to the converter input \(largest difference 0\)/u);
    assert.match(text, /GGUF vocabulary: 151669 of 151669 vocabulary tokens match \(151936 GGUF tokens\)/u);
    assert.match(text, /Reloaded 16-bit GGUF: 2\.05/u);
    assert.match(text, /Greedy outputs of the reloaded 16-bit GGUF \(temperature 0, up to 32 new tokens\): identical for 4 of 4 prompts/u);
    assert.match(text, /Exported GGUF: The Q4_K_M file was quantized from the reloaded 16-bit GGUF and was not reloaded itself\./u);
    assert.match(text, /16-bit GGUF SHA-256: 9{64}/u);
    assert.match(text, /Exported model components: inside the GGUF file/u);
  } finally {
    await act(async () => root.unmount());
  }
});
