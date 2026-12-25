import { orvletVisionResidencyPolicySchema, type OrvletVisionResidencyMode } from "./orvlet-engine-vision-residency.js";
import { orvletEngineMemoryLimitBytesSchema, orvletEngineCacheLimitBytesSchema, orvletEngineWiredLimitBytesSchema } from "./orvlet-engine-memory-controls-v153-row-1186.js";
import { orvletEngineFreeMemoryMarginBytesSchema } from "./orvlet-engine-router-margin-row2544.js";
// The options Orvlet hands the Orvlet Engine in `hello` and `configure` (specs/orvlet-engine.md,
// "Control protocol"), built from the desktop settings. Shared by Main and by the CLI's engine
// daemon (`orvlet engine up`, specs/persistent-provider-hosts.md), so both start the engine alike.
import { isAbsolute, join } from "node:path";
import { modelLibraryFoldersSchema, type ModelLibraryFolder } from "./model-library-folders.js";
import {
  normalizeOrvletHybridAccelerationPreferences,
  ORVLET_ENGINE_IMAGE_MAX_PIXELS_MAX,
  ORVLET_ENGINE_IMAGE_MAX_PIXELS_MIN,
  type OrvletEngineOptions,
  type OrvletHybridAccelerationPreferences,
} from "./orvlet-engine.js";
import { orvletEnginePresetsSchema, type OrvletEnginePreset } from "./orvlet-engine-runtime.js";
import type { WebSearchSettings } from "./web-search.js";
import { normalizeTrustedOrigins } from "./trustedOrigins.js";

export interface OrvletEngineOptionSettings {
  orvletEngineMemoryLimitBytes?: number;
  orvletEngineCacheLimitBytes?: number;
  orvletEngineWiredLimitBytes?: number;
  /** Settings → Model library → Engine: free memory the router keeps before a new load (row 2544). */
  orvletEngineFreeMemoryMarginBytes?: number;
  orvletEngineBackgroundResponseTTLSeconds?: number;
  orvletModelsDirectory?: string;
  orvletModelLibraryFolders?: ModelLibraryFolder[];
  orvletEnginePowerMode?: "performance" | "balanced" | "quiet";
  orvletAutomaticPromptCachePersistence?: boolean;
  /** Size cap of the on-disk prompt cache in GB (1 to 16); absent is 16. */
  orvletAutomaticPromptCacheMaxGB?: number;
  orvletEngineMetricsFile?: string;
  orvletPromptCacheEncryption?: boolean;
  orvletRecurrentStateBF16?: boolean;
  /** Row 2533: row-cache size in MiB for a streamed n-gram table; 0 loads the whole table. */
  orvletEnginePleRowCacheMiB?: number;
  /** Maximum pixels per image given to a vision model (row 2637); absent keeps the engine default. */
  orvletEngineImageMaxPixels?: number;
  /** Compact and retry when a chat request exceeds the context (row 2638); off by default. */
  orvletEngineApiCompaction?: boolean;
  /** Server-run web research for API chat requests (row 2021); off by default. */
  orvletEngineApiResearch?: boolean;
  orvletEngineApiResearchProvider?: string;
  orvletEngineApiResearchEndpoint?: string;
  orvletEngineTrustedOrigins?: string[];
  /** Default thinking-token cap for thinking requests that state no budget (row 3085); absent is no cap. */
  orvletEngineDefaultThinkingBudget?: number;
  /** Local idle draft-head self-training (row 2765); on unless explicitly opted out (`false`). */
  orvletEngineDraftHeadSelfTraining?: boolean;
  orvletEngineW4a8Prefill?: boolean;
  orvletEngineVisionResidency?: OrvletVisionResidencyMode;
  /** Contention-gated hybrid ANE + GPU accelerator preferences (specs/hybrid-ane-gpu-acceleration.md). */
  orvletEngineHybridAcceleration?: OrvletHybridAccelerationPreferences;
  /** Settings → Web search; the local API research mode may reuse a SearXNG URL named there. */
  webSearch?: WebSearchSettings;
  orvletEmbeddingModel?: string;
  orvletEnginePresets?: OrvletEnginePreset[];
  orvletImageModel?: string;
  /** Explicit opt-in for Apple Personal Voice in native macOS speech synthesis (default false). */
  readAloudAllowPersonalVoice?: boolean;
  httpProxy?: string;
  httpProxyNoProxy?: string;
  httpProxyCaCertPath?: string;
  /** A Hugging Face mirror for model file downloads (row 2464). */
  huggingFaceMirror?: string;
}

/**
 * The models folder (Settings → Model library, else `{dataRoot}/models`), the download list's
 * folder, Orvlet's proxy settings and the embedding model chosen in Settings → Model library.
 */
export function buildOrvletEngineOptions(
  settings: OrvletEngineOptionSettings,
  dataRoot: string,
  home: string,
): OrvletEngineOptions {
  const custom = typeof settings.orvletModelsDirectory === "string" ? settings.orvletModelsDirectory.trim() : "";
  const libraryFolders = modelLibraryFoldersSchema.safeParse(settings.orvletModelLibraryFolders ?? []);
  const embeddingModel = typeof settings.orvletEmbeddingModel === "string" ? settings.orvletEmbeddingModel.trim().slice(0, 2048) : "";
  // Presets that no longer validate (an older or edited settings file) are left out as a whole.
  const presets = orvletEnginePresetsSchema.safeParse(settings.orvletEnginePresets ?? []);
  const imageModel = typeof settings.orvletImageModel === "string" ? settings.orvletImageModel.trim().slice(0, 2048) : "";
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const network = {
    ...(text(settings.httpProxy) ? { httpProxy: text(settings.httpProxy) } : {}),
    ...(text(settings.httpProxyNoProxy) ? { noProxy: text(settings.httpProxyNoProxy) } : {}),
    ...(text(settings.httpProxyCaCertPath) ? { caCertificatePath: text(settings.httpProxyCaCertPath) } : {}),
    ...(text(settings.huggingFaceMirror) ? { huggingFaceMirror: text(settings.huggingFaceMirror).slice(0, 2048) } : {}),
  };
  const limits = {
    ...(settings.orvletEngineMemoryLimitBytes === undefined ? {} : { memoryLimitBytes: orvletEngineMemoryLimitBytesSchema.parse(settings.orvletEngineMemoryLimitBytes) }),
    ...(settings.orvletEngineCacheLimitBytes === undefined ? {} : { cacheLimitBytes: orvletEngineCacheLimitBytesSchema.parse(settings.orvletEngineCacheLimitBytes) }),
    ...(settings.orvletEngineWiredLimitBytes === undefined ? {} : { wiredLimitBytes: orvletEngineWiredLimitBytesSchema.parse(settings.orvletEngineWiredLimitBytes) }),
    // The model router's free-memory margin (row 2544); zero is off and is sent explicitly so
    // clearing the field turns a running engine's margin off.
    ...(settings.orvletEngineFreeMemoryMarginBytes === undefined ? {} : { freeMemoryMarginBytes: orvletEngineFreeMemoryMarginBytesSchema.parse(settings.orvletEngineFreeMemoryMarginBytes) }),
  };
  const ttl = settings.orvletEngineBackgroundResponseTTLSeconds;
  return {
    ...limits,
    // Background response retention (specs/openai-responses-hosted-tools.md); the engine defaults to 24 hours.
    ...(typeof ttl === "number" && Number.isInteger(ttl) && ttl >= 60 && ttl <= 604_800 ? { backgroundResponseTTLSeconds: ttl } : {}),
    powerMode: settings.orvletEnginePowerMode === "performance" || settings.orvletEnginePowerMode === "quiet" ? settings.orvletEnginePowerMode : "balanced",
    idleUnloadSeconds: 900,
    promptReuse: true,
    // A missing/invalid preference is off at the settings schema; keep the wire value explicit so
    // a running engine can erase its automatic cold tier when the user turns persistence off.
    automaticPromptCachePersistence: settings.orvletAutomaticPromptCachePersistence === true,
    ...(typeof settings.orvletAutomaticPromptCacheMaxGB === "number" && settings.orvletAutomaticPromptCacheMaxGB >= 1 && settings.orvletAutomaticPromptCacheMaxGB <= 16
      ? { automaticPromptCacheMaxBytes: Math.floor(settings.orvletAutomaticPromptCacheMaxGB) * 2 ** 30 }
      : {}),
    // Sealed cold snapshots (specs/orvlet-engine-cache-and-reasoning.md, "Encrypted cold snapshots").
    // The key is not an option: Main hands it over separately, and without it the cold tier is inactive.
    automaticPromptCacheEncryption: settings.orvletPromptCacheEncryption === true,
    // Half-size recurrent-state checkpoints (row 2531).
    ...(settings.orvletRecurrentStateBF16 === true ? { recurrentStateBF16: true } : {}),
    // Row 2533: only an in-range whole number is passed; 0 is the explicit off mode.
    ...(Number.isInteger(settings.orvletEnginePleRowCacheMiB) && (settings.orvletEnginePleRowCacheMiB as number) >= 0 && (settings.orvletEnginePleRowCacheMiB as number) <= 1_048_576
      ? { pleRowCacheMiB: settings.orvletEnginePleRowCacheMiB } : {}),
    // Opt-in per-request metrics file (row 2268): only an absolute path turns it on.
    ...(text(settings.orvletEngineMetricsFile) && isAbsolute(text(settings.orvletEngineMetricsFile)) ? { metricsFile: text(settings.orvletEngineMetricsFile) } : {}),
    // Browser origins the user trusts (row 2375).
    ...(normalizeTrustedOrigins(settings.orvletEngineTrustedOrigins).length > 0 ? { trustedOrigins: normalizeTrustedOrigins(settings.orvletEngineTrustedOrigins) } : {}),
    // Live image resolution (row 2637): only an in-range whole number is passed; anything else keeps the default.
    ...(Number.isInteger(settings.orvletEngineImageMaxPixels)
      && (settings.orvletEngineImageMaxPixels as number) >= ORVLET_ENGINE_IMAGE_MAX_PIXELS_MIN
      && (settings.orvletEngineImageMaxPixels as number) <= ORVLET_ENGINE_IMAGE_MAX_PIXELS_MAX
      ? { imageMaxPixels: settings.orvletEngineImageMaxPixels } : {}),
    // Engine-wide default thinking budget (row 3085): only a positive whole number in range is passed.
    ...(Number.isInteger(settings.orvletEngineDefaultThinkingBudget)
      && (settings.orvletEngineDefaultThinkingBudget as number) >= 1
      && (settings.orvletEngineDefaultThinkingBudget as number) <= 1_048_576
      ? { defaultThinkingBudget: settings.orvletEngineDefaultThinkingBudget } : {}),
    // Row 2765: local-only idle draft-head self-training; explicit boolean so toggling off reaches a running engine at once.
    draftHeadSelfTraining: settings.orvletEngineDraftHeadSelfTraining !== false,
    w4a8Prefill: settings.orvletEngineW4a8Prefill === true,
    visionResidencyPolicy: orvletVisionResidencyPolicySchema.parse({ mode: settings.orvletEngineVisionResidency }),
    // Public-API hybrid ANE + GPU accelerator preferences (specs/hybrid-ane-gpu-acceleration.md).
    hybridAcceleration: normalizeOrvletHybridAccelerationPreferences(settings.orvletEngineHybridAcceleration),
    // Compaction with progress and one retry on a context refusal (row 2638).
    ...(settings.orvletEngineApiCompaction === true ? { apiCompaction: true } : {}),
    // Server-run web research (row 2021). A missing URL leaves it unavailable even when switched on;
    // the URL may come from Settings → Web search when SearXNG is the selected backend.
    ...(settings.orvletEngineApiResearch === true
      ? { apiResearch: true, researchProvider: text(settings.orvletEngineApiResearchProvider) || "searxng",
          ...(text(settings.orvletEngineApiResearchEndpoint) || (
            settings.webSearch?.backend === "searxng" ? text(settings.webSearch?.searxngUrl) : ""
          ) ? { researchEndpoint: text(settings.orvletEngineApiResearchEndpoint) || text(settings.webSearch?.searxngUrl) } : {}) }
      : {}),
    modelsDirectory: custom && isAbsolute(custom) ? custom : join(dataRoot, "models"),
    libraryFolders: libraryFolders.success ? libraryFolders.data : [],
    home,
    stateDirectory: join(dataRoot, "engine"),
    // Trained adapters (specs/train-and-export.md); a load names one by its folder.
    adaptersDirectory: join(dataRoot, "adapters"),
    ...(Object.keys(network).length > 0 ? { network } : {}),
    ...(embeddingModel ? { embeddingModel } : {}),
    ...(presets.success && presets.data.length > 0 ? { presets: presets.data } : {}),
    // Settings → Model library → Use for images (specs/orvlet-engine-images.md).
    ...(imageModel ? { imageModel } : {}),
    allowPersonalVoice: settings.readAloudAllowPersonalVoice === true,
  };
}
