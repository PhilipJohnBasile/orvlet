import { existsSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { app, ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { createHelperPdfExtractor } from "@orvlet/services/node";
import { pdfTextHelperCandidatePath } from "../desktopHostProcess.js";
import type { OrvletEngineEndpoint, OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import type { TrainingResult } from "@orvlet/shared/train-and-export";
import { createSelectedModelTextGeneratorV153Row1421 } from "./selectedModelTextGenerationV153Row1421.js";
import { createTrainingSupervisor, type TrainingSupervisor, type TrainingSupervisorOptions } from "./trainingSupervisor.js";

/**
 * Wires Train and export into Main (specs/train-and-export.md): resolves the shipped worker, converter
 * and engine, creates the supervisor and answers the renderer's `trainAndExport` requests. Nothing
 * starts until the user acts on the Train tab.
 */
export function installTrainingSupport(options: {
  dataRoot: string;
  engineExecutable: string | null;
  /** Called only after the user presses Generate; Main returns this window's loopback Engine endpoint. */
  engineEndpoint(): Promise<OrvletEngineEndpoint>;
  models(): Promise<readonly OrvletEngineModel[]>;
  modelsDirectory(): Promise<string>;
  /** OS-backed sealing for external training provider credentials (specs/external-training-jobs-row-1562.md). */
  externalTrainingEncryption?: TrainingSupervisorOptions["externalTrainingEncryption"];
  settings(): Promise<{ httpProxy?: string; httpProxyNoProxy?: string; httpProxyCaCertPath?: string }>;
  logger: { info(message: string): void; warn(message: string): void };
  /** The local inference runtime's memory while a fine-tune runs (memory profiler); never starts it. */
  sampleInferenceMemory?: TrainingSupervisorOptions["sampleInferenceMemory"];
  /** Seconds since the last keyboard or mouse input (row 2809). */
  sampleIdleSeconds?: TrainingSupervisorOptions["sampleIdleSeconds"];
}): TrainingSupervisor {
  const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "resources");
  const workerScript = app.isPackaged
    ? join(process.resourcesPath, "train-worker", "orvlet_train.py")
    : join(app.getAppPath(), "native", "train-worker", "orvlet_train.py");
  const converter = join(resources, "orvlet-engine", "gguf-converter", "convert_hf_to_gguf.py");
  // Row 1613: paper text comes from the same bundled helper knowledge collections use, when present.
  const pdfHelper = pdfTextHelperCandidatePath();
  const researchPdfTextExtractor = pdfHelper && existsSync(pdfHelper) ? createHelperPdfExtractor(pdfHelper) : undefined;
  const supervisor = createTrainingSupervisor({
    dataRoot: options.dataRoot,
    workerScript,
    converterScript: existsSync(converter) ? converter : undefined,
    engineExecutable: options.engineExecutable && existsSync(options.engineExecutable) ? options.engineExecutable : null,
    env: process.env,
    logger: options.logger,
    engineEndpoint: options.engineEndpoint,
    syntheticGenerator: createSelectedModelTextGeneratorV153Row1421({ endpoint: options.engineEndpoint }),
    ...(researchPdfTextExtractor ? { researchPdfTextExtractor } : {}),
    ...(options.externalTrainingEncryption ? { externalTrainingEncryption: options.externalTrainingEncryption } : {}),
    models: options.models,
    modelsDirectory: options.modelsDirectory,
    totalMemoryBytes: totalmem(),
    ...(options.sampleInferenceMemory ? { sampleInferenceMemory: options.sampleInferenceMemory } : {}),
    ...(options.sampleIdleSeconds ? { sampleIdleSeconds: options.sampleIdleSeconds } : {}),
    // pip is the add-on's only network step; it uses Orvlet's proxy settings when they are set.
    networkEnv: async () => {
      const settings = await options.settings();
      const proxy = settings.httpProxy?.trim();
      return {
        ...(proxy ? { HTTPS_PROXY: proxy, HTTP_PROXY: proxy } : {}),
        ...(settings.httpProxyNoProxy?.trim() ? { NO_PROXY: settings.httpProxyNoProxy.trim() } : {}),
        ...(settings.httpProxyCaCertPath?.trim() ? { PIP_CERT: settings.httpProxyCaCertPath.trim() } : {}),
      };
    },
  });
  ipcMain.handle(PlatformChannels.TrainAndExport, async (event, payload: unknown): Promise<TrainingResult> => {
    const senderAbort = new AbortController();
    const onSenderDestroyed = () => senderAbort.abort(new Error("The Train window closed during this request."));
    event.sender.once("destroyed", onSenderDestroyed);
    if (event.sender.isDestroyed()) onSenderDestroyed();
    try {
      return await supervisor.handle(payload, event.sender.id, senderAbort.signal);
    } finally {
      event.sender.removeListener("destroyed", onSenderDestroyed);
    }
  });
  return supervisor;
}
